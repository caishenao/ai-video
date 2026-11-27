<#
  AI 视频工作台 —— 停止
  用法：
    .\stop.ps1            # 停止后端 + 前端（保留 MinIO 容器与数据）
    .\stop.ps1 -Minio     # 同时停止 MinIO 容器（数据保留在 minio-data 卷）
#>
param([switch]$Minio)

$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $root 'logs'

function Write-Step([string]$msg, [string]$color = 'Cyan') {
  Write-Host "[$(Get-Date -Format 'HH:mm:ss')] $msg" -ForegroundColor $color
}

# 1) 按 pid 文件停
foreach ($name in @('server', 'web')) {
  $pidFile = Join-Path $logDir "$name.pid"
  if (Test-Path $pidFile) {
    $procId = [int](Get-Content $pidFile | Select-Object -First 1)
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc) {
      # npx 会带起子进程，按进程树一并结束
      Get-CimInstance Win32_Process -Filter "ParentProcessId=$procId" | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      }
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      Write-Step "已停止 $name (pid $procId)" 'Yellow'
    }
    Remove-Item $pidFile -ErrorAction SilentlyContinue
  }
}

# 2) 兜底：清掉残留的 tsx / vite 进程
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -like '*tsx*src/index.ts*' -or $_.CommandLine -like '*vite*--port*'
} | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  Write-Step "已清理残留进程 pid $($_.ProcessId)" 'DarkGray'
}

# 3) MinIO
if ($Minio) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $root
  docker compose stop minio 2>&1 | Out-Null
  Pop-Location
  $ErrorActionPreference = $prev
  Write-Step '已停止 MinIO 容器（数据保留在 minio-data 卷）' 'Yellow'
}

Write-Step '停止完成' 'Green'
