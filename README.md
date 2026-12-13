# AI 视频工作台（AI Video Workbench）

依据 `doc/` 下的《AI 视频工作台 PRD V1.0》与《开源项目调研与技术选型 V1.0》实现的**可运行 MVP**：以"项目"为核心，覆盖角色（Identity/Look/State/Voice 分层）、场景（Three.js 结构化白模）、资产、导演台（剧本→分镜→分镜图）、无限画布（DAG 执行）、视频生成与转绘、时间线剪辑导出、模型管理、任务中心与审计。

## 快速开始

```bash
# 1) 可选：启用本地 MinIO（首次使用）
Copy-Item server/.env.example server/.env

docker compose up -d minio

# 2) 启动后端（端口由 server/.env 决定，示例为 8091）
cd server && npm install && npm run dev

# 3) 启动前端（Vite 会读取 server/.env 的 PORT 代理 API / media）
cd web && npm install && npm run dev
```

或使用根目录脚本：`start-dev.bat`（同时拉起两个进程）。

首次启动自动写入种子数据（演示项目「城市奇遇」、2 角色、2 白模场景、资产、剧本与 3 个镜头、示例画布）。设置 `SEED_DEMO=false` 可关闭（当前为固定种子，见 `server/src/seed/seed.ts`）。

## 技术架构与选型映射

```
浏览器：Vue 3 + TypeScript + Element Plus
 ├─ Vue Flow：无限画布与节点编排（web/src/views/CanvasView.vue）
 ├─ Three.js：3D 白模编辑器（web/src/components/WhiteboxEditor.vue）
 └─ 时间线 UI：片段/音轨/字幕/导出（web/src/views/EditorView.vue）
          │ REST + SSE
          ▼
业务控制面 + AI 媒体服务：Node/TypeScript（server/src）
 ├─ routes/：/api/v1 全量契约（PRD §7）
 ├─ services/tasks：统一任务系统（队列分类/并发/取消/重试/SSE/幂等）
 ├─ services/dag：画布校验(端口类型/必填/环依赖) + DAG 执行 + 节点缓存
 ├─ services/scene：白名单 Scene Operation 编译/校验/应用 + 白模模板
 ├─ services/llm：LLM Provider Adapter（Mock 离线 + OpenAI 兼容）
 ├─ services/models：能力注册/路由/凭证 AES-256-GCM 加密与脱敏
 ├─ services/gen：提示词组装（角色+Look+State+场景+资产）+ 图/视频/TTS/3D 生成
 ├─ services/media：纯 Node PNG 渲染器 + FFmpeg 封装（帧合成/转绘/时间线导出/抽帧）
 └─ 持久化：文件化 JSON 集合（原子写），媒体经 Local / S3-compatible storage adapter 写入
```

## 本地 MinIO（S3-compatible）

```powershell
# 根目录运行；首次使用先创建服务端环境文件
Copy-Item server/.env.example server/.env

docker compose up -d minio

# 另开终端启动后端（默认启用 MinIO，使用 :8091）
cd server
npm install
npm run dev
```

MinIO API 地址为 `http://127.0.0.1:19000`，控制台为 `http://127.0.0.1:19001`。示例账号配置仅用于本地开发；修改 `server/.env` 中的 `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` 时，也要同步修改 S3 access key / secret key。MinIO 数据保存在 Docker volume `minio-data`；停止服务时用 `docker compose down`，不要加 `-v`，否则会删除该数据卷。

`server/.env.example` 默认启用 MinIO (`MEDIA_STORAGE=s3`)。不使用对象存储时将其改为 `MEDIA_STORAGE=local`，服务会继续使用 `server/data/media`。S3 兼容服务的关键配置为 `S3_ENDPOINT`、`S3_PUBLIC_ENDPOINT`、`S3_REGION`、`S3_BUCKET`、`S3_ACCESS_KEY`、`S3_SECRET_KEY` 和 `S3_FORCE_PATH_STYLE`。`S3_PUBLIC_ENDPOINT` 必须能被浏览器访问；服务通过原有 `/media/...` 地址跳转到短期签名 URL，视频 Range 请求由对象存储处理。默认签名有效期为 3600 秒，可通过 `S3_PRESIGNED_URL_TTL_SECONDS` 调整。

切换到 S3 模式启动时，服务会先创建/检查私有 bucket，并把 JSON 元数据中已登记、但对象存储中尚不存在的本地媒体以原 `storage_uri` 上传；原本地文件不会被删除。FFmpeg 需要本地路径的步骤会把 S3 输入下载到唯一临时文件，处理结束后清理。若启动时报本地文件缺失，检查是否有未登记或已丢失的媒体文件，再恢复源文件或修复对应媒体记录。

在 `server/.env` 的 S3 设置可用、`S3_TEST_ENABLED=true` 且 MinIO 正常时，运行 `npm test` 会执行包含真实对象读写、HEAD、签名 GET/HEAD、下载响应头和删除验证的 S3 集成测试；未启用 S3 集成测试时只运行本地存储契约测试。

**与选型文档的关系**：本期以 Node/TS 单体实现了 PRD 的完整 `/api/v1` 契约与分层边界（routes→services→store），便于快速验证产品闭环。生产化时按选型文档迁移：

| 本期实现 | 生产形态（选型文档 §4） |
|---|---|
| `server/src/routes/*`（契约不变） | Spring Boot / RuoYi-Vue-Plus 控制面 |
| `services/llm`、`services/gen`（Provider Adapter） | Python FastAPI + ComfyUI / vLLM / Wan2.2 Animate / Qwen3-TTS |
| `core/store.ts`（JSON 集合） | PostgreSQL（JSONB 存 Scene Graph / 参数快照） |
| `core/events.ts`（SSE 总线） | Redis Pub/Sub + 消息队列 |
| `services/tasks`（进程内队列） | Celery/RabbitMQ 或 Temporal + GPU Worker 池 |
| `/media` 静态目录 | S3 兼容对象存储 + 短期签名 URL |

**Mock 与真实模型**：默认内置 Mock Provider（程序化生成图像/视频/音频/3D，离线可用）。在「模型管理」中启用 OpenAI 兼容供应商、填入 base_url 与 API Key 并注册模型后，文本类任务（剧本生成/元素提取/NL 场景操作）即走真实 LLM；图像/视频能力通过 `services/gen` 接入 ComfyUI 等推理服务，接口不变。

## PRD 需求覆盖（P0 全部 + 关键 P1）

| 编号 | 需求 | 实现位置 | 状态 |
|---|---|---|---|
| PRJ-001 | 项目创建/复制/归档/设置 | routes/entities.ts + ProjectsView | ✅ |
| CHR-001 | 角色档案 + 参考图 + 版本 | characters 路由 + CharactersView | ✅ |
| CHR-002 | 图片/视频抽取人物候选 | character.ingest 任务 + 确认入档 | ✅ (P1) |
| CHR-003 | Identity/Look/State/Voice 分层 | 数据模型 + 角色详情四 Tab | ✅ |
| CHR-004 | LoRA/身份模型绑定 | character_versions.model_refs | ✅ (P1，登记制) |
| SCN-001 | 文字创建白模（地面/墙/门窗/物件/相机） | sceneOps 模板 + WhiteboxEditor | ✅ |
| SCN-002 | 鼠标变换/撤销重做/保存恢复 | TransformControls + 快照栈 + 版本 | ✅ |
| SCN-003 | NL 修改白模（预览→确认，无任意脚本） | operations/preview + apply，白名单 Schema | ✅ (P1) |
| SCN-004 | 白模视图渲染 + AI 风格化（回链） | scene.render_view（回链 SceneVersion+Camera） | ✅ (P1) |
| AST-001 | 资产管理/版本/删除引用检查 | assets 路由（镜头/画布引用检查） | ✅ |
| DIR-001 | LLM 结构化剧本生成 | script.generate（Schema 校验） | ✅ |
| DIR-002 | 剧本提取元素候选+确认 | script.extract_elements + confirm_elements | ✅ (P1) |
| DIR-003 | 镜头清单/镜头语言/提示词 | generate_shots + Shot 结构字段 | ✅ |
| DIR-004 | 分镜多候选生成/选定/锁定 | storyboard_takes + select/locked | ✅ |
| CAN-001 | 无限画布/拖拽/连线/持久化 | CanvasView + workflow_graphs 版本化 | ✅ |
| CAN-002 | 端口类型校验 + DAG 执行 | dag.ts validate + executeGraph（缓存增量重跑） | ✅ |
| VID-001 | 图生/文生视频任务与回收 | video.generate（队列/进度/取消/重试） | ✅ |
| VID-002 | 时间线修剪/排序/拼接/导出 MP4 | EditorView + timeline.render（FFmpeg，源不覆盖） | ✅ |
| RPT-001/002/003 | 转绘：上传/映射/模式/音频策略 | video.repaint（分段/授权声明/源 Hash/QC 报告） | ✅ (P1 骨架，Mock 风格化) |
| MOD-001 | Provider/模型管理/测试/脱敏 | models 路由 + ModelsView | ✅ |
| MOD-002 | 能力参数/路由/成本 | capability 路由 + feature_flags | ✅ (P1 基础) |
| JOB-001 | 统一任务/实时进度/重试/日志 | taskEngine + SSE + TasksView | ✅ |
| SEC-001 | 隔离/密钥加密/审计 | workspace 域 + AES-GCM 凭证 + audit_logs | ✅ |

非功能：媒体不落库（对象文件 + 元数据）、任务异步 + 刷新可恢复（重启中断任务标记失败可重试）、节点缓存键=模型版本+参数+输入 Hash、LLM 输出全部经 Schema 校验、NL 场景编辑仅白名单操作。

## 时长驱动的分镜生成（M0–M5 已落地）

依据 `doc/AI视频工作台_时长驱动分镜生成_PRD_V1.0.md` 实施。核心是让「模型单次最长输出时长」成为全链路硬约束，并把分镜数量/时长交给预算算法决定而非 LLM。

**核心闭环**（导演台）：需求描述或小说导入 → 剧本 → 生产配置（目标时长/平均镜头/模型上限）→ 按预算自动设计分镜 → 批量生成首尾帧 → 按首尾帧与提示词生成对应时长视频 → 时间线装配。

### 已落地能力

- **模型能力登记**：`ModelConfig.limits` 扩展 `max_duration / min_duration / duration_step / supported_durations / max_input_images / fps / max_resolution`；`feature_flags` 扩展 `last_frame / duration_extend / multi_reference`。模型管理页新增「能力参数」「能力开关」表单与「最长输出时长」「帧能力」列表列，并补齐**模型编辑入口**。`video_gen` 未登记最大输出时长时**注册即被拒绝**。
- **统一能力校验**（`services/models/registry.ts`）：`resolveVideoModel` / `assertVideoCapability` / `alignDurationToModel`。模型上限为硬上限，项目级配置只能收紧（决策 Q1）。
- **去除静默截断**：`genVideo`、画布 `gen.video`、LVP `lvp.shoot` 三处原 `Math.min(10, ...)` 全部改为**能力校验失败即报错**，并给出「拆分为 N 个镜头」的可执行建议。请求时长按 `duration_step` / `supported_durations` 对齐到模型档位。
- **时长预算服务**（`services/duration/budget.ts`，纯函数 + 12 例单元测试）：由 `目标时长 T / 平均镜头 A / 模型上限 L` 推导镜头数 `N = ceil(T / min(A,L))`，按场次权重分配；**数量与时长由预算决定，内容由 LLM 提供**（LLM 自报时长不采信），保证「镜头数 = 预算数」「每镜 ≤ 上限」「总时长偏差 ≤ 5%」恒成立。
- **生产配置**（`ProductionProfile`）：目标时长、平均镜头时长、单镜上下限、帧模式、视频模式、策略；`GET /production-profiles/resolve` 实时回显「预计 N 个镜头」与能力告警。
- **首尾帧模式**：`video.generate` 支持 `mode='first_last'`，消费已锁定的首帧与尾帧；Mock 渲染器按 `w=t²` 过渡，**首帧精确等于首帧图、末帧精确等于尾帧图**（已用纯红/纯蓝样张做像素级验证）。画布 `gen.video` 节点新增 `last_image` 输入端口。
- **画布联动（方案 B 为主）**：`POST /workflow-graphs/from-script` 按剧本分镜数生成画布（每镜头一个 `gen.shot` 复合节点：首帧→尾帧→视频，串联审核与拼接）；`gen.shot` 产出的分镜图同样落 `storyboard_takes`，与批量路径共享数据。
- **镜头列表节点（FR-I5）**：画布另提供 `input.shotlist`（按场次/显式 ID 输出镜头列表）→ `gen.storyboard`（批量首尾帧）→ `gen.shotvideo`（批量视频）→ `proc.concat` 的列表化批量链路，与单镜头复合节点并存。
- **剧本与分镜的时长预算贯通**：`script.generate` 向 LLM 注入「目标 T / 预计 N / 单镜 Lmin-L / 平均 A」，并要求输出场次权重 `weight`；生成的场次会幂等同步到场次集合，权重直接参与时长分配。
- **批量编排**：`director.batch_storyboard` / `director.batch_video` / `director.generate_shots` / `director.pipeline` 任务类型，支持暂停（协作式挂起）/原地恢复/重跑/取消；重跑与恢复按「已有产物」幂等跳过，不重复生成。
- **小说/剧本导入**：`.txt` / `.md` / `.fountain`，章节切分 → LLM 结构化为梗概/角色/分集/场次；结果需人工确认后才进入分镜设计。
- **视频 Provider 适配层**（`services/providers/`）：统一契约 `VideoProviderAdapter` + 三个具体实现——**grsai 网关 / minimax-h3**（`POST /v1/api/generate` + `GET /v1/api/result` 轮询）、**ComfyUI**（上传首尾帧 → 提交工作流 → 轮询 → 取回成品）、**OpenAI 兼容视频端点**（`POST /videos` → 轮询 → 下载）。`adapterForProvider()` 按 Provider 类型自动分发，业务代码零改动。
- **图生图（首→尾帧派生）**：`genImage` 支持 `referenceImageMediaId`，有参考图时走 `POST /images/edits`（multipart），端点不支持时自动回退 `POST /images/generations` + `image` data URL。批量分镜图、流水线、画布 `gen.storyboard` 三条路径的尾帧均以首帧为参考图派生，保证人物与构图连续。

### 附带修复的既有缺陷

Mock 渲染器升级为标准 PNG 解码（此前只支持自编码 PNG，外部 PNG 会变黑帧）；`renderTimeline` 的 concat 列表换行符错误（导致 FFmpeg 拼接必失败）；`/upload` 与 `genImage` 补记图片宽高；视频跟随首帧图分辨率；`proc.concat` 兼容审核节点透传的视频形态；拼接产物补记时长/分辨率；内置 Mock 模型上限不再被启动流程覆盖；`Shot` 帧级字段与存量数据回填；MinIO 未启动时 S3 测试自动跳过。

### 验证结果

单元测试 **35 例 / 34 通过 / 1 跳过**（MinIO 未启动时 S3 用例自动跳过）；PRD §9 的 AC-1 ~ AC-26 全部通过（证据索引见 PRD §9.8），追加项验收见 §9.9；导演台生产配置面板、镜头清单帧级列、首尾帧双行网格、画布 `gen.shot` 复合节点、镜头列表批量链路均已实测。

**测试**：后端 `cd server && npm test`（已隔离外部依赖，强制本地媒体存储）。

**真实视频模型已联通**：grsai 网关（`https://grsai.dakka.com.cn`）的 `minimax-h3` 已注册为 `video_gen` 模型（上限 15s、最低 1s、分辨率 480p、支持首帧/尾帧/参考图），480p 与 768p 均实测出片。接入其他供应商只需在模型管理注册 Provider（填 `base_url` + API Key，类型选 `grsai` / `comfyui` / `openai_compatible`）与 `video_gen` 模型（**必须填 `limits.max_duration`**），ComfyUI 另需填 `input_schema.workflow` 工作流模板——**无需改任何业务代码**。详见 PRD §14.2。

**启动注意**：项目 `.env` 默认 `MEDIA_STORAGE=s3`（需本地 MinIO）。无 MinIO 时用 `set "MEDIA_STORAGE=local"` 启动后端即可离线跑通全流程。


## 长视频制作中心（Long Video Production Center，V1.0 MVP）

依据 `doc/AI长视频.md` 实现，入口：一级导航「长视频制作中心」。

**核心闭环**：创建项目（目标时长按帧固化）→ AI 生成结构化计划（章节/场景单元/镜头，时长分配逼近目标）→ 校验（时长偏差 ≤5%、镜头时长 vs 模型单次上限、对白时长、成本估算）→ 确认锁定 Plan Version → 批量编排生成（暂停/恢复/取消/单镜头重试，已批准镜头不重跑）→ 自动 QC（媒体技术检查 ffprobe + 身份/质量/状态启发，分维度 PASS/REVIEW/FAIL）→ 人工审核（通过/驳回需原因/豁免）→ 时间线装配（引用具体 Generation）→ 对白 TTS 混音 → 渲染预检 → FFmpeg 归一化渲染（缩放补边/统一帧率/黑场填充/字幕烧录）→ 成片二次检查 + 导出历史。

**关键规则落地**（PRD §1.4/§7.1）：
- 目标/计划/已生成/审核通过/时间线五个时长分别保存展示
- 帧级时间码（fps 固化于项目），渲染阶段统一归一化分辨率/帧率
- Generation 版本不可覆盖：重生成/重试形成新版本 + Attempt 记录；时间线片段引用具体版本
- 计划确认后锁定，修改需重新生成新版本
- 能力驱动策略：T2V/I2V/FIRST_LAST/EXTEND 等按模型能力注册展示，超上限镜头拒绝提交（不静默截断）
- 连续性：CUT/CONTINUOUS/EXTEND/MATCH 关系 + Pre/Post 状态快照（身份/Look/情绪/场景/道具继承）
- 断点恢复：编排与生成状态全部持久化，服务重启后中断任务标记失败可重试

**代码**：`server/src/services/lvp/`（plan/shoot/orchestrator/render）+ `server/src/routes/longvideo.ts`（`/api/v1/long-video/*`）+ `web/src/views/LongVideoView.vue`（列表/向导）+ `LongVideoDetail.vue`（总览/计划/镜头生成与审核/连续性/时间线与导出）。

## 目录结构

```
doc/                    PRD 与技术选型（原始需求）
server/                 Node/TS 服务端
  src/routes/             /api/v1 全部端点
  src/services/           任务引擎/DAG/场景操作/LLM/模型注册/生成/媒体
  src/domain/types.ts     核心数据模型（PRD §6）
  src/seed/seed.ts        种子数据
  data/                   运行时数据（db/*.json、media/）— 已 gitignore
web/                    Vue3 前端
  src/views/              12 个页面（首页/项目/角色/场景/资产/导演台/画布/转绘/剪辑/模型/任务/管理）
  src/components/         WhiteboxEditor（Three.js）、MediaPreview
  src/api/                类型化客户端 + SSE
```

## 演示流程建议（验收路线）

1. **首页**：统计与最近任务（SSE 实时）。
2. **场景管理 → 打开 3D 场景**。在视口中点击选中物体，拖动操纵器移动、旋转或缩放。在下方「场景生成」选择模型并描述场景，查看 3D 草稿和生成的 Three.js 代码。使用「保存版本」保留草稿，再通过「渲染视图」输出 Clay 结构图或 AI 风格化图。
3. **导演台**：选剧本 → 「LLM 生成/改写」→ 「提取角色/场景/道具」确认入档 → 场次「LLM 生成镜头」→ 镜头详情「生成」分镜候选 → 选/锁 → 「图生视频」。
4. **无限画布**：打开示例画布 → 「校验 DAG」→「执行工作流」（二次执行全部缓存命中）。
5. **剪辑台**：素材库点击加入时间线 → 拖拽/修剪/拆分/加字幕 → 「导出 MP4（FFmpeg）」→ 右侧预览/下载。
6. **模型管理**：新增 OpenAI 兼容供应商 → 测试连接 → 注册模型 → 剧本生成即切换真实 LLM。
7. **任务中心/系统管理**：进度推送、取消重试、日志与审计。

## 已知边界（对应 PRD §1.3 / §9）

- 生图/生视频/TTS/3D 为程序化 Mock 占位（结构、参数、溯源、缓存与真实模型一致）；真实推理按上文映射接入。
- 视频转绘为风格化模拟管线（保留原声为真实音轨直通）；Wan Animate 级人物替换属生产阶段能力。
- 未实现登录/RBAC（预留 `x-user` 头与租户域字段）；上传走本地盘而非对象存储。
- 「图像/视频重建 3D 场景」模式仅预留 `scene_mode` 标记，未实现 COLMAP/Nerfstudio 管线（PRD 定义为非首版承诺）。
