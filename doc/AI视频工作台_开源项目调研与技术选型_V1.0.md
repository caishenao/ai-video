# AI 视频工作台开源项目调研与技术选型文档

**版本：** V1.0  
**调研基准日：** 2026-11-08  
**目标：** 在可复用开源方案基础上，形成可商业化、可私有部署、支持多模型和多 GPU Worker 的技术架构。

## 1. 调研范围与结论

本次将项目分为四层：
1. 完整创作工作台：剧本、角色、场景、分镜、画布、视频、剪辑和模型管理。
2. 创作/执行基础设施：节点图、推理工作流、任务编排、模型网关。
3. 角色、声音、场景和视频生成模型：人物身份保持、视频转绘、3D 生成、声音生成。
4. 媒体制作基础设施：3D 编辑器、视频处理、时间线和对象存储。

**核心结论：**
- 最接近完整产品的是 Open AI Canvas、AID、Toonflow、OpenMontage、StoryBored。
- 建议优先复用“产品交互与数据结构思想”，而不是直接把一个大型竞品仓库整体 Fork 成最终产品。
- 业务主系统建议沿用 Vue3 + Java/Spring Boot 控制面；Python 专注视觉/音频/视频推理，ComfyUI 独立部署为生成引擎。
- 场景的真正可编辑结构应由 Three.js Scene Graph 保存；AI 生成图只作为渲染结果，3D 重建输出需明确标注可编辑等级。
- 视频人物替换优先验证 Wan2.2 Animate / Wan-Animate-2 等视频模型，FaceFusion 仅作为局部脸部替换候选，不能当作全身替换方案。
- 模型代码、权重、预训练人脸模型、训练数据、第三方插件必须分别建立许可证台账。

## 2. 完整工作台开源项目调研

以下按功能相关度排序，是本次检索到的重点相关项目清单，并非对所有公开仓库的穷尽承诺。项目功能以其公开 README/文档为准，实际生产成熟度、部署成本和依赖风险仍需本地 PoC 验证。

| 项目 | 公开功能与技术侧重点 | 许可证/成熟度观察 | 对本项目的建议 |
|---|---|---|---|
| Open AI Canvas（影策） | 无限画布、剧本/角色/场景/道具、Agent、图片/视频/音频节点、任务中心、时间线剪辑、3D 预演台 | README 标注 MIT；项目自述仍快速开发，提醒不经安全配置不直接公网部署 | 第一优先研究画布数据结构、3D 导演台、素材引用检查、Agent 操作审批；评估其 Go/React 是否适合局部复用 |
| AID / aid-studio | 剧本/分集、角色/道具/场景、分镜、图像/视频、配音、多 Provider、统一任务、管理后台、计费与部署 | 仓库公开为 MIT；存在多 Fork/发布入口，必须锁定官方仓库、tag 和 NOTICE | 第一优先研究领域实体、任务系统、模型管理、运营后台；适合作为业务数据模型参考 |
| Toonflow | 无限画布、文本/图片/视频节点、角色/场景素材、AI Agent、MCP、插件和本地部署 | 观察到 2.0.8 于 2026-10-27 发布；许可证文档跨版本出现 MIT / Apache-2.0+补充协议 / 更早 AGPL 的历史说明 | 第一优先研究画布与 Agent 协作；复用代码前按确切 tag 检查根 LICENSE、NOTICE 和补充协议 |
| StoryBored | 项目→场景→镜头视觉板、多 Take、角色 @handle、LoRA 训练/导入、ComfyUI HTTP API、图生视频和 Animatic | MIT；项目较新、规模较小，依赖 ComfyUI 和 engine packs | 研究分镜审核、多版本选择、角色调用、ComfyUI API 隔离和低成本工作流 |
| OpenMontage | 短剧流程：剧本→角色→场景→道具→分镜→配音→剪辑；角色参考图复用；LLM/模型配置 | AGPL-3.0；README 说明图像/视频部分示例依赖商业供应商 API | 研究产品流程和交互；若引入代码需评估 AGPL 对闭源分发/网络服务的影响 |
| OpenVideoStudio | 本地优先，剧本、分镜、角色/环境身份、关键帧、视频、旁白、字幕和成片；分阶段检查点 | Apache-2.0；项目说明有的 Pro 能力仍在 Roadmap，默认 Edge TTS 并非完全离线 | 研究阶段检查点、人工审核门、失败恢复和低显存分层；确认哪些功能真实已交付 |
| Franklin Canvas | 节点式 AI 图片/视频/音乐工作台，Agent 建立工作流，模型比较和提示词库 | 仓库公开；商业使用前需单独核验当前 LICENSE、服务依赖和 API 条款 | 研究“模型比较、节点 Agent、从一句话搭建流程”的交互，不把付费 BlockRun 通道作为唯一模型层 |
| Showrunner | 剧本文本→导演式镜头拆解→头像/配音片段与 B-roll 指令的自动编排 | 仓库/依赖许可证和实际可自托管范围需进一步审查；部分流程依赖 Claude/API | 研究 Agent 选择 on-camera / B-roll、节奏规划与镜头策略 |
| Openjutsu | 视频人物/物体替换，ComfyUI 工作流，参考人物图片、视频分析、人物追踪和遮罩 | 开源仓库存在；涉及 MiniMax H3、SAM 3.1、视觉模型等，逐项核实权重许可与代码许可 | 视频转绘专项 PoC 候选，验证单人/多人、遮挡、长镜头和声音保留 |
| Storyboarder | 手绘故事板、Fountain 剧本导入、镜头顺序、动画预览和导出 | 开源桌面应用；不是完整 AI 生成后台 | 研究专业故事板交互和导演手绘体验 |

**项目入口：**
- Open AI Canvas：https://github.com/ddcat-ai/open-ai-canvas
- AID：https://github.com/gzxx-2025/aid-studio
- Toonflow：https://github.com/HBAI-Ltd/Toonflow-app
- StoryBored：https://github.com/storybored-app/storybored
- OpenMontage：https://github.com/charliewwdev/OpenMontage
- OpenVideoStudio：https://github.com/mne03005-png/OpenVideoStudio
- Franklin Canvas：https://github.com/BlockRunAI/franklin-canvas
- Showrunner：https://github.com/doziben/showrunner
- Openjutsu：https://github.com/D3voz/openjutsu
- Storyboarder：https://github.com/wonderunit/storyboarder

## 3. 关键组件与开源模型

### 3.1 节点画布与生成工作流

| 项目 | 定位 | 许可证/注意点 | 选型意见 |
|---|---|---|---|
| Vue Flow | Vue 3 节点/边、缩放、拖动、MiniMap、状态管理 | MIT | 本项目首选，和 Vue3 主前端一致 |
| React Flow / xyflow | React 节点图组件 | MIT | 如果采用 React 前端可选；避免同一产品维护两套前端技术栈 |
| Rete.js | 可扩展节点编辑器框架 | 核心多数 MIT；部分高级插件 CC BY-NC-SA 4.0 | 商用时只选 MIT 包或自行实现对应扩展，逐包审查 |
| ComfyUI | 扩散模型节点执行引擎，支持图像、视频、音频、3D、API 和工作流 JSON | GPL-3.0；自定义节点和模型另有各自许可 | 建议作为独立推理服务，通过 HTTP/WebSocket API 对接，不把 GPL 代码复制进业务前端/后端 |

画布执行建议：Vue Flow 负责浏览器节点 UI；服务端定义 NodeType/Port Schema；图校验后编译 DAG；任务编排器执行子任务；ComfyUI 只负责具体图像/视频推理。画布节点和 ComfyUI 内部节点不是同一概念。

### 3.2 角色一致性、视频理解与替换

| 项目/模型 | 可承担的环节 | 许可证/限制 | 建议 |
|---|---|---|---|
| SAM 2 | 图片/视频目标分割、跨帧跟踪和掩码修正 | 官方代码和模型 Apache-2.0 | 人物/道具分割的基础组件；不负责判断“是不是同一个人” |
| InsightFace | 人脸检测、特征提取和比对 | 代码 MIT；官方预训练模型/训练数据注明仅非商业研究 | 商业生产不能仅凭 SDK 是 MIT 就上线；更换有商用许可的人脸模型或取得授权 |
| FaceFusion | 人脸替换、增强和视频处理工作流 | OpenRAIL-AS；其资产页列出 ArcFace/INSwapper 等 NC 或其他单独许可 | 适合技术验证/局部脸部替换；商用需逐模型替换和合规审查，不能视作无条件商用组件 |
| LivePortrait | 单张肖像驱动表情/头部动作 | 代码 MIT，但 README 提醒 InsightFace 模型非商用，商业使用需替换检测模型 | 可用于头像动画/口型辅助，不等同于视频全身替换 |
| Wan2.2 Animate-14B | 从参考角色图和驱动视频生成角色动画或人物替换 | 模型卡提供 Apache-2.0 标识；官方预处理指南说明替换掩码流程对单人视频设计，多人需额外方案 | 全身角色替换的首选 PoC；重点验证遮挡、多人、相互作用和体型差异 |
| Wan-Animate-2 | 新一代端到端角色动画，强调动作与身份保持、视角控制；2026-08-07 发布推理代码和权重 | Hugging Face 模型卡标注 Apache-2.0；仍需验证实际可用的替换模式、显存和输出质量 | 纳入新模型验证，不在未测之前把它描述为已覆盖所有视频替换场景 |
| Openjutsu | ComfyUI 之上的视频人物/道具替换产品化流程 | 代码、MiniMax H3、SAM 3.1 等权重/服务条款需要分别核验 | 可参考交互和预处理工作流，不能把上游模型的许可证混为一个许可证 |

**角色提取推荐流水线：** 视频抽帧/镜头切分 → 人体检测 → SAM 2 分割/跟踪 → 面部和全身参考帧筛选 → 视觉语言模型生成描述草稿 → 用户确认角色聚类 → 创建 Identity/Look/State → 可选训练 LoRA。声音采用独立 ASR/说话人分离/声线注册流程，不能用视觉人物识别替代声纹身份判断。

**关键限制：** 人脸嵌入相似度只能作为辅助指标；不能单独作为自动通过标准。大角度、遮挡、低清、妆容、年龄变化、动画风格和不同模型域均可能使相似度失真。身份审核应结合多参考图和人工确认。

### 3.3 图像生成

| 项目/模型 | 主要用途 | 许可证与使用建议 |
|---|---|---|
| ComfyUI + Diffusers | 图像工作流、图像编辑、ControlNet、遮罩、批处理 | ComfyUI 核心 GPL-3.0；Diffusers 代码 Apache-2.0；模型权重按模型卡单独核验 |
| Qwen-Image | 文生图/图像编辑生态，适合中文提示词与场景/产品图候选 | 官方仓库声明 Apache-2.0；是较适合优先验证的开源权重方向 |
| FLUX 系列 | 高质量场景/角色/产品图 | 不可简单写成“全部 Apache/MIT”；不同权重存在社区协议和商业授权方案，按版本/用途购买或核验 |
| Stable Diffusion WebUI | 图像生成与 LoRA/ControlNet 工具生态 | AUTOMATIC1111 仓库 AGPL-3.0；建议作为外部工具或研究参考，不直接合入专有业务代码 |

生图节点应支持参考图、角色 Identity、Look、Scene View、Asset、风格参考、ControlNet/深度/边缘约束、遮罩和局部重绘。生成结果作为媒体资产保存，生成图不自动成为角色主身份参考，需用户确认。

### 3.4 视频生成

| 模型 | 能力方向 | 许可与工程判断 |
|---|---|---|
| Wan2.2 系列 | 文生视频、图生视频、特定动画/音频驱动能力 | 代码与各 checkpoint 许可需核对；Wan2.2 Animate 有专门的人物动画/替换流程 |
| LTX-2.5 | 2026-08 发布，原生音视频同步、多镜头生成和视频生成工作流 | 代码和权重许可分离；权重使用 LTX-2.x Community License，先核验部署/商业/分发条款 |
| HunyuanVideo 1.5 | 480P/720P 文生视频、图生视频及相关蒸馏模型 | Tencent Hunyuan Community License，不应等同于 Apache-2.0 |
| CogVideoX | 文生视频/图生视频研究与 Diffusers 生态 | 仓库代码 Apache-2.0；具体 checkpoint 许可仍需核验 |

建议做模型路由而非押注单一视频模型：低成本预览、质量优先、首尾帧、人物替换、音视频同步分别配置能力路由。

### 3.5 场景白模、3D 生成和重建

| 项目/模型 | 能力 | 许可证/限制 | 用法 |
|---|---|---|---|
| Three.js | 浏览器 3D 渲染、场景图、相机、灯光、GLTF、Transform Controls | MIT | 白模编辑器底座，场景数据由业务系统保存 |
| Babylon.js Editor | 可视化 3D 场景编辑器、材质、脚本和优化工具 | 开源项目；集成前逐包检查许可证和嵌入边界 | 可做交互参考，完整编辑器未必适合直接嵌入业务 UI |
| Blender | 专业 3D 建模、Python 自动化和资产修复 | GPL-3.0-or-later | 作为离线/专业资产处理工具或渲染 Worker，不建议把 Blender 编辑器嵌入网页 |
| HunyuanWorld 1.0 | 从文字/图像生成可探索 3D 世界、全景代理、语义层和网格导出 | Tencent HunyuanWorld Community License，地域排除 EU/UK/韩国，另有使用限制 | 用于场景生成实验和全景/世界代理；不能替代所有结构化白模编辑 |
| Hunyuan3D-2.1 | 图像到生产级 3D 物件、PBR 材质 | Tencent Hunyuan 3D 2.1 Community License；排除 EU/UK/韩国，达到约定 MAU 门槛需另申请许可 | 适合生成冰箱、汽车零件、家具等资产对象，不是完整室内场景生成器 |
| TRELLIS.2 | 单图生成高质量纹理网格，GLB/PBR 等输出方向 | 官方 README 声明 MIT；依赖有单独许可 | 3D 道具生成的优先 PoC，审查 CUDA/渲染依赖 |
| TripoSR | 快速单图到网格 | MIT | 低时延粗资产/代理模型，可做预览和占位 |
| COLMAP | 多视图 SfM/MVS 摄影测量 | BSD | 从多张照片/视频帧估计相机和几何，再做网格重建 |
| Nerfstudio | NeRF/高斯泼溅训练、重建和查看 | Apache-2.0 | 以视频/多图重建场景，输出通常还需转换/清理才能成为易编辑白模 |

**推荐分工：**
- Three.js：场景编辑、对象层级、Transform、摄像机和白模渲染。
- LLM：把自然语言转成受 Schema 限制的 Scene Operation JSON。
- TRELLIS.2 / TripoSR / Hunyuan3D：场景里的单个物件资产生成。
- COLMAP / Nerfstudio / HunyuanWorld：多图/视频重建或世界级代理。
- Qwen-Image / 其他图像模型：将白模指定视图风格化为影视场景图。

### 3.6 语音与声音

| 项目 | 用途 | 许可观察 | 建议 |
|---|---|---|---|
| Qwen3-TTS | TTS、声音设计/克隆/指令式语音生成 | 官方仓库/包声明 Apache-2.0；仍按权重具体版本核对 | 首选商用可评估的本地声音候选，必须记录被克隆声音的授权 |
| CosyVoice | 多语言 TTS、流式语音、声音转换等 | 代码/模型有 Apache-2.0 项目路线，按 checkpoint 核验 | 备选 TTS/声音克隆服务 |
| GPT-SoVITS | 少样本声音克隆与语音合成 | 代码 MIT；预训练模型及训练数据另查许可 | 作为可选 Provider，商用前审查权重和训练素材 |
| RVC | 声音转换 | WebUI MIT；模型、数据和目标声音权利独立 | 适合声音转换实验，不要自动把源音轨人物当作授权声音 |
| Whisper | ASR/对白转写 | MIT | 用于台词抽取和字幕生成；需结合时间戳与人工校正 |

原声保留属于媒体处理：优先把源视频音轨原样抽离，视觉替换完成后重新封装；角色声音替换则需要对白文本、说话人映射、TTS/声音转换和口型同步，属于不同工作流。

### 3.7 视频剪辑与媒体处理

| 项目 | 能力 | 许可/注意点 | 建议 |
|---|---|---|---|
| FFmpeg | 转码、拼接、抽帧、音视频封装、滤镜、字幕、音量和导出 | 默认主要 LGPL 2.1+；启用部分 GPL 组件后构建许可变化 | 媒体处理 Worker 核心；固定构建选项并做许可证扫描 |
| OpenTimelineIO | 剪辑决策数据结构和时间线交换，支持片段/轨道/标记/转场/元数据 | Apache-2.0 项目 | 用作 timeline 数据交换层；它不是视频播放器或渲染器 |
| Kdenlive | 成熟非线性编辑 | GPL-3.0 | 外部后期参考/可导出项目，不建议把桌面应用嵌进 SaaS |
| Shotcut | 基于 MLT 的非线性桌面剪辑工具 | GPLv3 | 外部编辑参考，不作为 Web 工作台内部组件 |
| Remotion | React 程序化视频与编辑器模板 | 不是 OSI 开源软件；公司/自动化渲染需按 Remotion License 付费/满足条款 | 不作为本产品默认开放组件，除非已购买合适许可并确认终端用户使用权 |

## 4. 推荐总体技术架构

### 4.1 分层架构

```text
浏览器：Vue 3 + TypeScript
 ├─ 工作台 / 项目 / 角色 / 场景 / 资产 / 导演台
 ├─ Vue Flow：无限画布与节点编排
 ├─ Three.js：3D 白模、摄像机和视图渲染
 └─ 时间线 UI：片段、音轨、字幕、预览和编辑决策
          │ REST / SSE / WebSocket
          ▼
业务控制面：Spring Boot（可沿用 RuoYi-Vue-Plus）
 ├─ 用户/租户/权限/项目/业务数据
 ├─ 角色/场景/资产/剧本/分镜/画布元数据
 ├─ 模型 Provider/Capability/密钥/计费/审计
 ├─ 任务 API、DAG 验证和工作流执行入口
 └─ 事件与任务状态
          │ 内部 RPC / HTTP / Queue
          ▼
AI 与媒体服务：Python FastAPI + Workers
 ├─ LLM Gateway / Prompt Compiler / Vision Analyzer
 ├─ Character Ingestion / SAM2 / ASR / Diarization
 ├─ Scene Operation Compiler / 3D Asset Adapter
 ├─ ComfyUI Adapter / Video Model Adapter / TTS Adapter
 ├─ Repaint Pipeline / Quality Check
 └─ FFmpeg Media Pipeline / Export
          │
          ├─ PostgreSQL：业务数据、版本和任务索引
          ├─ Redis：缓存、短期状态、队列协调
          ├─ RabbitMQ/Celery 或 Temporal：异步编排
          ├─ S3 兼容对象存储：图片、视频、音频、GLB、LoRA
          └─ GPU Workers：ComfyUI、视频、3D、ASR/TTS 等独立池
```

### 4.2 推荐技术表

| 层次 | 首选 | 备选/说明 |
|---|---|---|
| 前端 | Vue 3 + TypeScript + Element Plus/Vben 风格 | 与现有 Vue3 项目技术习惯接近 |
| 无限画布 | Vue Flow | MIT；节点端口 Schema 和自定义节点由业务层实现 |
| 3D 视口 | Three.js + GLTFLoader + TransformControls | 对象格式首选 GLB/glTF；可选 TresJS 封装 |
| 业务后端 | Spring Boot / RuoYi-Vue-Plus | 用户熟悉现有体系时沿用；若新项目可独立模块化 |
| AI API | Python FastAPI | 将 GPU/视频/视觉处理隔离，按服务扩缩容 |
| LLM Provider | 统一 Provider Adapter，可选 LiteLLM Gateway | 不把 GPT/Claude 专有字段硬塞进一个虚假的统一接口 |
| 生图/视频工作流 | ComfyUI 独立服务 + 自定义适配器 | 对需要可控工作流的本地模型特别合适 |
| 模型推理 | vLLM / Ollama / Diffusers / ComfyUI / 原生推理服务 | 依据模型架构选推理引擎；模型权重许可分开管理 |
| 任务编排 | MVP：Celery + RabbitMQ；规模化长流程：Temporal | Temporal 支持持久化 Workflow 和失败恢复；先验证团队运维能力 |
| 数据库 | PostgreSQL | JSONB 保存场景图、参数快照；核心字段结构化 |
| 缓存 | Redis | 缓存、限流、短期事件，不用它作为唯一任务事实来源 |
| 对象存储 | S3 API 抽象层 | 可选自建/云对象存储，按所选产品许可证和运维能力确定 |
| 视频处理 | FFmpeg | 固定构建特性、动态链接和分发策略，执行 SBOM/License Scan |
| 时间线格式 | 自有 Timeline Schema + OTIO 导入导出 | OTIO 不保存媒体本体，只引用外部媒体 |
| 监控 | Prometheus + Grafana + OpenTelemetry | 追踪从节点到模型 Worker 的全链路耗时 |

### 4.3 为什么保留 Java 业务控制面

角色、场景、资产、项目、剧本、权限、模型配置、账单和任务管理均属于长期稳定的业务数据，适合放在 Spring Boot 应用服务中；Python 适合管理 PyTorch/CUDA、OpenCV、FFmpeg、模型依赖和 GPU Worker。两者通过 API/事件通信，避免把 GPU 依赖带入主业务服务。

若沿用现有 RuoYi-Vue-Plus，建议新增 `video-workbench` 业务域模块，避免把生图/视频推理代码塞入 Java Controller。模型执行由独立 Python 服务负责。

## 5. 核心技术设计

### 5.1 人物资产

**数据层：** Character（稳定身份）→ CharacterVersion → Look/Outfit → State（镜头级快照）→ VoiceProfile → ModelBinding（LoRA/身份约束）。角色被 Shot 引用时锁定对应版本。

**图片解析：** 图像质量筛选、人物框/分割、参考图去重、视觉描述草稿、用户确认。

**视频解析：** 镜头切分 → 采样帧 → 人物检测和跟踪 → 轨迹聚类 → 关键帧选取 → 人物资料草稿 → 人工合并/拆分。

**声音解析：** 源音轨抽取 → ASR → 说话人分段/聚类 → 用户人工映射 → 原声绑定或授权的 VoiceProfile。声纹模型须单独核对许可证和数据保护义务。

**身份保持策略：** Reference Images + 可用 FaceID/Adapter + Character LoRA + Prompt Assembly + 镜头级质量审核。身份模型不适用时降级为多参考图/局部修复流程，不能假装所有模型都有统一 FaceID 输入能力。

### 5.2 3D 白模和场景图

白模的真源是 JSON Scene Graph，而非一张图片。建议统一存储坐标单位、世界坐标系、父子层级、相机、灯光、几何参数和材质。

自然语言编辑过程：
1. 前端向 LLM 提供当前 Scene Graph 的精简摘要和用户指令。
2. LLM 输出符合 JSON Schema 的操作列表，例如 `add_object`、`set_transform`、`set_material`、`set_camera`、`delete_object`。
3. 服务端检查对象 ID、坐标边界、操作权限、单位和版本冲突。
4. 前端展示变更预览；确认后应用并生成新 SceneVersion。
5. 支持 undo/redo 和版本差异比较。

绝不让 LLM 直接执行任意 JS、Python 或原始 SQL；所有场景编辑必须走白名单 Operation API。

### 5.3 白模视图生成

```text
SceneVersion + CameraPreset
        │
        ▼
Three.js 渲染：Clay/Whitebox + Depth + Normal + Edge
        │
        ▼
Image Generation Adapter（I2I / ControlNet / Reference）
        │
        ▼
Lookdev：材质、灯光、天气、色彩、影视风格
        │
        ▼
SceneView Image（回链 SceneVersion + Camera + Prompt + Model）
```

每个视图必须保存 `camera_id`、`scene_version_id`、图像模型、模型版本和提示词。不同机位的图不能只依赖同一张概念图，否则建筑结构和摆设可能漂移。

### 5.4 视频转绘

**MVP PoC 对比：**
- FaceFusion：脸部替换速度/成熟度路线，但依赖权重的商业许可是主要障碍；仅做 Face-only 方案。
- Wan2.2 Animate：完整角色动画/替换路线，官方说明替换预处理主要针对单人视频；多人和人物互动要自行扩展。
- Wan-Animate-2：作为 2026 年新发布模型的重点候选，需实测替换模式、视角控制、输出质量、显存和许可适用范围。
- Openjutsu：研究端到端产品化包装、提示词分析、掩码和 ComfyUI 工作流。

**分段方式：** 源视频先镜头切分；镜头内再按时间窗和算力限制切块；每块带前后文重叠帧，合并时去重并进行帧间衔接。不得简单按固定 N 秒硬切后丢弃状态。

**声音：** 原声模式优先复用源音频流；角色声音模式需独立处理对白和口型。背景音乐/环境音应与对白分轨保存。

**质量检测：** 人物身份、主体遮罩边缘、背景结构、服装、连续性、抖动、音画同步、镜头切口。检测结果输出置信度和问题时间码，供用户选择重做。

### 5.5 模型能力注册

每个模型不能只有 `model_name` 和 `api_key`。建议维护：
- `capability_type`：text/chat/vision/image_gen/image_edit/video_gen/video_repaint/tts/asr/voice_conversion/3d_gen/segmentation。
- `input_schema` / `output_schema`：媒体类型、数量、大小、宽高、时长、fps、音频等。
- `feature_flags`：reference_image、first_frame、last_frame、pose_video、mask_video、native_audio、seed、negative_prompt 等。
- `limits`：上下文、最大时长、并发、像素、显存档位。
- `license_profile`：代码许可证、权重许可证、第三方依赖、商用范围、地域限制、MAU/收入门槛、再分发条件。
- `cost_profile`：按调用/像素/帧/秒/Token/显存时长计价。

任务发起前做能力验证，不能让用户选一个不支持“首尾帧”的模型后再在后台静默丢弃参数。

## 6. 任务系统和 GPU 调度

### 6.1 任务分类

| 队列 | 任务 | 资源特征 |
|---|---|---|
| CPU-MEDIA | 抽帧、探测、转码、音轨拆分、拼接 | CPU/磁盘/网络 I/O |
| GPU-VISION | 检测、分割、ASR、视觉理解 | 中小型 GPU 模型 |
| GPU-IMAGE | 文生图、图生图、修复、放大 | 显存/计算密集 |
| GPU-VIDEO | 文生视频、图生视频、视频转绘 | 显存和时长成本最高 |
| GPU-3D | 单物件 3D、场景重建和网格处理 | 显存/CPU 内存/磁盘 |
| GPU-AUDIO | TTS、声音转换、口型同步 | GPU/实时音频资源 |

### 6.2 多 GPU 规则

- Worker 注册 GPU 型号、显存、CUDA/驱动、模型缓存、可接受任务类型和并发上限。
- 单卡 8GB 不代表可以直接运行 14B 视频模型；多卡显存也不会自动合并。必须由推理引擎明确支持模型切分/张量并行/CPU Offload/量化后才可使用。
- 长视频与模型训练任务应和交互式小任务隔离队列，防止训练占满 GPU 后影响用户体验。
- 每个任务记录实际模型和 Worker，失败后可在兼容 Worker 上重试。
- 建立模型冷启动、权重驻留、显存碎片、并发与吞吐基准。

## 7. 数据与接口边界

主业务库保存用户、项目、角色、场景、资产、剧本、分镜、画布和任务索引；对象存储保存媒体和模型权重。Scene Graph 和 Workflow Graph 用版本化 JSONB 保存；每次执行生成不可变输入快照。

推荐核心事件：
- `CharacterIngestionRequested / Completed`
- `SceneOperationPreviewed / Applied`
- `StoryboardGenerationRequested / Completed`
- `WorkflowValidated / ExecutionStarted / NodeCompleted / ExecutionFailed`
- `VideoRepaintRequested / ShotCompleted / Completed`
- `TimelineRenderRequested / Completed`

异步接口统一返回任务 ID，不长期占用 HTTP 请求等待视频推理。模型 Provider Adapter 管理差异化参数和回调。

## 8. 许可证与合规风险清单

| 项目/模型 | 观察到的许可 | 商业使用风险提示 |
|---|---|---|
| Vue Flow | MIT | 核验实际依赖版本即可 |
| Three.js | MIT | 第三方扩展、模型资产另行核验 |
| ComfyUI | GPL-3.0 | 独立部署、API 调用；避免复制 GPL 代码进专有程序，仍需法务评估整体分发/网络服务方式 |
| Open AI Canvas | MIT（项目 README） | 第三方依赖和模型许可证分开处理；快速开发阶段需审查安全与数据迁移 |
| AID | MIT（仓库 LICENSE） | 版权声明、NOTICE、基于框架部分和第三方库逐项核验 |
| OpenMontage | AGPL-3.0 | 网络服务和衍生修改需评估 AGPL 义务 |
| OpenVideoStudio | Apache-2.0 | 模型/Provider/媒体资源的许可不随仓库许可证自动覆盖 |
| Toonflow | 按版本核验 | 当前不同说明存在历史许可变更/补充协议描述，必须使用具体 tag 根 LICENSE 与完整协议 |
| FaceFusion | OpenRAIL-AS | 模型资产单独许可；ArcFace/INSwapper 等可能非商业，不建议默认商用 |
| InsightFace | 代码 MIT，模型非商业研究用途 | 代码许可证不能代表预训练权重许可证 |
| Hunyuan3D-2.1 | Tencent Community License | 地域限制；约定 MAU 门槛可能触发额外商业授权，且有用途与再分发义务 |
| HunyuanWorld-1.0 | Tencent Community License | 地域排除 EU/UK/韩国；用途限制需随产品分发 |
| LTX-2.5 | LTX-2.x Community License | 代码和权重分开；核对商业授权、模型分发和服务条款 |
| Wan-Animate-2 | Hugging Face 模型卡 Apache-2.0 | 必须重新检查模型卡、代码仓库、依赖和权重文件是否一致 |
| Qwen-Image | Apache-2.0 | 核验模型权重和具体衍生版本 |
| Qwen3-TTS | Apache-2.0 | 用户声音授权、训练数据来源单独处理 |
| FFmpeg | LGPL 2.1+；部分构建启用 GPL 组件会变化 | 固定构建 flags，保存配置、NOTICE 和 SBOM |
| Remotion | 专有 Remotion License | 不是 OSI 开源；自动化编辑/渲染和公司规模可能需要许可，不作为默认方案 |

**许可证治理要求：** 每个 Provider/模型/LoRA/自定义节点/模型权重应登记代码许可证、模型许可证、权重来源、第三方依赖、商业许可证据、地域范围、分发条件、版本和审核状态。模型被设为“商用可用”前必须通过审核；未经审核的权重只能进入实验环境。

## 9. 推荐实施路线

### 9.1 第一阶段 PoC

1. 对 Open AI Canvas、AID、Toonflow 做代码级架构走查：数据库实体、前端节点实现、任务表、模型配置、部署方式、升级和安全边界。
2. Vue Flow + Three.js 完成浏览器白模操作 Demo：房间/办公室/街道简单模板、鼠标 Transform、Scene Graph 保存、自然语言 Operation JSON。
3. ComfyUI 独立部署，完成 Qwen-Image/合规图像模型调用和 Wan/LTX 等视频模型 API 封装。
4. 做 Wan2.2 Animate 与 Wan-Animate-2 视频替换基准：单人正面、侧面、全身、遮挡、走动、快速转身、镜头切换，按 5–10 秒片段记录耗时和失败类型。
5. 做 FFmpeg 时间线拼接和原声保留验证；完成 Qwen3-TTS 角色声音试听。

### 9.2 MVP 推荐边界

- 角色：先手工维护 Identity/Look/Voice 和参考图；支持图片提取候选，视频批量提取放入 P1。
- 场景：先做结构化白模和 Three.js 鼠标编辑；自然语言白模操作做 P1；图片/视频重建不作为首个交付门槛。
- 导演台：结构化剧本与镜头管理，支持 GPT/Claude/本地模型；每镜头多张分镜图候选和首尾帧管理。
- 画布：文字/图片/角色/场景/资产/图像生成/视频生成/拼接/审核基础节点；后端 DAG 校验和可恢复任务。
- 剪辑：片段排序、修剪、拆分、音轨、字幕和 MP4 导出。
- 视频转绘：作为 P1 独立能力，先单人、短片段、单角色替换，后扩展多人和长视频。

### 9.3 开发顺序

1. 建立业务实体和资产版本体系。
2. 建立模型能力注册和任务中心。
3. 完成角色/场景/资产管理。
4. 完成导演台与结构化分镜。
5. 完成白模编辑器和场景视图生成。
6. 完成画布 DAG 执行和图像/视频生成。
7. 完成时间线剪辑和导出。
8. 完成视频解析、人物替换、声音策略和质量审核。

## 10. PoC 验收指标

| PoC | 量化/验证点 | 通过条件建议 |
|---|---|---|
| 角色参考 | 同一角色在 5 个不同景别/角度镜头 | 用户盲审可辨认同一身份；失败镜头可以局部重做 |
| 场景白模 | 文字生成房间/办公室/道路布局 | 可选择对象并修改 Transform；刷新后数据不丢失 |
| 自然语言编辑 | “把窗户向左移动 0.5m，灯光改暖色” | 生成结构操作预览；无任意代码执行；支持撤销 |
| 白模转视图 | 同一 SceneVersion 3 个 CameraPreset | 保存机位和来源，图像能回链到场景版本 |
| 视频转绘 | 单人 5–10 秒视频多姿态测试 | 记录耗时、显存、身份、边缘、背景和音画同步结果 |
| 原声保留 | 原视频转绘后声音 | 音轨时长与同步点无明显漂移，支持音视频独立重封装 |
| 工作流执行 | 20–50 节点依赖图，失败节点重跑 | 不重跑无关分支；任务刷新后仍可追踪 |
| 成片导出 | 多片段+配音+字幕 | FFmpeg 输出可播放，时间线草稿可复开修改 |

## 11. 主要参考资料（官方仓库/文档优先）

以下链接作为调研来源。许可证及模型能力会持续变化，正式商用前应再次检查所用 tag、权重模型卡和全部依赖。

### 完整工作台
- Open AI Canvas：https://github.com/ddcat-ai/open-ai-canvas
- AID：https://github.com/gzxx-2025/aid-studio
- AID MIT LICENSE：https://github.com/shijue-aid/aid-studio/blob/main/LICENSE
- Toonflow：https://github.com/HBAI-Ltd/Toonflow-app
- Toonflow releases：https://github.com/HBAI-Ltd/Toonflow-app/releases
- Toonflow license notes：https://github.com/yuewucl/HBAI-Ltd_Toonflow-app/blob/master/docs/README.en.md
- StoryBored：https://github.com/storybored-app/storybored
- OpenMontage：https://github.com/charliewwdev/OpenMontage
- OpenVideoStudio：https://github.com/mne03005-png/OpenVideoStudio
- Franklin Canvas：https://github.com/BlockRunAI/franklin-canvas
- Showrunner：https://github.com/doziben/showrunner
- Openjutsu：https://github.com/D3voz/openjutsu
- Storyboarder：https://github.com/wonderunit/storyboarder

### 画布、推理和模型
- Vue Flow：https://github.com/bcakmakoglu/vue-flow
- React Flow：https://github.com/xyflow/xyflow
- Rete.js licensing：https://retejs.org/docs/licensing/
- ComfyUI：https://github.com/comfyanonymous/ComfyUI
- Diffusers：https://github.com/huggingface/diffusers
- Qwen-Image：https://github.com/QwenLM/Qwen-Image
- Wan2.2：https://github.com/Wan-Video/Wan2.2
- Wan-Animate-2 model card：https://huggingface.co/Wan-AI/Wan2.2-Animate-2-14B
- HunyuanVideo 1.5：https://github.com/Tencent-Hunyuan/HunyuanVideo-1.5
- LTX-2.5 / LTX-2：https://github.com/Lightricks/LTX-2
- CogVideo：https://github.com/zai-org/CogVideo

### 人物、声音和 3D
- SAM 2：https://github.com/facebookresearch/sam2
- InsightFace license：https://github.com/deepinsight/insightface
- FaceFusion license：https://docs.facefusion.io/introduction/licenses
- LivePortrait：https://github.com/KwaiVGI/LivePortrait
- Qwen3-TTS：https://github.com/QwenLM/Qwen3-TTS
- RVC：https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI
- Three.js：https://github.com/mrdoob/three.js
- Babylon.js Editor：https://github.com/BabylonJS/Editor
- Blender：https://www.blender.org/
- HunyuanWorld-1.0：https://github.com/Tencent-Hunyuan/HunyuanWorld-1.0
- HunyuanWorld license：https://github.com/Tencent-Hunyuan/HunyuanWorld-1.0/blob/main/LICENSE
- Hunyuan3D-2.1：https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1
- Hunyuan3D license：https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/main/LICENSE
- TRELLIS.2：https://github.com/microsoft/TRELLIS.2
- TripoSR：https://github.com/VAST-AI-Research/TripoSR
- COLMAP：https://github.com/colmap/colmap
- Nerfstudio：https://github.com/nerfstudio-project/nerfstudio

### 后期、任务和声音
- FFmpeg license：https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md
- OpenTimelineIO：https://opentimelineio.readthedocs.io/
- Kdenlive：https://github.com/KDE/kdenlive
- Shotcut：https://github.com/mltframework/shotcut
- Remotion license：https://www.remotion.dev/docs/terms
- Celery license：https://github.com/celery/celery/blob/main/LICENSE
- Temporal：https://github.com/temporalio/temporal

---

**最终推荐：** 以 Open AI Canvas / AID / Toonflow 的产品流程为对标；Vue Flow + Three.js 建立自主画布与 3D 场景编辑能力；Java 控制面管理业务和权限；Python + ComfyUI 管理推理；Wan Animate 系列做视频角色替换验证；FFmpeg + OpenTimelineIO 完成视频拼接和时间线交换。先做闭环，再做场景级重建和长视频自动化，避免第一版同时承担所有高难度 AI 任务。
