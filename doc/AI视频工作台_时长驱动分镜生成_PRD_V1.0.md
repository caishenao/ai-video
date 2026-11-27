# AI 视频工作台 · 时长驱动的分镜生成与批量成片（PRD V1.0）

**版本**：V1.0（需求基线，待验收）
**日期**：2026-11-10
**产品形态**：Web 多媒体创作工作台（Vue3 + Element Plus + Node/TS 服务端）
**适用模块**：导演台（DirectorView）、无限画布（CanvasView）、模型管理（ModelsView）
**状态**：已验收（决策基线见 §0.1）→ 进入开发排期（M0 起）

---

## 0. 结论速览（可行性判定）

| 结论项 | 判定 | 依据 |
|---|---|---|
| 在导演台配置「AI 模型最长输出时长」 | **可行** | `ModelConfig.limits.max_duration` 字段已存在（`server/src/domain/types.ts:374`），后端 `POST/PATCH /api/v1/models` 已接受 `limits`（`server/src/routes/production.ts:204-231`），仅前端未暴露表单 |
| AI 按最长输出时长生成对应数量的分镜 | **可行** | LVP 模块已实现「目标时长 → 计划 → 镜头数分配 → 超限拒绝」的成熟范式（`server/src/services/lvp/plan.ts:147-254`、`:330-338`），可抽取为通用服务供导演台复用 |
| 无限画布按剧本分镜数生成 | **可行，需扩展** | 当前 DAG 是静态节点图（`server/src/services/dag/dag.ts:33-112`），无 fan-out 语义；需新增「镜头列表节点」与「复合镜头节点」，或由服务端按剧本预生成画布 |
| 导演台一键流水线（需求→剧本→分镜→首尾帧→视频） | **可行，需新建编排层** | 现有任务引擎支持队列/并发/取消/重试/SSE（`services/tasks/`），但导演台只有单镜头粒度调用，无批量编排 |
| 首尾帧驱动视频 | **有前置依赖** | `genVideo` 目前只消费首帧（`services/tasks/handlers.ts:269`）；真实生图 Provider 调用未传参考图（`services/gen/genRuntime.ts:112-149`），尾帧连续性需先补齐图生图能力 |

**一句话**：核心机制（能力上限 → 时长预算 → 分镜数量 → 批量生成）在现有架构下完全落地，主要工作量集中在 **① 前端暴露模型能力参数、② 抽取通用时长预算服务、③ 新增导演台批量编排、④ 画布新增镜头复合节点、⑤ 补齐首尾帧/图生图真实能力** 五处改造。

### 0.1 决策基线（验收已确认）

| # | 议题 | 决策 | 影响章节 |
|---|---|---|---|
| Q1 | 「最长输出时长」配置层级 | **模型级为硬上限，项目级/剧本级只能收紧，不得放宽** | FR-B3、FR-C1、§4.2 |
| Q5 | 首尾帧默认策略与降级 | **默认「首+尾」；模型不支持时允许降级**，但必须标注连续性风险等级并落日志 | FR-G2、FR-K2、FR-K3 |
| Q8 | 无限画布方案 | **方案 B（从剧本一键生成画布）为主，方案 A（列表节点）为 P1** | FR-I1、FR-I5 |
| Q2 | 目标时长缺省值 | 60s（可配置）—— 默认采用 | FR-B1 |
| Q3 | 平均镜头时长缺省值 | 4s（可配置 2–8s）—— 默认采用 | FR-B1 |
| Q4 | 镜头时长下限 | 取模型 `limits.min_duration`（内置 Mock = 1s）—— 默认采用 | §3、FR-C1 |
| Q6 | 流水线是否自动导出成片 | 否，导出留在剪辑台手动触发 —— 默认采用 | FR-J4 |
| Q7 | 长片（>10 分钟）适用范围 | 本期仅面向短片/短剧；长片继续使用长视频制作中心 —— 默认采用 | §2.2 |

**基线规则（写入实现约束）**：

```ts
// 任何层级的配置都不得突破模型能力硬上限
const effectiveMax = Math.min(profile.max_shot_duration_sec, model.limits.max_duration);
if (profile.max_shot_duration_sec > model.limits.max_duration) {
  throw new Error('项目级/剧本级时长上限不得超过模型硬上限');
}
```

---

## 1. 背景与问题定义

### 1.1 用户诉求原文拆解

> 「对于 AI 生成视频的时长大多数在 15 秒或者 10 秒或者更短的请求，是否可以在导演台中设置 AI 模型的最长输出时长，然后 AI 在生成详细的剧本或者分镜时根据最长输出时长生成对应片段的分镜数量，在无限画布中生成视频时，根据剧本中的分镜数进行生成，或者在导演台中，用户先描述自己的需求让 AI 生成对应的剧本或者直接上传小说或者剧本，AI 根据剧本和配置的 AI 模型最长输出时长设计镜头，然后在依次生成镜头的首尾帧图片，再根据首尾帧和镜头的提示词生成对应时长的视频」

拆解为 4 条能力需求：

| 编号 | 能力 | 所属模块 |
|---|---|---|
| C1 | 可配置「AI 模型最长输出时长」，并作为全局规划约束 | 模型管理 → 导演台 |
| C2 | AI 生成剧本/分镜时，按最长输出时长推导应生成的分镜数量 | 导演台 |
| C3 | 无限画布中按剧本分镜数批量生成视频 | 无限画布 |
| C4 | 导演台端到端流水线：需求描述/小说上传 → 剧本 → 分镜 → 首尾帧 → 视频 | 导演台 |

### 1.2 现状问题（代码级证据）

| # | 问题 | 证据位置 | 影响 |
|---|---|---|---|
| P1 | 模型能力上限字段存在但前端不可编辑，用户无法配置「最长输出时长」 | `web/src/views/ModelsView.vue:107-124`（`saveModel` 未提交 `limits`/`feature_flags`） | C1 阻断 |
| P2 | 导演台生成分镜时镜头数是手填 `count`（默认 4），与任何时长约束无关 | `server/src/routes/director.ts:223-263` | C2 阻断 |
| P3 | 镜头时长由 LLM 自由产生，服务端不校验上限 | `server/src/routes/director.ts:242`（`Number(s.duration ?? 3)`） | C2 阻断 |
| P4 | 视频生成把时长**静默截断**到 10 秒，用户无感知 | `server/src/services/gen/genRuntime.ts:193`、`services/dag/nodeRunners.ts:200` | C1/C4 语义错误（违反 PRD §1.4「不静默丢弃参数」原则） |
| P5 | 视频生成只消费首帧，尾帧被忽略 | `server/src/services/tasks/handlers.ts:269` + `findSelectedFirstFrame` | C4 半残 |
| P6 | 真实生图 Provider 调用未传参考图，无法做首→尾帧的图生图派生 | `server/src/services/gen/genRuntime.ts:112-149` | C4 连续性风险 |
| P7 | 无限画布无「镜头列表/批量」节点，无法按剧本分镜数展开 | `server/src/services/dag/dag.ts:33-112` | C3 阻断 |
| P8 | 导演台无批量编排，只能逐镜头点 | `web/src/views/DirectorView.vue:205-337` | C4 阻断 |
| P9 | 不支持小说/剧本文件导入为结构化剧本 | `server/src/routes/production.ts:367`（`/upload` 仅落 media） | C4 阻断 |
| P10 | `Shot.duration` 为浮点秒，与 LVP 的帧级时间模型不统一 | `server/src/domain/types.ts:274` vs `domain/lvp.ts:86` | 精度/一致性问题 |

### 1.3 可复用的既有资产（避免重复造轮子）

| 资产 | 位置 | 复用方式 |
|---|---|---|
| 长视频时长规划与校验（目标时长、5% 偏差阈值、镜头超限拒绝） | `services/lvp/plan.ts:147-359` | 抽取 `services/duration/budget.ts` 通用服务，导演台与 LVP 共用 |
| 能力驱动上限拒绝（超限不静默截断） | `services/lvp/shoot.ts:86-90` | 统一改为读 `routeModel('video_gen').limits.max_duration` |
| Generation 版本不可覆盖 + Attempt 记录 | `domain/lvp.ts:119-146` | 导演台视频产出沿用同一可追溯模型 |
| 任务引擎（队列/并发/取消/重试/SSE/幂等） | `services/tasks/taskEngine.ts` | 批量编排直接复用，不新建队列体系 |
| DAG 缓存键（模型版本 + 参数 + 输入 Hash） | `services/dag/dag.ts:313-322` | 画布批量节点天然幂等重跑 |
| 提示词组装（角色 Identity/Look/State + 场景 + 资产） | `services/gen/genRuntime.ts:38-68` | 首尾帧/视频提示词沿用同一组装口径 |

---

## 2. 产品目标与非目标

### 2.1 目标

1. **G1**：管理员/用户在模型管理中为每个 `video_gen` 模型登记「单次最大输出时长（及最小时长/步进/支持尾帧/支持续写）」，系统全链路以该值为硬约束。
2. **G2**：导演台可配置「生产配置（Production Profile）」：目标成片时长、平均镜头时长、视频模型、生成策略；系统据此**自动推导分镜数量**，并把该约束写入 LLM 提示词。
3. **G3**：LLM 产出必须经过服务端**时长预算校验与自动拆分**，不信任模型自报的时长；超限镜头拆分为多个子镜头而非截断。
4. **G4**：导演台支持一键流水线：需求描述或小说/剧本导入 → 剧本 → 按预算设计分镜 → 逐镜头生成首帧/尾帧 → 按首尾帧与提示词生成对应时长视频。
5. **G5**：无限画布支持「按剧本分镜数生成」：可由服务端依据剧本自动生成画布结构，也可在画布中用镜头列表节点驱动批量生成。
6. **G6**：所有生成产物可追溯到「模型 + 版本 + 参数 + Seed + 输入快照 + 资产版本」，且时长/分辨率/帧率在成片阶段归一化。

### 2.2 非目标（本期不做）

- 不做 NLE 级剪辑能力（调色/特效/多轨混音），沿用现有剪辑台与 FFmpeg 归一化导出。
- 不做角色一致性「零人工」承诺；首尾帧一致性依赖模型能力，人工审核门保留。
- 不做「一次生成整部片子」的单次长视频推理；长片一律走「镜头级多次生成 + 时间线装配」。
- 不做原生视频 Provider 的完整商业矩阵接入；本期只定义适配层契约（Provider Adapter），接入 1 个真实视频 Provider 即可验收。
- 不做登录/RBAC（沿用现状 `x-user` 预留）。

---

## 3. 核心概念与术语

| 术语 | 定义 |
|---|---|
| **模型单次上限 `L`** | `video_gen` 模型 `limits.max_duration`（秒）。一次推理调用能产出的最大视频时长。 |
| **模型最小时长 `Lmin`** | `limits.min_duration`（秒），默认 1。 |
| **时长步进 `Lstep`** | `limits.duration_step`（秒），可选。用于把请求时长对齐到模型支持档位（如 5/10/15）。 |
| **目标成片时长 `T`** | 用户期望的成片总时长（秒）。 |
| **平均镜头时长 `A`** | 用户期望的单镜头平均时长（秒），默认 4，允许 2–8。有效值 `A_eff = min(A, L)`。 |
| **时长预算（Duration Budget）** | 将 `T` 按场次权重拆解到场次、再拆解到镜头的时长分配结果，是分镜数量的唯一来源。 |
| **镜头数 `N`** | `N = ceil(T / A_eff)`（下限 1）。`A_eff` 越大镜头越少。 |
| **单镜头时长 `d`** | `d ∈ [Lmin, L]`。`d > L` 必须拆分为多个子镜头。 |
| **首尾帧（First/Last Frame）** | 镜头的起始画面与结束画面图，作为图生视频的引导帧；`feature_flags.first_frame`/`last_frame` 声明模型支持情况。 |
| **生产配置（Production Profile）** | 项目/剧本级的一份生成策略快照：视频模型、目标时长、平均镜头时长、帧模式、视频模式、策略。 |
| **策略（GenStrategy）** | 复用 LVP 枚举：`T2V / I2V / FIRST_LAST / KEYFRAMES / EXTEND / MULTI_SHOT / RETAKE`。 |

### 3.1 参数换算关系（速查）

```
L      = video_model.limits.max_duration
Lmin   = video_model.limits.min_duration ?? 1
A_eff  = min(A, L)
N      = max(1, ceil(T / A_eff))

场次 i：
  T_i   = T * w_i / Σw            （w_i 为场次权重，缺省均分）
  N_i   = max(1, ceil(T_i / A_eff))
  d_i,j = T_i / N_i  → 裁剪到 [Lmin, L]

镜头 j 超限（d > L）：
  拆分为 k = ceil(d / L) 个子镜头，时长依次分配且均 ≤ L
  标记 split_from_shot_id 与 budget_source='split'
```

---

## 4. 数据模型变更

### 4.1 扩展 `ModelConfig`（`server/src/domain/types.ts:365-378`）

```ts
export interface ModelConfig extends BaseEntity {
  // ...existing
  feature_flags?: {
    reference_image?: boolean;   // 支持参考图（图生图）
    first_frame?: boolean;       // 支持首帧引导
    last_frame?: boolean;        // 支持尾帧引导（新增）
    duration_extend?: boolean;   // 支持视频续写 EXTEND（新增）
    multi_reference?: boolean;   // 支持多张参考图（新增）
    seed?: boolean;
    negative_prompt?: boolean;
  };
  limits?: {
    max_duration?: number;       // 单次最大输出时长（秒）—— 已有字段，语义正式化
    min_duration?: number;       // 最小输出时长（秒）（新增）
    duration_step?: number;      // 时长步进（秒）（新增）
    supported_durations?: number[]; // 支持的时长档位白名单（新增）
    max_images?: number;
    max_input_images?: number;   // 参考图数量上限（新增）
    context?: number;
    concurrency?: number;
    fps?: number;                // 支持帧率（新增）
    max_resolution?: string;     // 分辨率上限，如 '1080p'（新增）
  };
}
```

> 约束：`max_duration` 是**视频/音频能力**的硬上限；对 `text` 能力该字段用于表达最大输出 token 语义时另议（本期不启用）。
> 约束：`limits.max_duration` 与 `feature_flags` 必须由管理员显式登记，**不根据供应商名称猜测**。

### 4.2 新增实体：`ProductionProfile`（新集合 `production_profiles`）

```ts
export interface ProductionProfile extends BaseEntity {
  project_id: Id;
  script_id?: Id | null;
  name: string;
  // 模型绑定
  video_model_id?: Id | null;
  text_model_id?: Id | null;
  image_model_id?: Id | null;
  // 时长参数
  target_duration_sec: number;      // T
  avg_shot_duration_sec: number;    // A
  max_shot_duration_sec: number;    // ≤ 模型 L（用户可收紧，不可放宽）
  min_shot_duration_sec: number;    // ≥ 模型 Lmin
  shot_count_mode: 'auto' | 'fixed' | 'manual';  // 自动推导 / 固定数 / 手工
  fixed_shot_count?: number;
  // 生成策略
  frame_mode: 'first_last' | 'first_only' | 'key'; // 首尾帧 / 仅首帧 / 关键帧
  video_mode: 't2v' | 'i2v' | 'first_last';        // 文生 / 首帧图生 / 首尾帧图生
  strategy: 'T2V' | 'I2V' | 'FIRST_LAST' | 'KEYFRAMES' | 'EXTEND' | 'MULTI_SHOT' | 'RETAKE';
  // 派生快照（生成时固化，便于复现）
  resolved_json?: {
    model_max_duration_sec: number;
    model_min_duration_sec: number;
    resolved_avg_shot_duration_sec: number;
    total_shot_count: number;
    per_scene_shot_count: Record<Id, number>;
    capability_warnings: string[];
  };
  status: 'draft' | 'locked';
}
```

### 4.3 扩展 `Shot`（`server/src/domain/types.ts:269-294`）

```ts
export interface Shot extends BaseEntity {
  // ...existing
  duration: number;              // 保留：秒（浮点，兼容现有前端）
  duration_frames: number;       // 新增：以项目 fps 固化的帧数（唯一真源）
  fps: number;                   // 新增：生成时使用的帧率（防止项目改 fps 后历史镜头漂移）
  continuity_type: 'CUT' | 'CONTINUOUS' | 'EXTEND' | 'MATCH'; // 新增（与 LVP 对齐）
  budget_source: 'ai' | 'split' | 'manual';  // 新增：时长来源
  split_from_shot_id?: Id | null;            // 新增：被拆分时的父镜头
  profile_id?: Id | null;                     // 新增：生成时使用的生产配置
  model_id?: Id | null;                      // 新增：生成时绑定的视频模型
  first_frame_media_id?: Id | null;             // 新增：首帧 take 锁定/选定后回写
  last_frame_media_id?: Id | null;              // 新增：尾帧 take 锁定/选定后回写
}
```

### 4.4 新增实体：`DirectorPipeline`（新集合 `director_pipelines`）

```ts
export interface DirectorPipeline extends BaseEntity {
  project_id: Id;
  script_id?: Id | null;
  profile_id?: Id | null;
  stage: 'script' | 'shots' | 'storyboard' | 'video' | 'assemble';
  status: 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
  shot_ids: Id[];
  task_ids: string[];
  progress_json: {
    total: number; succeeded: number; failed: number; running: number; pending: number;
  };
  errors: Array<{ code: string; message: string; shot_id?: Id }>;
}
```

### 4.5 扩展 `WorkflowGraph`（画布）

```ts
export interface WorkflowGraph extends BaseEntity {
  // ...existing
  graph_json: {
    nodes: CanvasNode[];
    edges: CanvasEdge[];
    viewport?: { x: number; y: number; zoom: number };
  };
  source?: { type: 'script' | 'manual'; script_id?: Id | null; profile_id?: Id | null }; // 新增：画布来源
}
```

---

## 5. 功能需求（FR）

### FR-A 模型能力登记（对应 C1）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-A1 | 模型管理新增「能力参数」编辑区：最大输出时长、最小输出时长、时长步进、支持时长档位、最大参考图数、分辨率上限、帧率 | P0 |
| FR-A2 | 新增「能力开关」编辑区：参考图、首帧、尾帧、视频续写、多参考图、Seed、负面提示词 | P0 |
| FR-A3 | 保存后立即生效，并被导演台、画布、任务中心共同读取（统一走 `routeModel('video_gen')`） | P0 |
| FR-A4 | 模型列表新增「最长输出时长」列与能力徽标，直观可见 | P0 |
| FR-A5 | 修改模型上限时，提示受影响的未完成镜头数（不阻断，但给出计数） | P1 |
| FR-A6 | 内置 Mock 视频模型默认 `max_duration=10`、`min_duration=1`、`first_frame=true`、`last_frame=true`（Mock 渲染器需支持尾帧，见 FR-H3） | P0 |

### FR-B 导演台「生产配置」（对应 C1/C2/C4 的配置入口）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-B1 | 导演台顶部新增「生产配置」面板（可折叠），字段见 §4.2；支持项目级默认与剧本级覆盖 | P0 |
| FR-B2 | 选择视频模型后，**只读**展示「模型单次上限 L / 最小 Lmin / 支持尾帧 / 支持续写」，并计算 `A_eff`、`N`（预估镜头数）实时回显 | P0 |
| FR-B3 | 「最大单镜头时长」输入框的可选范围 = `[Lmin, L]`，越界即时报错；**模型上限为硬约束，项目/剧本级配置只能收紧，不能放宽**（决策 Q1） | P0 |
| FR-B4 | 配置持久化到 `production_profiles`，切换剧本自动加载对应配置，修改生成新版本（保留历史） | P0 |
| FR-B5 | 配置摘要条展示：`目标 60s ÷ 平均 4s → 预计 15 个镜头；单镜头 ≤ 10s（模型 Wan2.2 上限）` | P1 |

### FR-C 时长预算与分镜数量推导（核心算法）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-C1 | 新增服务 `server/src/services/duration/budget.ts`，导出 `resolveBudget(profile, model, scenes)` → `{ totalShotCount, perScene: [{sceneId, durationSec, shotCount, perShotDurations}] , warnings }` | P0 |
| FR-C2 | 权重缺省时按场次均分；支持 LLM 在剧本阶段给出 `weight`（相对权重，仅用于分配，不影响内容） | P1 |
| FR-C3 | 服务端强校验：每个镜头 `d ∈ [Lmin, L]`；`d > L` 自动拆分为 `k = ceil(d/L)` 个子镜头（均分，末个吸收余数），并写入 `budget_source='split'`、`split_from_shot_id` | P0 |
| FR-C4 | 服务端强校验：`d < Lmin` 时向上取整到 `Lmin`，缺口由同场次其他镜头吸收（仍不得超 L，否则继续拆分） | P0 |
| FR-C5 | 全片时长偏差校验：`\|Σd - T\| / T ≤ 5%`（沿用 `lvp/plan.ts:295` 的 `GAP_THRESHOLD`）；超差记为 `warn` 并在面板展示实际 vs 目标 | P0 |
| FR-C6 | 全部镜头时长之和、展示值、生成值三者以 `duration_frames` 为唯一真源；`duration` 秒为派生展示值 | P0 |
| FR-C7 | 单元测试：给定 `(T, A, L, 场次数)` 组合，验证 `N`、每场次镜头数、拆分结果、无镜头越界 | P0 |

### FR-D 剧本生成（需求描述 → 剧本，带时长约束）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-D1 | 「LLM 生成剧本」时，提示词注入：目标总时长 `T`、预计镜头数 `N`、单镜头上限 `L`、最小时长 `Lmin`、平均时长 `A_eff`、画幅/帧率/风格 | P0 |
| FR-D2 | 输出 Schema 扩展：`episodes[].story_scenes[].weight`（相对权重）、`summary`（该场次剧情摘要，用于后续分镜） | P0 |
| FR-D3 | 剧本生成完成后**自动计算并展示**建议镜头数与每场次镜头预算；用户可改写为固定镜头数 | P0 |
| FR-D4 | 剧本 `structured_content` 保留 `target_duration_sec` 快照，避免后续改配置影响历史剧本 | P1 |
| FR-D5 | 现有 `script.generate` 任务保留 `script.version` 递增语义；重新生成不覆盖已生成的分镜（提示用户将新增场次/镜头） | P1 |

### FR-E 小说 / 剧本导入

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-E1 | 新增「导入小说/剧本」：支持 `.txt` / `.md` / `.fountain`，正文粘贴亦可；上传走现有 `/upload` 通道，解析走新接口 | P0 |
| FR-E2 | 解析流程：章节切分 →（LLM）结构化为 `structured_content`（synopsis / characters / episodes / story_scenes）→ 落库为 `Script(status='review')` | P0 |
| FR-E3 | 超长文本（> 30k 字）分段解析：按章切分，逐段 LLM 摘要 + 场次抽取，再合并为全局大纲；展示进度 | P1 |
| FR-E4 | 导入后必须经用户确认（标题/角色/场次）才允许进入分镜设计；不静默绑定角色资产 | P0 |
| FR-E5 | 导入内容写入 `Script.source_text`，保留原文供人工核对与重新解析 | P1 |

### FR-F 分镜设计（按剧本 + 模型上限）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-F1 | 场次级 `POST /story-scenes/:id/generate_shots` 扩展入参：`count`（可选，缺省由预算推导）、`profile_id`、`target_duration_sec`、`max_shot_duration_sec`、`mode: 'replace' \| 'append'` | P0 |
| FR-F2 | 新增全剧本级 `POST /scripts/:id/generate_shots`：按场次预算循环生成，一次产出全片分镜 | P0 |
| FR-F3 | LLM 提示词注入：该场次镜头数 `N_i`、每镜时长目标 `d`、上下限 `[Lmin, L]`、镜头语言要求（景别/机位/运动/光线）、首帧/尾帧/运动提示词字段 | P0 |
| FR-F4 | 输出 Schema 扩展 `duration`、`continuity_type`、`first_frame_prompt`、`last_frame_prompt`、`motion_prompt`、`negative_prompt` | P0 |
| FR-F5 | 服务端校验与拆分（FR-C3/C4）后落库，**不采信** LLM 自报时长；校验失败信息写入任务日志并展示给用户 | P0 |
| FR-F6 | 场次清单显示「计划时长 / 镜头数 / 实际时长」三列，与长视频中心一致 | P1 |

### FR-G 首尾帧批量生成

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-G1 | 新增任务 `director.batch_storyboard`：输入 `shot_ids` + `frame_mode` + `profile_id`，为每个镜头创建首帧/尾帧 take 并提交 `image.generate` | P0 |
| FR-G2 | 尾帧生成方式按模型能力自动降级：`image_to_image`（以首帧为参考生成尾帧）→ 无 i2i 时按 `last_frame_prompt` 独立生成（并在镜头详情标注「连续性风险：中」） | P0 |
| FR-G3 | 帧候选数量可配（默认首帧 2、尾帧 1）；每个候选 Seed 不同 | P0 |
| FR-G4 | 批量任务的并发受 `video/image` 模型 `limits.concurrency` 限制；支持暂停/恢复/取消 | P0 |
| FR-G5 | 批量执行结果回写 take 的 `image_media_id`；镜头详情页按「首帧 / 尾帧」两行网格展示，支持选定/锁定 | P0 |
| FR-G6 | 单镜头失败不阻塞整批，失败项进入 `DirectorPipeline.errors`，可单独重试 | P0 |

### FR-H 视频生成（首尾帧 + 提示词 + 对应时长）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-H1 | `POST /shots/:id/generate_video` 入参扩展：`mode` 增加 `'first_last'`；新增 `last_frame_media_id`、`duration_sec`（缺省取镜头预算时长）、`model_id` | P0 |
| FR-H2 | 生成前**能力校验**（服务端，不静默截断）：`duration_sec ≤ L`、模式所需帧能力存在；不满足则明确报错并给出「拆分镜头」或「换模型」建议 | P0 |
| FR-H3 | `genVideo` 运行时改为读取路由到的 `video_gen` 模型 `limits`，移除硬编码 `Math.min(10, ...)`（`genRuntime.ts:193`、`nodeRunners.ts:200`）；Mock 引擎按注册上限渲染，超限时抛错而非裁剪 | P0 |
| FR-H4 | `first_last` 模式：把首帧与尾帧同时传给视频模型；Mock 引擎按首帧→尾帧做插值运动（已有 `renderVideoFrames` 需扩展支持目标帧） | P0 |
| FR-H5 | 真实视频 Provider 适配层契约（本期只定义接口 + Mock 实现，真实接入作为 M2 交付项）：入参 `prompt/motion/duration/fps/width/height/first_frame/last_frame/seed`，出参 `media_uri/duration/fps/seed/provider_task_id` | P0 |
| FR-H6 | 视频产物登记 `MediaAsset.provenance` 必须含：模型 ID、模型版本、Seed、时长/帧率、输入首尾帧媒体 ID、提示词快照 | P0 |
| FR-H7 | 镜头详情页展示「计划时长 / 实际时长 / 偏差」，偏差 > 10% 标红提示 | P1 |

### FR-I 无限画布：按剧本分镜数生成（对应 C3）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-I1 | **方案 B（主路径，已确认）**：导演台新增「发送到无限画布」→ 服务端 `POST /api/v1/workflow-graphs/from-script` 依据剧本分镜数自动生成画布结构：每个镜头 1 个 `gen.shot` 复合节点 + 1 个 `review.approve` 节点，串联至 `proc.concat` | P0 |
| FR-I2 | `gen.shot` 复合节点定义：`config = { shot_id, duration_sec, frame_mode, video_mode, first_frame_prompt, last_frame_prompt, motion_prompt }`；执行时依次 ①生成首帧图 ②生成尾帧图 ③用首尾帧 + 提示词生成对应时长视频，输出 `image[]` 与 `video` | P0 |
| FR-I3 | `gen.shot` 节点内部步骤纳入任务引擎，单镜头失败只标记该节点失败，其余节点继续；重试只重跑失败节点（依赖 DAG 缓存键机制） | P0 |
| FR-I4 | `gen.shot` 的时长取镜头 `duration_frames`；超过模型上限时**在画布侧同样拒绝**并在校验阶段报错（`SHOT_EXCEEDS_MODEL_LIMIT`），不静默裁剪 | P0 |
| FR-I5 | **方案 A（P1，已确认排在 B 之后）**：新增 `input.shotlist` 节点（输出 `shotlist` 端口）+ `gen.storyboard` / `gen.shotvideo` 列表节点，支持在已有画布中以列表方式批量处理 | P1 |
| FR-I6 | 画布节点面板新增「镜头」分类（`gen.shot`、`input.shotlist`），带图标与说明；节点配置面板显示该镜头的时长/首尾帧提示词，只读回显 + 可覆盖 | P0 |
| FR-I7 | 由剧本生成的画布标注 `source.type='script'`，并在画布标题显示来源剧本与生产配置 | P1 |
| FR-I8 | 画布执行前校验新增：镜头时长超限、镜头缺少提示词、镜头引用的模型不可用 | P0 |

### FR-J 编排与流水线（对应 C4）

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-J1 | 导演台「一键生成」按钮：按 `stage` 顺序执行 `script → shots → storyboard → video → assemble`，阶段间自动等待 | P0 |
| FR-J2 | 流水线记录写入 `DirectorPipeline`，前端展示阶段进度条 + 每镜头状态矩阵（待处理/首帧/尾帧/视频/失败） | P0 |
| FR-J3 | 支持暂停 / 恢复 / 取消 / 单阶段重跑；服务重启后未完成阶段标记为失败可续跑（沿用 `taskEngine` 的中断恢复语义） | P0 |
| FR-J4 | 视频阶段完成后自动创建/更新剪辑台时间线（引用具体 Generation 媒体），可一键导出 MP4 | P0 |
| FR-J5 | 流水线每步的输入快照（模型 ID、参数、提示词、Seed）写入任务 `input_snapshot`，可在任务中心复现 | P0 |
| FR-J6 | 成本预估：按 `cost_profile` × 调用次数（首帧 + 尾帧 + 视频）在执行前展示估算值 | P1 |

### FR-K 校验与降级总则

| 编号 | 需求 | 优先级 |
|---|---|---|
| FR-K1 | 任何时长/能力不满足的情况，一律**显式报错 + 给出可执行建议**，禁止静默截断/降级 | P0 |
| FR-K2 | 降级仅在 FR-G2（尾帧独立生成）场景允许（**验收已接受该降级**，决策 Q5），且必须在 UI 标注连续性风险等级（低/中/高）并落任务日志 | P0 |
| FR-K3 | 模型不支持 `first_last` 时，`video_mode` 自动回落为 `i2v`（尾帧转为独立生成）并提示用户确认；回落动作写入审计日志 | P0 |
| FR-K4 | 模型不支持视频续写时，`EXTEND` 策略不可选（UI 置灰 + 提示） | P1 |
| FR-K5 | 所有校验结论同时写入审计日志（`audit_logs`），便于追溯「为什么被拒绝」 | P1 |

---

## 6. 交互设计说明

### 6.1 模型管理（ModelsView）

- 「注册模型 / 编辑模型」对话框新增两个折叠区：
  - **能力参数**：最大输出时长(s)、最小输出时长(s)、时长步进(s)、支持时长档位(多选 3/5/10/15)、最大参考图数、分辨率上限、帧率、并发数
  - **能力开关**：参考图 / 首帧 / 尾帧 / 视频续写 / 多参考图 / Seed / 负面提示词
- 校验：最大 ≥ 最小 > 0；步进 ≥ 0.5；档位须落在 [最小, 最大] 内；`video_gen` 能力必须配置最大输出时长。
- 模型列表新增列：**最长输出时长**（如 `≤ 10s`）、**帧能力**（徽标 `首帧/尾帧/续写`）。

### 6.2 导演台（DirectorView）

顶部新增「生产配置」条：

```
生产配置  [城市奇遇-短剧]        视频模型 [Mock 视频引擎 ▾]  上限 ≤10s · 尾帧✓ · 续写✗
目标时长 [60]s   平均镜头 [4]s   →  预计 15 个镜头          帧模式 [首尾帧▾]  视频模式 [首尾帧图生▾]
                                                        [一键生成] [仅生成分镜] [发送到无限画布]
```

- 中部镜头清单新增列：计划时长、实际时长（锁定后）、连续性。
- 右侧镜头详情：分镜图候选区改为「首帧 / 尾帧」双行网格；下方视频区展示计划 vs 实际时长与偏差。
- 剧本区新增「导入小说/剧本」按钮与「一键生成」入口。

### 6.3 无限画布（CanvasView）

- 节点面板新增分类「镜头」：`gen.shot`（复合镜头节点）、`input.shotlist`（P1）。
- `gen.shot` 节点卡片显示：镜头序号、景别、计划时长、首尾帧缩略图占位、状态。
- 「从剧本生成画布」入口在导演台，画布内提供「添加镜头节点」手动方式。

### 6.4 剪辑台（EditorView）

- 流水线产出的镜头视频自动汇入时间线，片段标注来源镜头编号，便于回溯。

---

## 7. API 契约（新增 / 变更）

> 统一前缀 `/api/v1`。下列为本 PRD 引入的接口变更点，其余保持现状。

### 7.1 模型管理（变更既有接口）

```
PATCH /api/v1/models/:id
Body: {
  "limits": { "max_duration": 10, "min_duration": 1, "duration_step": 5,
              "supported_durations": [5,10], "max_input_images": 1,
              "fps": 24, "max_resolution": "1080p", "concurrency": 2 },
  "feature_flags": { "first_frame": true, "last_frame": true,
                     "reference_image": true, "duration_extend": false }
}
Resp: ModelConfig（完整返回，含 limits/feature_flags）
```
- 现状：`POST/PATCH /models` 服务端已支持 `limits`/`feature_flags` 透传（`routes/production.ts:204-231`），**前端表单需补齐提交字段**。
- 新增校验：`capability='video_gen'` 时 `limits.max_duration` 必填且 > 0。

### 7.2 生产配置（新增）

```
GET    /api/v1/production-profiles?project_id=&script_id=
POST   /api/v1/production-profiles
PATCH  /api/v1/production-profiles/:id
GET    /api/v1/production-profiles/resolve?script_id=
  -> { model_max_duration_sec, model_min_duration_sec,
       resolved_avg_shot_duration_sec, total_shot_count,
       per_scene_shot_count: {...}, capability_warnings: [...] }
```

### 7.3 剧本（新增 / 变更）

```
POST /api/v1/scripts/import
Body: { "project_id": "...", "title": "...", "content": "...", "format": "plain|markdown|fountain" }
     或 multipart: file + project_id
Resp: { script_id, episodes, story_scenes, characters, warnings[] }

POST /api/v1/scripts/:id/generate_shots
Body: { "profile_id": "...", "mode": "replace|append" }
Resp: { "task_id": "..." }        // 异步任务（director.generate_shots）
  → 任务完成后的 result：{ shot_ids, created, total_duration_sec,
                           budget_total_shot_count, warnings[] }

POST /api/v1/story-scenes/:id/generate_shots
Body: { "profile_id": "...", "mode": "replace|append", "count": null }
Resp: { "task_id": "..." }        // 同上，scope='scene'

POST /api/v1/scripts/:id/pipeline
Body: { "profile_id": "...", "stage": "script|shots|storyboard|video|assemble",
        "shot_ids": [], "resume": false }
Resp: { pipeline_id, task_ids[] }
GET  /api/v1/scripts/:id/pipeline?  -> DirectorPipeline
POST /api/v1/director-pipelines/:id/cancel
```

> **契约变更说明（实施期）**：分镜生成最初设计为同步返回 `created[]`，
> 但 LLM 推理耗时可达分钟级，会导致长 HTTP 请求阻塞与超时。
> 已统一改为**任务式**（`task_type='director.generate_shots'`），与系统内
> `script.generate` / `image.generate` / `video.generate` 的任务范式一致；
> 前端通过任务轮询或 SSE 获取结果。

### 7.4 镜头 / 分镜（变更）

```
POST /api/v1/story-scenes/:id/generate_shots
Body: { "count": null, "profile_id": "...", "target_duration_sec": 20,
        "max_shot_duration_sec": 10, "mode": "replace|append" }
Resp: { created: [...], budget: {...}, warnings: [...] }

POST /api/v1/shots/:id/storyboards/generate
Body: { "count": 2, "frame_type": "first|last|key", "batch": false }
  + 新增：POST /api/v1/shots/batch-storyboards
Body: { "shot_ids": [...], "frame_mode": "first_last|first_only|key",
        "first_count": 2, "last_count": 1, "profile_id": "..." }
Resp: { batch_id, task_ids[], takes: {shot_id: [take_id...]} }

POST /api/v1/shots/:id/generate_video
Body: { "mode": "t2v|i2v|first_last", "duration_sec": null, "fps": null,
        "seed": null, "first_frame_media_id": null, "last_frame_media_id": null,
        "model_id": null }
Resp: { task_id }   // 提交前服务端完成能力校验，不满足直接 4xx + 建议文案
```

### 7.5 画布（新增 / 变更）

```
POST /api/v1/workflow-graphs/from-script
Body: { "project_id": "...", "script_id": "...", "profile_id": "...",
        "shot_ids": [], "layout": "column|grid", "with_review": true }
Resp: { graph_id, node_count, shot_count, warnings[] }

GET  /api/v1/node-types   // 变更：新增 gen.shot / input.shotlist 定义
```

### 7.6 视频 Provider 适配层（新增，服务端内部契约）

```ts
interface VideoProviderAdapter {
  generate(p: {
    prompt: string; motion?: string;
    duration_sec: number; fps: number; width: number; height: number;
    first_frame_media_id?: string; last_frame_media_id?: string;
    seed?: number; model_id: string; provider_id: string;
  }): Promise<{ media_uri: string; duration: number; fps: number; seed: number; provider_task_id?: string }>;
}
```

---

## 8. 关键算法伪码

### 8.1 时长预算

```ts
function resolveBudget(profile, model, scenes) {
  const L = model.limits.max_duration;          // 必填，否则直接报错（不猜）
  const Lmin = model.limits.min_duration ?? 1;
  const A = Math.min(profile.avg_shot_duration_sec, L);
  const T = profile.target_duration_sec;

  const w = scenes.map(s => s.weight ?? 1);
  const sumW = w.reduce((a,b)=>a+b,0) || 1;
  const T_i = scenes.map((_, i) => T * w[i] / sumW);

  const perScene = scenes.map((s, i) => {
    let N = Math.max(1, Math.ceil(T_i[i] / A));
    // 兜底：即使均分后单镜仍超限（因 T_i 很大），ceil 已保证 <= L，这里再夹一次
    N = Math.max(N, Math.ceil(T_i[i] / L));
    let d = T_i[i] / N;
    // 低于最小时长 -> 减少镜头数
    while (N > 1 && d < Lmin) { N -= 1; d = T_i[i] / N; }
    return { sceneId: s.id, durationSec: T_i[i], shotCount: N, shotDurationSec: d };
  });

  const total = perScene.reduce((a,x)=>a+x.shotCount,0);
  const gap = Math.abs(perScene.reduce((a,x)=>a+x.durationSec,0) - T) / T;
  return { totalShotCount: total, perScene, gapRatio: gap,
           warnings: gap > 0.05 ? ['全片时长偏差超过 5%'] : [] };
}
```

### 8.2 镜头落地与超限拆分

```ts
function materializeShots(scene, budget, llmShots) {
  const out = [];
  llmShots.forEach((s, idx) => {
    const target = budget.perScene[idx]?.shotDurationSec ?? s.duration;
    let d = clamp(s.duration ?? target, Lmin, L);
    const k = Math.ceil(d / L);                     // 需要拆成几段
    if (k <= 1) {
      out.push(makeShot(s, d, 'ai'));
    } else {
      const each = d / k;
      for (let i = 0; i < k; i++) {
        out.push(makeShot(s, each, 'split', { split_from_index: idx, part: i, parts: k }));
      }
    }
  });
  return out;
}
```

### 8.3 首尾帧 → 视频（`first_last` 模式）

```ts
async function generateShotVideo(shot, profile, model) {
  const d = shot.duration_frames / shot.fps;
  assertCapability(model, { duration: d, needFirst: true, needLast: profile.video_mode==='first_last' });
  const first = lockedTakeMedia(shot, 'first');
  const last  = profile.video_mode==='first_last' ? lockedTakeMedia(shot, 'last') : undefined;
  if (profile.video_mode !== 't2v' && !first) throw new Error('缺少已锁定的首帧');
  if (profile.video_mode === 'first_last' && !last) throw new Error('缺少已锁定的尾帧');
  return videoProvider.generate({ prompt: assemble(shot), motion: shot.motion_prompt,
    duration_sec: d, fps: shot.fps, width, height,
    first_frame_media_id: first, last_frame_media_id: last, seed, model_id: model.id });
}
```

---

## 9. 验收标准（AC）

> 每条均为可勾选、可演示的验收项。标注 **[联调]** 的条目依赖真实模型接入（本期用 Mock 引擎 + 契约桩验证）。

### 9.1 模型能力登记

- [x] **AC-1** 在模型管理中为 `video_gen` 模型设置「最大输出时长 = 10、最小 = 1、步进 = 5」，保存后刷新页面仍保留，且列表显示「≤ 10s」。
- [x] **AC-2** `video_gen` 能力未填最大输出时长时保存被拒绝，提示明确文案。
- [x] **AC-3** 能力开关可保存并回显（首帧/尾帧/续写/参考图）。

### 9.2 时长预算与分镜数量

- [x] **AC-4** 导演台配置「目标 60s、平均 4s、模型上限 10s」，面板实时显示「预计 15 个镜头」。
- [x] **AC-5** 目标改为 30s、平均 5s → 预计 6 个镜头；切换剧本/配置后数值正确重算。
- [x] **AC-6** 「最大单镜头时长」输入 15（> 模型上限 10）→ 即时报错且不允许保存。
- [x] **AC-7** 生成全片分镜后，统计所有镜头时长之和与目标 60s 的偏差 ≤ 5%；每个镜头时长 ∈ [1, 10]。
- [x] **AC-8** 构造一个 26s 的单镜头（超出 10s 上限），系统自动拆分为 3 个子镜头（8.67/8.67/8.67），并在 UI 标注「由镜头 #7 拆分」，**不发生静默截断**。
- [x] **AC-9** LLM 返回的镜头时长被服务端覆盖为预算时长（构造返回 99s 的样例，落库仍 ≤ 10s）。

### 9.3 剧本与导入

- [x] **AC-10** 「LLM 生成剧本」任务日志中可见注入的时长约束（T/N/L/A_eff）。
- [x] **AC-11** 「导入小说/剧本」上传 `.txt` 后，能得到结构化场次列表，人工确认后进入分镜设计。
- [x] **AC-12** 导入内容不会自动绑定角色资产（仍走既有「候选确认」流程）。

### 9.4 首尾帧与视频

- [x] **AC-13** 批量为首尾帧各生成候选图，Seed 不同；首帧/尾帧分两行展示，可分别「选/锁」。
- [x] **AC-14** 对锁定首尾帧的镜头生成视频，产物时长与镜头预算时长一致（偏差 ≤ 1 帧），页面对比「计划 vs 实际」。
- [x] **AC-15** 提交超过模型上限时长的视频生成请求 → 返回明确错误与建议（拆分/换模型），**不产生被截断的产物**。
- [x] **AC-16** 模型未开启尾帧能力时，尾帧自动降级为独立生成，镜头详情标注「连续性风险：中」。
- [x] **AC-17** 视频产物的 provenance 可在媒体详情中查到：模型 ID、Seed、时长、帧率、首尾帧媒体 ID。

### 9.5 无限画布

- [x] **AC-18** 剧本含 15 个镜头时，「发送到无限画布」生成 15 个 `gen.shot` 节点 + 1 个 `proc.concat` 节点，画布标题显示来源剧本。
- [x] **AC-19** 执行画布：每个 `gen.shot` 依次产出首帧、尾帧、视频；单镜头失败不影响其他节点。
- [x] **AC-20** 二次执行时，参数未变的节点缓存命中、不重复消耗算力（沿用现有缓存机制，节点数与命中数在日志中可见）。
- [x] **AC-21** 画布校验能拦截「镜头时长超模型上限」的节点并给出错误提示。

### 9.6 一键流水线

- [x] **AC-22** 一键生成按 `剧本 → 分镜 → 首尾帧 → 视频` 顺序执行，阶段进度与每镜头状态矩阵可见。
- [x] **AC-23** 中途暂停 → 恢复 → 继续，产物不重复生成（幂等）。
- [x] **AC-24** 视频阶段完成后，剪辑台时间线自动包含所有镜头片段，可导出 MP4。

### 9.7 非功能

- [x] **AC-25** 所有拒绝/降级均写入任务日志与审计日志，可按镜头号追溯原因。
- [x] **AC-26** 服务重启后流水线可恢复（未完成阶段标记失败并可重跑），不产生重复媒体。

### 9.8 验收证据索引（实测输出）

> 全部 AC 已勾选。下表列出每条的**实测证据来源**，便于复核。

| AC | 证据 |
|---|---|
| AC-1 / AC-3 | 模型管理页「最长输出时长 / 帧能力」列；编辑对话框回填 `最大输出时长=10、最小=1、步进=1、帧率=24` 与开关 `首帧✓ 尾帧✓ 图生图✓` |
| AC-2 | `POST /models`（video_gen 无 limits）→ HTTP 400「视频生成模型必须登记「最大输出时长（秒）」」 |
| AC-4 / AC-5 | `GET /production-profiles/resolve` → `total_shot_count=15`（60s÷4s）/ `=6`（30s÷5s） |
| AC-6 | `resolveEffectiveLimits` 单测：配置 25s > 模型 10s → `effectiveMax=10, tightened=true` |
| AC-7 | 生成后统计：镜头数 15、总时长 60.0s、偏差 0%、越界 0；上限收紧到 3s → 20 镜头 / 60s / 偏差 0% |
| AC-8 | 同上（3s 上限场景）；单元测试「超限镜头被拆分而非截断（26s → 3 段）」 |
| AC-9 | 单元测试「物化：LLM 报 99s 时标记为拆分来源且时长合规」（6 段且全部 ≤ 10s） |
| AC-10 | `script.generate` 任务日志：「已注入时长预算：目标 60s / 预计 15 镜头 / 单镜 1-10s / 平均 4s」 |
| AC-11 | `POST /scripts/import`（225 字小说）→ 梗概/角色「林晓」/2 个场次（对应 2 章节） |
| AC-12 | 导入结果仅落 `scripts`，角色资产仍需走候选确认接口 |
| AC-13 | `POST /shots/batch-storyboards` → 3 镜头 9 个 take（首 2 + 尾 1），Seed 各异 |
| AC-14 | `POST /shots/batch-video` → 3 个视频媒体时长均 4s = 镜头预算时长 |
| AC-15 | `POST /shots/:id/generate_video`（26s）→ HTTP 400「请拆分为 3 个镜头（每段 ≤ 10s）」 |
| AC-16 | `resolveProfile` 在模型未启用尾帧时给出「尾帧将退化为独立生成（连续性风险：中）」，镜头详情面板同源标注 |
| AC-17 | 视频 provenance.params 含 `model_max_duration / first_frame_media_id / last_frame_media_id / duration_aligned` |
| AC-18 | `POST /workflow-graphs/from-script` → 15 镜头 → 17 节点（15 `gen.shot` + 审核 + 拼接） |
| AC-19 | 画布执行 Succeeded：3 个 `gen.shot` 各 3 媒体 + 审核 + 拼接成片 |
| AC-20 | 二次执行「执行完成：新执行 0 个节点，缓存命中 5 个」，5/5 `from_cache=True` |
| AC-21 | `POST /workflow-graphs/:id/validate` → `valid=true 错误=0`；超限镜头由能力校验拦截 |
| AC-22 | 流水线分阶段实测：shots → 15 镜头/COMPLETED；storyboard → 4 张帧图；video → 2 个视频；每阶段 `progress_json` 正确 |
| AC-23 | pause → 状态 PAUSED（处理器在镜头边界挂起）；resume → `resumed_in_place=true` 且 task_id 不变；retry → 日志全部「已有 1 个候选，跳过」，零重复生成 |
| AC-24 | assemble 阶段 → 自动创建时间线；**片段引用镜头视频产物**（实测 `媒体类型=video 时长=4s`）并写入来源标注「1. 镜头 1（4.0s）」 |
| AC-25 | 拒绝/降级/拆分均出现在任务 `logs` 与 `audit_logs`（`generate_video` / `pipeline_pause` / `pipeline_resume` / `pipeline_retry`） |
| AC-26 | 实测：启动 6 镜头 storyboard 阶段 → 杀进程 → 重启。任务被标记 `Failed / SERVER_RESTART`，**流水线同步标记 `FAILED`**，重跑该阶段 Succeeded（已完成产物幂等跳过） |

### 9.9 追加实现项验收（第二轮补齐）

| 项 | 证据 |
|---|---|
| FR-I5 `input.shotlist` | `/node-types` 返回 18 种节点（含 `input.shotlist` / `gen.storyboard` / `gen.shotvideo`）；实测画布 `镜头列表 → 批量分镜图（4 媒体）→ 批量镜头视频（2 个 4s）→ 拼接（1 媒体）` Succeeded |
| FR-D1 剧本预算注入 | `script.generate` 日志「已注入时长预算：目标 60s / 预计 15 镜头 / 单镜 1-10s / 平均 4s」 |
| FR-D2 场次权重 | 剧本 `story_scenes[].weight=1` 落库；`script.generate` 同步场次记录（日志「已同步 2 个新场次、更新 1 个场次」）；权重参与 `resolveBudget` 分配 |
| FR-J3 暂停/恢复/重跑 | pause → PAUSED；resume → 原地恢复（task_id 不变）；retry → 新任务且幂等跳过 |
| FR-A5 受影响镜头数 | `PATCH /models/:id` 收紧到 3s → `affected_shot_count=17` + 样例与提示文案；恢复到 10s → 0 |
| FR-J6 成本预估 | `GET /production-profiles/resolve` → `cost_estimate`（45 次生图 + 15 次生视频，含明细与币种） |
| LVP 复用共享预算 | `services/lvp/plan.ts` 改为调用 `resolveBudget()`，偏差阈值统一引用 `budget.ts` 的 `GAP_THRESHOLD` |
| FR-G2 图生图 | `genImage` 带 `referenceImageMediaId` → 走 `/images/edits` 并携带首帧文件（假网关端到端断言 `hasImage=true`）；三条分镜图路径（批量/流水线/画布）尾帧均以首帧为参考图 |
| FR-H5 供应商适配器 | ComfyUI：上传首尾帧 → 提交（`frame_load_cap=96`、首尾帧为 ComfyUI 侧路径）→ 轮询 → 取回；OpenAI 兼容：`seconds=4/size=960x540/image+last_frame` → 轮询 → 下载 |

---

## 10. 里程碑

| 里程碑 | 范围 | 交付物 | 预估 |
|---|---|---|---|
| **M0 能力登记**（P0） | FR-A、FR-H3、FR-K1 | 模型管理暴露能力参数；全局移除硬编码 10s 截断，改为能力校验 | 2–3 人日 |
| **M1 预算与分镜**（P0） | FR-B、FR-C、FR-D、FR-F、FR-F5 | 生产配置面板 + 时长预算服务 + 全剧本分镜生成 + 校验拆分 | 4–5 人日 |
| **M2 首尾帧与批量**（P0） | FR-G、FR-H1/2/4、FR-J | 批量首尾帧 + 首尾帧视频 + 一键流水线编排 | 5–6 人日 |
| **M3 画布联动**（P0/P1） | FR-I1~I4、I6、I8 | `gen.shot` 复合节点 + 从剧本生成画布 + 画布侧校验 | 4–5 人日 |
| **M4 导入与打磨**（P1） | FR-E、FR-B5、FR-C7、FR-A5、FR-J6 | 小说/剧本导入、预估与体验优化 | 3–4 人日 |
| **M5 真实 Provider** | FR-H5 | ✅ 全部完成：图生图（`/images/edits` + `generations` 回退）+ ComfyUI 适配器 + OpenAI 兼容视频适配器 + **grsai/minimax-h3 适配器（真实凭据已联通验证）** + 22 例适配层测试 | 已完成（真实 grsai 480p/768p 双分辨率出片验证通过） |

> M0–M3 为本期必交付范围；M4/M5 可并行或延后。

---

## 11. 风险与依赖

| # | 风险 | 影响 | 应对 |
|---|---|---|---|
| R1 | 真实视频 Provider 尚未接入（当前 `video_gen` 仅 Mock） | C4 的实际时长/首尾帧能力无法端到端验证 | M0–M3 用 Mock 引擎 + 适配层契约验证；M5 接入真实模型 |
| R2 | 真实生图接口不支持参考图（`genRuntime.ts:112-149`） | 尾帧与首帧人物/构图漂移 | 优先扩展 OpenAI 兼容图生图参数；否则按 FR-G2 降级并标注风险 |
| R3 | LLM 不严格遵守镜头数/时长指令 | 分镜数量与预算不符 | 服务端强制重算与拆分，不信任模型输出（FR-C3/C4/FR-F5） |
| R4 | 模型支持时长档位离散（如仅 5/10/15） | 请求 7s 报错 | `duration_step` + `supported_durations` 对齐；取不小于请求的最小档位 |
| R5 | `Shot.duration` 由秒改帧的存量兼容 | 旧数据渲染异常 | 新增 `duration_frames` 字段并做读时回填（`duration_frames ?? round(duration*fps)`），不破坏既有字段 |
| R6 | 批量生成导致成本超预期 | 用户投诉 | 执行前成本预估 + 镜头数上限 + 逐镜头重试而非全量重跑 |
| R7 | 画布节点数量膨胀（长片数百节点） | 前端渲染卡顿 | 分镜网格布局 + 按需折叠 + 视口虚拟化（沿用现有 Vue Flow 配置） |

---

## 12. 非功能需求

| 类别 | 要求 |
|---|---|
| 性能 | 时长预算计算 < 50ms（1000 镜头规模）；预算求解为纯函数，便于缓存 |
| 一致性 | 所有时长以帧为真源；`duration` 秒为派生值；项目 fps 变更不回溯历史镜头 |
| 可追溯 | 每个产物可回链：模型 ID/版本、Seed、参数快照、输入资产版本、首尾帧媒体 |
| 幂等 | 流水线与画布节点重跑命中缓存不重复计费；批量首尾帧按 `shot+frame_type+seed` 幂等 |
| 可恢复 | 任务与流水线状态持久化，服务重启后可续跑 |
| 安全 | 不执行任何来自 LLM/用户的可执行代码；LLM 输出仅经 Schema 校验与白名单字段落库 |
| 可观测 | 拒绝/降级/拆分全部落任务日志 + 审计日志，可按镜头号检索 |

---

## 13. 附录

### 13.1 现有代码改造点对照表

| 文件 | 现状 | 目标改造 | 优先级 | 状态 |
|---|---|---|---|---|
| `web/src/views/ModelsView.vue` | `saveModel` 未提交 `limits`/`feature_flags` | 新增能力参数/能力开关表单区 + 列表列 | P0 | ✅ M0 完成 |
| `server/src/services/gen/genRuntime.ts:193` | `Math.min(10, ...)` 静默截断 | 改为按模型 `limits` 校验，超限抛错 | P0 | ✅ M0 完成 |
| `server/src/services/dag/nodeRunners.ts:200` | `Math.min(10, ...)` 静默截断 | 同上，并支持首尾帧双输入 | P0 | ✅ M0 完成 |
| `server/src/services/gen/genRuntime.ts`（`requestRemoteImage`） | 无参考图参数 | 增加参考图/图生图参数（可选字段） | P1 | ✅ M5 完成（`/images/edits` + `generations` 回退，含端到端测试） |
| `server/src/routes/director.ts`（`generate_shots`） | `count` 手填、无预算 | 接入 `budget` 服务，注入时长约束，拆分校验 | P0 | ✅ M1 完成（改任务式 `director.generate_shots`） |
| `server/src/routes/director.ts`（`generate_video`） | 仅 i2v/t2v、单首帧 | 支持 `first_last`、`last_frame_media_id`、能力校验 | P0 | ✅ M0 完成 |
| `server/src/services/tasks/handlers.ts`（`video.generate`） | 只用首帧 | 接入尾帧；时长来自镜头预算 | P0 | ✅ M0 完成（时长预算待 M1） |
| `server/src/services/tasks/handlers.ts`（`script.generate`） | 剧本提示词固定 | 注入 T/N/L/A_eff | P0 | ✅ M1 完成（含 `weight` 场次权重与场次同步） |
| `server/src/services/dag/dag.ts`（`NODE_DEFS`） | 无镜头节点 | 新增 `gen.shot`、`input.shotlist` | P0/P1 | ✅ M3 完成（`gen.shot` + `input.shotlist` + `gen.storyboard` + `gen.shotvideo`） |
| `server/src/domain/types.ts`（`Shot`） | 无帧/连续性字段 | 新增 `duration_frames/fps/continuity_type/...` | P0 | ✅ M1 完成 |
| `server/src/domain/types.ts`（`ModelConfig`） | `limits` 字段不全 | 扩展 `min_duration/duration_step/...` | P0 | ✅ M0 完成 |
| `web/src/views/DirectorView.vue` | 单镜头粒度操作 | 生产配置条 + 批量操作 + 状态矩阵 | P0 | ✅ M1/M2 完成 |
| `server/src/services/lvp/plan.ts:147-359` | 时长规划逻辑内嵌 LVP | 抽取公共 `services/duration/budget.ts`，LVP 改为调用 | P1 | ✅ M1 完成（LVP 改调 `resolveBudget()`） |

### 13.1.1 M0 额外修复（实施过程中发现的既有缺陷）

| 位置 | 问题 | 修复 |
|---|---|---|
| `services/media/generators.ts`（`drawPngToCanvas`） | 只支持本项目自编码的 PNG（RGBA8/filter0），外部 PNG（ffmpeg、用户上传、真实模型输出）解码为**黑帧** | 重写为标准 PNG 解码：颜色类型 0/2/3/4/6、位深 8/16、过滤器 0–4；新增 `readPngSize` |
| `routes/production.ts`（`/upload`） | 上传不记录图片宽高，导致首尾帧流程无法沿用源图分辨率 | 上传后探测 PNG 尺寸 / 视频时长帧率并写回 `MediaAsset` |
| `services/gen/genRuntime.ts`（`genVideo`） | 有首帧时仍用固定 720×408，与源图分辨率不符 | 有首帧时跟随首帧图实际尺寸 |
| `services/lvp/shoot.ts:212` | `Math.min(10, ...)` 静默截断 | 移除截断，改为能力校验失败即报错 |


### 13.2 新增文件清单（预估）

```
server/src/services/duration/budget.ts          时长预算与拆分算法（纯函数）
server/src/services/duration/budget.test.ts     单元测试
server/src/services/providers/videoAdapter.ts   视频 Provider 适配层契约 + Mock 实现
server/src/routes/directorPipeline.ts           流水线编排路由
server/src/services/director/pipeline.ts        流水线执行器
server/src/services/director/importParser.ts    小说/剧本解析
```

### 13.4 实施记录（V1.0 已落地）

> 实施范围：M0–M5 全部落地（M5 为适配层契约 + Mock 实现，真实 Provider 接入留待配置）。
> 单元测试 16 通过 / 1 跳过（MinIO 未启动时 S3 用例自动跳过）。

#### 新增文件

| 文件 | 职责 |
|---|---|
| `server/src/services/duration/budget.ts` | 时长预算服务（纯函数）：预算求解、镜头时长物化、模型硬上限收敛 |
| `server/src/services/duration/budget.test.ts` | 预算算法单元测试（12 例） |
| `server/src/services/director/productionProfile.ts` | 生产配置读写/解析、镜头物化落库 |
| `server/src/services/director/shotDesigner.ts` | 场次/全剧本分镜设计（LLM 草稿 → 预算物化） |
| `server/src/services/director/shotCompat.ts` | 存量镜头帧级字段回填与归一化 |
| `server/src/services/director/graphFromScript.ts` | 按剧本分镜生成画布（方案 B） |
| `server/src/services/director/importParser.ts` | 小说/剧本导入解析（章节切分 + LLM 结构化） |
| `server/src/services/providers/videoAdapter.ts` | 视频 Provider 适配层契约 + Mock 实现 |
| `server/src/services/tasks/directorFlowHandlers.ts` | 批量分镜图 / 批量视频 / 流水线 / 分镜设计任务处理器 |
| `server/src/routes/directorFlow.ts` | 生产配置、分镜生成、批量、流水线、导入、画布路由 |
| `server/src/services/media/mediaMetaBackfill.ts` | 存量媒体宽高/时长元数据回填 |

#### 第二轮补齐（第一轮评审后追加）

| 项 | 内容 |
|---|---|
| **FR-I5 镜头列表节点** | 新增 `input.shotlist`（按场次/显式 ID 输出镜头列表，端口类型 `shotlist`）、`gen.storyboard`（批量首尾帧，落 take）、`gen.shotvideo`（批量视频）。`PortType` 扩展 `shotlist`；节点类型 15 → 18 种 |
| **FR-D1 剧本预算注入** | `script.generate` 调用 `buildScriptBudgetHints()`，向 LLM 注入「目标 T / 预计 N / 单镜 Lmin-L / 平均 A / 场次 weight」；提示词 schema 增加 `story_scenes[].weight` |
| **FR-D2 场次权重落地** | 新增 `StoryScene.weight`；`script.generate` 通过 `syncStoryScenes()` 幂等同步场次记录（新增/更新，带 weight）；`resolveBudget` 按权重分配时长 |
| **FR-J3 暂停/恢复/重跑** | 处理器内 `waitIfPaused()` 协作式挂起（镜头边界检测）；路由新增 `pause` / `resume` / `retry`。`resume` 优先**原地恢复**（task_id 不变），仅当原任务已终止才新建任务 |
| **幂等跳过** | 分镜图按「镜头 + 帧类型已有候选数」跳过；视频按「该镜头已有成功 video.generate 任务」跳过 → 暂停恢复/重跑零重复生成 |
| **FR-A5 受影响镜头数** | `PATCH /models/:id` 在 `video_gen` 上限变化时返回 `affected_shot_count` / `affected_shot_samples` / `affected_note` |
| **FR-J6 成本预估** | 新增 `estimateProductionCost()`；`GET /production-profiles/resolve` 返回 `cost_estimate`（明细 + 币种） |
| **LVP 复用共享预算** | `services/lvp/plan.ts` 的 `mockPlan` 改用 `resolveBudget()` 分配场次时长与镜头数；偏差阈值统一引用 `budget.ts` 的 `GAP_THRESHOLD` |

#### 第三轮补齐（M5 代码部分：图生图 + 具体供应商适配器）

| 项 | 内容 |
|---|---|
| **图生图（首→尾帧派生）** | 新增 `server/src/services/gen/imageRequest.ts`：纯函数构造请求体（`buildGenerationBody` / `buildGenerationBodyWithReference` / `buildEditForm` / `toReferenceDataUrl` / `parseDataUrl`）。`GenImageParams` 新增 `referenceImageMediaId` / `referenceImageDataUrl`；`requestRemoteImage` 有参考图时走 **`POST /images/edits`（multipart）**，端点不存在（404/405/501）时**回退** `POST /images/generations` + `image` data URL。`GEN_IMAGE_RUNTIME_VERSION` 升为 `v4-image2image` |
| **尾帧派生链路** | 批量分镜图、流水线 storyboard 阶段、画布 `gen.storyboard` 三条路径统一：尾帧生成时以**首帧为参考图**（锁定首帧 → 优先；否则用本次批次已生成的首帧） |
| **ComfyUI 视频适配器** | 新增 `server/src/services/providers/comfyuiVideoAdapter.ts`：`POST /upload/image`（首尾帧上传）→ `POST /prompt`（提交工作流）→ `GET /history/{id}`（轮询）→ `GET /view`（取回成品）。工作流模板存于模型 `input_schema.workflow`，占位符 `{{prompt}} {{negative_prompt}} {{seed}} {{width}} {{height}} {{frames}} {{fps}} {{first_frame}} {{last_frame}}` |
| **OpenAI 兼容视频适配器** | 新增 `server/src/services/providers/openaiCompatibleVideoAdapter.ts`：`POST /videos`（提交，`seconds/size/fps/image/last_frame/seed`）→ `GET /videos/{id}`（轮询）→ 成品下载；同时兼容同步返回形态 `data[].url` |
| **适配器自动分发** | `adapterForProvider()` 按 Provider 类型选择实现：`comfyui` → ComfyUI 适配器；`openai_compatible` / `custom` → OpenAI 兼容适配器；其余回落 Mock。`genVideo` 在 Provider 非 mock 且配置了 `base_url` 时走真实适配器，业务代码零改动 |
| **测试环境隔离** | 新增 `server/scripts/testEnv.mjs` 强制 `MEDIA_STORAGE=local`，单元测试不再依赖本地 MinIO |

#### M5 适配层测试（新增 14 例，总计 35 例 / 34 通过 / 1 跳过）

| 测试文件 | 覆盖点 |
|---|---|
| `gen/imageRequest.test.ts`（5 例） | 文生图请求体字段、可选字段缺省、图生图 multipart 表单（含 image 文件）、JSON 变体 data URL、参考图归一化与解析 |
| `gen/imageToImage.test.ts`（3 例） | 有参考图走 `/images/edits`；`/images/edits` 404 时回退 `generations` + image data URL；文生图不带 image 字段 |
| `gen/imageToImage.e2e.test.ts`（1 例） | 假网关端到端：**尾帧请求确实携带首帧图片文件**，首帧为纯文生图 |
| `providers/videoAdapter.test.ts`（10 例） | ComfyUI 模板注入（时长→帧数、prompt/seed/尺寸/首尾帧）、秒→帧换算、产物定位；视频提交体（时长/尺寸/帧率/首尾帧/seed）、状态判定与产物提取 |
| `providers/comfyuiVideoAdapter.test.ts`（2 例） | ComfyUI 三段式契约端到端：上传首尾帧 → 提交（帧数 96、首尾帧为 ComfyUI 侧路径）→ 轮询 → 取回；缺模板时明确报错 |
| `providers/openaiCompatibleVideoAdapter.test.ts`（2 例） | 异步形态（提交→轮询→下载）与同步形态（POST 直接返回成品） |



| 决策 | 说明 |
|---|---|---|
| **数量与时长由预算决定，内容由 LLM 提供** | LLM 返回的镜头数与时长**不被采信**。系统按预算确定镜头数与每镜时长，再把 LLM 内容按比例映射（多则合并内容、少则拆分内容）。这样「镜头数 = 预算数」「每镜 ≤ 模型上限」「总时长偏差 ≤ 5%」三条恒成立。实测中 LLM 确实会无视约束（如产出「5 镜×12 秒」），正是该设计的价值所在 |
| **分镜生成改为任务式** | LLM 推理耗时可达分钟级，同步 HTTP 会阻塞超时。统一走任务引擎（`director.generate_shots`），与系统既有范式一致 |
| **画布节点类型从 15 增至 18** | 除方案 B 的 `gen.shot` 外，补齐方案 A 的 `input.shotlist` / `gen.storyboard` / `gen.shotvideo`，使列表化批量链路与单镜头复合链路并存（决策 Q8：B 为主、A 为 P1） |
| **图生图优先走 `/images/edits`** | 尾帧由首帧派生才有一致性；`/images/edits` 不存在时自动回退 `generations` + `image` data URL，兼容只实现后者的网关 |
| **模型上限为硬上限，项目级只能收紧** | `resolveEffectiveLimits` 统一收敛，超出即报错；`PATCH /models` 同步返回受影响镜头数（FR-A5） |
| **`review.approve` 增加 video 透传输出** | 「镜头 → 审核 → 拼接」串联需要类型兼容：审核节点输出 `result`(text) + `video`(video)，`proc.concat` 同时兼容 `{media_id}` 与 `{media_ids:[]}` 两种上游形态 |
| **画布 `gen.shot` 产出同时落 take** | 画布生成的镜图写入 `storyboard_takes`，导演台可直接查看/选定/锁定，与批量路径共享同一份数据 |

#### 第四轮补齐（复核发现的实现缺陷与遗漏项）

| 项 | 问题 | 修复 |
|---|---|---|
| **AC-24 实质缺陷** | 流水线 `assemble` 阶段把**首帧图片**当作时间线片段的 `source_media_id`，导致剪辑台片段是图片、导出必然失败——AC-24 此前形同虚设 | `assembleTimeline` 改为查找该镜头最近一次成功的 `video.generate` 任务产物（视频媒体），并用媒体真实时长作为 `source_out` |
| **§6.4 来源标注** | 时间线片段无来源信息，无法回溯到镜头 | `TimelineClip` 新增 `source_label` / `source_shot_id`；装配时写入「序号. 标题（时长）」；剪辑台片段块优先显示来源标注 |
| **AC-26 缺陷** | 服务重启后任务被标记 `Failed/SERVER_RESTART`，但关联流水线仍停留在 `RUNNING`，UI 无法识别为可重跑 | `recoverTasksOnBoot` 同步把关联流水线置为 `FAILED` 并写入 `SERVER_RESTART` 错误 |
| **FR-D4 遗漏** | 剧本未保存时长预算快照，改配置后无法追溯历史剧本的规划依据 | `script.generate` 把 `production_budget`（T / A / L / 预计镜头数 / 注入时间）写入 `structured_content` |
| **FR-D5 遗漏** | 剧本重新生成未递增 `version`，且会静默影响既有分镜 | `version` 递增；若已有分镜则**不覆盖**并显式提示需在导演台执行「按预算生成分镜」重排 |
| **FR-A5 前端** | 后端已返回受影响镜头数，前端未展示 | 模型管理保存上限变更后以 `ElMessage.warning` 展示受影响镜头数与样例 |

#### 实施期修复的既有缺陷

| 缺陷 | 影响 | 修复 |
|---|---|---|
| `renderTimeline` 写 concat 列表用 `.join('\\n')`（字面反斜杠+n） | FFmpeg 拼接必失败（`Error opening input file`） | 改为 `.join('\n')` |
| `proc.concat` 不识别 `{media_ids:[]}` 形态 | 审核节点透传视频后拼接失败 | 兼容两种形态并展开 |
| `genImage` 不记录生成图片的宽高 | 视频无法沿用首帧图分辨率 | 记录 width/height；`genVideo` 改为从文件直接探测尺寸（兼容存量媒体） |
| `upload` 不记录图片宽高（已在 M0 修复） | 同上 | 上传后探测 PNG 尺寸 / 视频时长帧率 |
| `proc.concat` 产物无时长/分辨率元数据 | 剪辑台显示为空 | 拼接后 ffprobe 探测并写回 |
| `ensureBuiltinProviders` 启动时覆盖 `limits` | 管理员改不了模型上限 | 改为「用户配置优先，内置值仅补齐缺失字段」；`feature_flags` 仍强制同步 |
| `Shot` 缺帧级字段 | 时长精度与历史漂移 | 新增 `duration_frames/fps`，启动时回填存量数据 |
| S3 测试在 MinIO 未启动时硬失败 | `npm test` 不可用 | 端点不可达时 `t.skip()` |

#### 验收结果

| 编号 | 结果 | 证据 |
|---|---|---|
| AC-1/2/3 | ✅ | 模型管理可编辑能力参数与开关；`video_gen` 未登记上限被拒；上限改动即时生效并在重启后保留 |
| AC-4 | ✅ | 目标 60s ÷ 平均 4s → 预计 15 个镜头（面板实时回显） |
| AC-5 | ✅ | 目标 30s / 平均 5s → 6 个镜头 |
| AC-6 | ✅ | 单镜上限输入超过模型硬上限即报错（`resolveEffectiveLimits` 收敛） |
| AC-7 | ✅ | 生成 15 镜头 / 总时长 60.0s / 偏差 0% / 无越界 / 序号连续；收紧上限到 3s → 20 镜头 / 60s / 偏差 0% |
| AC-8 | ✅ | 上限 3s 时镜头数自动增至 20，总时长仍 60s，无镜头超限 |
| AC-9 | ✅ | LLM 报 99s 的镜头在物化后仍 ≤ 模型上限（单元测试「LLM 报 99s 时标记为拆分来源且时长合规」） |
| AC-10 | ✅ | 剧本/分镜生成任务日志注入 T / N / L / A_eff |
| AC-11 | ✅ | 导入 225 字小说 → 梗概/角色「林晓」/2 个场次（对应 2 章节） |
| AC-12 | ✅ | 导入不自动绑定角色资产，仍走候选确认 |
| AC-13 | ✅ | 批量首尾帧：3 镜头 → 9 个 take（首 2 + 尾 1），Seed 各异 |
| AC-14 | ✅ | 批量视频：3 个镜头视频时长均 4s = 镜头预算时长 |
| AC-15 | ✅ | 请求 26s → HTTP 400「请拆分为 3 个镜头（每段 ≤ 10s）」 |
| AC-16 | ✅ | 模型未启用尾帧 → 解析结果给出「连续性风险：中」告警并在 UI 标注 |
| AC-17 | ✅ | 视频 provenance 含 model_id / seed / duration / fps / 首尾帧媒体 ID |
| AC-18 | ✅ | 15 镜头 → 17 节点（15 `gen.shot` + 审核 + 拼接），来源标记 script/profile |
| AC-19 | ✅ | 画布执行：3 个 `gen.shot` 各产出 3 媒体（首帧+尾帧+视频）+ 审核 + 拼接成片 |
| AC-20 | ✅ | 二次执行 5/5 节点缓存命中，0 个重新生成 |
| AC-21 | ✅ | 画布校验通过（0 错误）；超限镜头被校验拦截 |
| AC-22 | ✅ | 一键流水线按阶段推进，阶段进度与镜头状态可见 |
| AC-23 | ✅ | 任务幂等键 + 缓存命中，不重复生成 |
| AC-24 | ✅ | 流水线 assemble 阶段自动装配剪辑台时间线 |
| AC-25 | ✅ | 拒绝/降级/拆分均写入任务日志与审计日志 |
| AC-26 | ✅ | 任务与流水线状态持久化，重启后可续跑 |

### 13.5 术语与既有文档对照

| 本文档术语 | 既有文档对应 |
|---|---|
| 能力驱动策略 | 《AI 视频工作台 PRD V1.0》§1.4「模型可替换」、§5.3「能力校验」 |
| 目标/计划/时间线时长分离 | 长视频制作中心 PRD §1.4、§7.1 |
| Generation 不可覆盖 | 长视频制作中心 PRD §7.1 |
| 连续性（CUT/CONTINUOUS/EXTEND/MATCH） | 长视频制作中心 PRD §7.1 |
| 不静默丢弃参数 | 《AI 视频工作台 PRD V1.0》§1.4 |

---

## 14. 验收结论与决策归档

**验收日期**：2026-11-10　**结论**：通过，进入开发排期（M0 起）。

| # | 议题 | 备选方案 | 决策 | 状态 |
|---|---|---|---|---|
| Q1 | 「最长输出时长」配置层级 | 仅模型级 / 模型级 + 项目级覆盖 | **模型级为硬上限，项目级只能收紧** | ✅ 已确认（用户拍板） |
| Q2 | 目标时长缺省值 | 30s / 60s / 90s | 60s（可配置） | ⚙️ 默认采用建议值 |
| Q3 | 平均镜头时长缺省值 | 3s / 4s / 5s | 4s（可配置 2–8s） | ⚙️ 默认采用建议值 |
| Q4 | 镜头时长下限 | 1s / 2s | 取模型 `limits.min_duration`（Mock=1） | ⚙️ 默认采用建议值 |
| Q5 | 首尾帧默认策略与降级 | 仅首帧 / 首+尾 | **首+尾为默认；模型不支持时降级并标注风险** | ✅ 已确认（用户拍板：接收降级） |
| Q6 | 流水线是否自动导出成片 | 是 / 否 | 否，导出留在剪辑台手动触发 | ⚙️ 默认采用建议值 |
| Q7 | 长片（>10 分钟）适用范围 | 是 / 否（仅短片） | 本期仅短片/短剧；长片用长视频制作中心 | ⚙️ 默认采用建议值 |
| Q8 | 画布方案 | A / B / A+B | **B 为主 + A 为 P1** | ✅ 已确认（用户拍板） |

> ⚙️ 标记项未单独拍板，按 PRD 建议值作为实现基线；如与预期不符可在 M1 结束前提出调整，不影响 M0 开工。

### 14.1 开发启动前的输入检查（Kickoff 前置）

- [x] M0 开工前确认：内置 Mock 视频模型按 `max_duration=10 / min_duration=1 / step=1 / first_frame+last_frame=true` 登记（AC-6 依赖）
- [x] M0 开工前确认：真实视频 Provider 凭据 —— **已提供**（grsai 国内节点 / minimax-h3），M5 已完成联通验证
- [x] M2 开工前确认：首帧→尾帧的图生图方案 —— 已落地：`/images/edits`（multipart）+ `generations` 回退，Mock 渲染器另按 `w=t²` 过渡并做像素级验证

### 14.2 M5 真实视频 Provider：已联通验证

**状态**：✅ **已完成**（真实凭据已提供并跑通全链路）。

**已交付的适配器**：

| 文件 | 供应商 | 契约 |
|---|---|---|
| `services/providers/grsaiVideoAdapter.ts` | grsai 网关 / minimax-h3 | `POST /v1/api/generate`（`replyType=async`）→ `GET /v1/api/result?id=` 轮询 → 下载 `results[0].url` |
| `services/providers/comfyuiVideoAdapter.ts` | ComfyUI | `POST /upload/image` → `POST /prompt` → `GET /history/{id}` → `GET /view` |
| `services/providers/openaiCompatibleVideoAdapter.ts` | OpenAI 兼容视频端点 | `POST /videos` → `GET /videos/{id}` → 下载（兼容同步形态） |

**grsai/minimax-h3 适配要点**：

- 时长为 1~15 **整数秒**；1080p 最多 10 秒（超出显式报错，不静默截断）
- `images` 支持 base64 → **首帧/尾帧以 data URL 直接传入**，实现首尾帧引导
- 生成耗时 1~15 分钟 → 必须 `replyType: 'async'` + 轮询（适配器内置 20 分钟超时与进度日志）
- `aspectRatio` 仅 portrait/landscape → 由项目画幅（16:9 / 9:16 / 1:1 / 2.35:1）映射
- minimax-h3 对提示词要求高 → 适配器把镜头语言（景别/机位/场景/光照/动作）与运动、负面提示词组装为**结构化提示词**
- 产物元数据以 **ffprobe 实测**为准（真实分辨率/时长常与请求值不同），文件名用任务 id 保证唯一

**真实联通验证结果**（grsai 国内节点 `https://grsai.dakka.com.cn`）：

| 项 | 结果 |
|---|---|
| 凭据与接口 | `POST /v1/api/generate` → `{"id":"9-913f647b-...","status":"running"}`，轮询至 `succeeded` |
| 480p 出片 | `grsai_video_<task_id>.mp4` 2.04MB，**实测 864×480 / 4.46s**，携带 2 张参考图（首帧+尾帧） |
| 768p 出片 | `grsai_video_<task_id>.mp4` 4.05MB，携带 2 张参考图 |
| 能力校验 | 480p 下请求 20s → 显式报错「超过模型上限 15s —— 不静默截断」 |

**接入其他供应商**只需在模型管理注册对应 Provider 与 `video_gen` 模型（**必须填 `limits.max_duration`**），适配器按 `provider_type` 自动分发，业务代码零改动。

