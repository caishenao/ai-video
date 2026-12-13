<#
  AI 视频工作台 —— 一键启动
  用法：
    .\start.ps1                 # MinIO + 后端(S3) + 前端
    .\start.ps1 -LocalStorage   # 后端用本地磁盘（不依赖 MinIO）
    .\start.ps1 -SkipMinio      # 不动 MinIO 容器
    .\start.ps1 -SkipWeb        # 只起 MinIO + 后端
#>
param(
  [switch]$SkipMinio,
  [switch]$LocalStorage,
  [switch]$SkipWeb
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-Step([string]$msg, [string]$color = 'Cyan') {
  Write-Host "[$(Get-Date -Format 'HH:mm:ss')] $msg" -ForegroundColor $color
}

function Test-Port([int]$port) {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  return [bool]$c
}

# 原生命令（docker 等）的 stderr 不应被当成终止错误
function Invoke-Native([string]$exe, [string[]]$cmdArgs, [string]$cwd) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    Push-Location $cwd
    & $exe @cmdArgs 2>&1 | Out-Null
    Pop-Location
  } finally {
    $ErrorActionPreference = $prev
  }
}

# 以独立进程启动长期运行的服务。
# 用生成的 .cmd 包装，避免在命令行里处理 set/引号（cmd 的引号解析极易踩坑），
# 同时经 WMI 创建，进程不继承本脚本句柄 —— 脚本可立即退出。
function Start-Detached([string]$workDir, [string]$body, [string]$name) {
  $out = Join-Path $logDir "$name.log"
  $err = Join-Path $logDir "$name.err.log"
  $cmdFile = Join-Path $logDir "run-$name.cmd"
  $content = @(
    '@echo off',
    "cd /d `"$workDir`"",
    "$body >> `"$out`" 2>> `"$err`""
  ) -join "`r`n"
  [System.IO.File]::WriteAllText($cmdFile, $content, [System.Text.Encoding]::Default)
  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "cmd /c `"$cmdFile`"" }
  if ($res.ReturnValue -ne 0) { throw "启动失败：$($res.ReturnValue)" }
  return $res.ProcessId
}

function Wait-Port([int]$port, [int]$timeoutSec = 60, [string]$name = '') {
  for ($i = 0; $i -lt $timeoutSec; $i++) {
    if (Test-Port $port) { return $true }
    Start-Sleep -Seconds 1
  }
  Write-Step "$name 未在 ${timeoutSec}s 内监听 $port" 'Yellow'
  return $false
}

# ---------- 依赖检查 ----------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Step '未找到 node，请先安装 Node.js 20+' 'Red'; exit 1
}
foreach ($d in @('server', 'web')) {
  if (-not (Test-Path (Join-Path $root "$d\node_modules"))) {
    Write-Step "缺少 $d/node_modules，请先执行：cd $d; npm install" 'Red'; exit 1
  }
}

# ---------- 1. MinIO ----------
$apiPort = 19000
$envFile = Join-Path $root 'server\.env'
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Select-String '^S3_ENDPOINT='
  if ($line) {
    try { $apiPort = ([uri]$line.ToString().Split('=')[1]).Port } catch {}
  }
}

if (-not $SkipMinio) {
  if (Get-Command docker -ErrorAction SilentlyContinue) {
    Write-Step '启动 MinIO 容器 (docker compose up -d minio)'
    Invoke-Native 'docker' @('compose', 'up', '-d', 'minio') $root
    $endpoint = "http://127.0.0.1:$apiPort"
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
      try {
        $r = Invoke-WebRequest "$endpoint/minio/health/ready" -UseBasicParsing -TimeoutSec 3
        if ($r.StatusCode -eq 200) { $ready = $true; break }
      } catch {}
      Start-Sleep -Seconds 1
    }
    if ($ready) { Write-Step "MinIO 就绪  S3=$endpoint  控制台=http://127.0.0.1:$($apiPort + 1)" 'Green' }
    else { Write-Step 'MinIO 健康检查超时，服务端将以存储不可用启动' 'Yellow' }
  } else {
    Write-Step '未找到 docker，跳过 MinIO（若用 S3 模式请先自行启动对象存储）' 'Yellow'
  }
}

# ---------- 2. 后端 ----------
$serverPort = 8091
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Select-String '^PORT='
  if ($line) { $serverPort = [int]$line.ToString().Split('=')[1] }
}

if (Test-Port $serverPort) {
  Write-Step "后端已在 $serverPort 运行，跳过" 'DarkGray'
} else {
  $mode = if ($LocalStorage) { 'local' } else { 's3' }
  Write-Step "启动后端 (tsx watch src/index.ts, MEDIA_STORAGE=$mode)"
  # 默认依赖 server/.env 中的 MEDIA_STORAGE；-LocalStorage 时用 .env.local 覆盖
  # 注意：tsx watch 必须忽略 node_modules —— SDK 文件被访问即触发重启，会中断正在跑的任务
  $body = 'npx tsx watch --ignore=node_modules --ignore=data --ignore=logs src/index.ts'
  if ($LocalStorage) {
    $localEnv = Join-Path $root 'server\.env.local'
    [System.IO.File]::WriteAllText($localEnv, "MEDIA_STORAGE=local`r`n", (New-Object System.Text.UTF8Encoding($false)))
    $body = "npx tsx watch --env-file=.env.local --ignore=node_modules --ignore=data --ignore=logs src/index.ts"
  }
  $pid1 = Start-Detached (Join-Path $root 'server') $body 'server'
  Set-Content -Path (Join-Path $logDir 'server.pid') -Value $pid1
  if (Wait-Port $serverPort 60 '后端') {
    Write-Step "后端就绪  http://localhost:$serverPort  (MEDIA_STORAGE=$mode)" 'Green'
  }
}

# ---------- 3. 前端 ----------
if (-not $SkipWeb) {
  $webPort = 5173
  if (Test-Port $webPort) {
    Write-Step "前端已在 $webPort 运行，跳过" 'DarkGray'
  } else {
    Write-Step '启动前端 (vite)'
    $pid2 = Start-Detached (Join-Path $root 'web') "node node_modules/vite/bin/vite.js --port $webPort --strictPort" 'web'
    Set-Content -Path (Join-Path $logDir 'web.pid') -Value $pid2
    if (Wait-Port $webPort 60 '前端') {
      Write-Step "前端就绪  http://localhost:$webPort" 'Green'
    }
  }
}

Write-Host ''
Write-Step '启动完成' 'Green'
Write-Host "  前端    http://localhost:$webPort"
Write-Host "  后端    http://localhost:$serverPort/api/v1"
Write-Host "  MinIO   http://127.0.0.1:$apiPort (控制台 http://127.0.0.1:$($apiPort + 1))"
Write-Host "  日志    $logDir"
Write-Host ''
Write-Host '停止： .\stop.ps1'
