/**
 * 核心数据模型 —— 对齐 PRD §6。
 * JSON 字段用于 Scene Graph / 参数快照；常用过滤字段结构化。
 */

export type Id = string;

export interface BaseEntity {
  id: Id;
  created_at: string;
  updated_at: string;
}

// ---------- 工作空间 / 项目 ----------

export interface Workspace extends BaseEntity {
  name: string;
  owner_id: string;
  settings: Record<string, unknown>;
}

/** 项目类型：ai_video = AI 视频原创（剧本→分镜→生成），repaint = 视频转绘（实拍素材→AI 替换） */
export type ProjectType = 'ai_video' | 'repaint';

export interface Project extends BaseEntity {
  workspace_id: Id;
  name: string;
  type: ProjectType;
  description?: string;
  aspect_ratio: string; // 16:9 / 9:16 / 1:1 / 2.35:1
  fps: number;
  style_guide?: string;
  quality_target?: string;
  /** 项目级模型绑定：capability -> model_configs.id；未绑定的能力回退全局默认路由（路由优先级：显式指定 > 项目绑定 > 全局默认） */
  model_bindings?: Partial<Record<CapabilityType, Id>>;
  status: 'active' | 'archived';
}

// ---------- 角色（Identity / Look / Voice 分层） ----------

export interface Character extends BaseEntity {
  workspace_id: Id;
  project_id?: Id | null;
  name: string;
  handle?: string;
  identity_profile: {
    age_band?: string; // 年龄段（不得作为真实身份判断）
    gender?: string;
    stable_appearance?: string;
    body_features?: string;
    identity_notes?: string;
  };
  active_version_id?: Id | null;
  /** 表情专用「脸部基准主图」（可从多视角图手动截取脸部获得，确保表情生成只聚焦脸部） */
  face_anchor_media_id?: Id | null;
  status: 'draft' | 'ready' | 'archived';
}

export interface CharacterVersion extends BaseEntity {
  character_id: Id;
  version: number;
  identity_refs: Id[]; // media ids（面部/全身参考图）
  description: string;
  model_refs?: Array<{ type: 'lora' | 'identity'; base_model?: string; uri?: string; license?: string; version?: string }>;
  status: 'draft' | 'active' | 'retired';
}

/** 服装/造型：切 Look 不创建新角色 */
export interface CharacterLook extends BaseEntity {
  character_id: Id;
  outfit_id?: Id | null; // 关联独立 Outfit 记录
  name: string;
  hair?: string;
  makeup?: string;
  accessories?: string;
  season_time?: string;
  valid_story_range?: string;
  reference_media_ids: Id[];
}

/** 镜头级短期状态（情绪/动作/伤病等） */
export interface CharacterState {
  emotion?: string;
  action?: string;
  condition?: string;
  custom?: string;
  /** 引用角色表情库中的表情素材（生成时作为身份+表情参考图注入） */
  expression_id?: Id;
  /** 引用角色动作库中的动作素材（生成时动作描述与参考视频一同注入） */
  action_id?: Id;
}

// ---------- 角色参考素材库（多视角标准图 / 表情 / 动作） ----------

/**
 * 多视角标准图位。
 * AI 视频保持人物一致性的基础素材组合：正面头像/半身、左右 45°、侧面、全身、背面。
 */
export type CharacterViewType =
  | 'front_portrait'      // 正面头像
  | 'front_half_body'     // 正面半身
  | 'three_quarter_left'  // 左侧 45°
  | 'three_quarter_right' // 右侧 45°
  | 'profile'             // 侧面
  | 'full_body'           // 全身
  | 'back'                // 背面
  | 'custom';             // 自定义视角

export interface CharacterView extends BaseEntity {
  character_id: Id;
  view_type: CharacterViewType;
  media_id?: Id | null; // 参考图 media（AI 生成中时为空）
  label?: string;
  note?: string;
  look_id?: Id | null; // 所属造型（目标服装）
  style?: string; // 画风说明
  is_primary?: boolean; // 主参考图（生成时的第一参考）
  source: 'upload' | 'ai_generated';
  model_id?: Id | null; // AI 生成时的模型
  /** 生成状态：ready 已就绪 / generating 生成中 / failed 失败 */
  status?: 'ready' | 'generating' | 'failed';
  task_id?: Id | null; // 生成中的任务 id（前端轮询进度）
  error?: string;
}

/** 表情素材：上传的表情图，或 AI 生成的脸部表情图 */
export interface CharacterExpression extends BaseEntity {
  character_id: Id;
  label: string; // 微笑 / 惊讶 / 严肃 ...
  media_id: Id; // 表情图 media
  prompt?: string;
  note?: string;
  /** 生成该表情时使用的脸部基准主图 */
  face_anchor_media_id?: Id | null;
  /** 生成该表情时使用的额外表情参考图（media ids） */
  reference_media_ids?: Id[];
  source: 'upload' | 'ai_generated';
  model_id?: Id | null;
}

/** 动作素材：上传的动作视频，或 AI 生成的动作视频 */
export interface CharacterAction extends BaseEntity {
  character_id: Id;
  label: string; // 走路 / 转身 / 打斗 ...
  media_id: Id; // 动作视频 media
  /** 动作姿态首帧（AI 生成动作视频时，由所选多视角参考图 + 表情图图生图产出） */
  frame_media_id?: Id | null;
  /** 可选尾帧 */
  last_frame_media_id?: Id | null;
  /** 生成该动作所选用的角色视角 IDs */
  view_ids?: Id[];
  /** 生成该动作所选用的角色表情 IDs */
  expression_ids?: Id[];
  /** 生成该动作所选用的表情标签快照 */
  expression_labels?: string[];
  /** 生成该动作所用的全部参考图（视角图 + 表情图 media ids） */
  reference_media_ids?: Id[];
  prompt?: string;
  note?: string;
  duration?: number;
  aspect_ratio?: string;
  source: 'upload' | 'ai_generated';
  model_id?: Id | null;
  image_model_id?: Id | null;
}

export interface VoiceProfile extends BaseEntity {
  character_id: Id;
  provider_model_id?: Id | null;
  voice_asset_id?: Id | null; // 原声引用 media
  clone_model?: string;
  language: string;
  style_notes?: string;
  consent_id?: Id | null; // 授权记录
}

export interface ConsentRecord extends BaseEntity {
  subject_scope: string;
  purpose: string;
  evidence_uri?: string;
  validity?: string;
  operator_id: string;
}

// ---------- 场景（Scene Graph 真源） ----------

export type SceneMode = 'whitebox' | 'reconstruction' | 'concept';

export interface Scene extends BaseEntity {
  workspace_id: Id;
  project_id?: Id | null;
  name: string;
  scene_mode: SceneMode;
  description?: string;
  active_version_id?: Id | null;
}

export type SceneObjectType =
  | 'floor' | 'wall' | 'door' | 'window' | 'stair'
  | 'furniture' | 'prop' | 'light' | 'camera' | 'building';

export type SceneGeometry = 'box' | 'sphere' | 'cylinder' | 'cone';

export interface SceneObject {
  id: string;
  name: string;
  object_type: SceneObjectType;
  parent_id?: string | null;
  /** 位置 [x,y,z]（米），Three.js Y-up 坐标系 */
  position: [number, number, number];
  /** 欧拉旋转（弧度） */
  rotation: [number, number, number];
  /** 尺寸 [w,h,d]（米） */
  size: [number, number, number];
  geometry?: SceneGeometry;
  material: { color: string; roughness?: number; metalness?: number; opacity?: number };
  intensity?: number;
  meta?: Record<string, unknown>;
}

export interface CameraPreset {
  id: string;
  name: string;
  position: [number, number, number];
  target: [number, number, number];
  fov: number; // 度
  locked?: boolean;
}

export interface SceneGraph {
  unit: 'meter';
  objects: SceneObject[];
  cameras: CameraPreset[];
  background?: string;
  lights?: Array<{ id: string; type: 'ambient' | 'directional' | 'point'; color: string; intensity: number }>;
}

export interface SceneVersion extends BaseEntity {
  scene_id: Id;
  version: number;
  scene_graph_json: SceneGraph;
  reference_media_ids: Id[];
  change_note?: string;
}

/** 自然语言场景操作（白名单 Operation API，禁止任意代码） */
export type SceneOperation =
  | { op: 'add_object'; object_type: SceneObjectType; name: string; position: [number, number, number]; size?: [number, number, number]; rotation?: [number, number, number]; geometry?: SceneGeometry; color?: string; opacity?: number; intensity?: number }
  | { op: 'delete_object'; object_id: string }
  | { op: 'set_transform'; object_id: string; position?: [number, number, number]; rotation?: [number, number, number]; relative?: boolean }
  | { op: 'set_size'; object_id: string; size: [number, number, number] }
  | { op: 'set_size_scale'; object_id: string; scale: number }
  | { op: 'set_material'; object_id: string; color?: string; opacity?: number; roughness?: number; metalness?: number; intensity?: number }
  | { op: 'rename_object'; object_id: string; name: string }
  | { op: 'set_background'; color: string }
  | { op: 'set_camera'; camera_id?: string; name?: string; position?: [number, number, number]; target?: [number, number, number]; fov?: number };

// ---------- 资产 ----------

export type AssetType =
  | 'product' | 'furniture' | 'vehicle' | 'device' | 'prop'
  | 'packaging' | 'logo' | 'graphic' | 'material' | 'sfx' | 'model_file' | 'reference';

export interface Asset extends BaseEntity {
  workspace_id: Id;
  project_id?: Id | null;
  asset_type: AssetType;
  name: string;
  category?: string;
  brand?: string;
  description?: string;
  tags: string[];
  rights_json?: { source?: string; license?: string; scope?: string };
  meta_json?: Record<string, unknown>; // 尺寸/颜色/特征
  active_version_id?: Id | null;
}

export interface AssetVersion extends BaseEntity {
  asset_id: Id;
  version: number;
  media_ids: Id[];
  model_uri?: string; // GLB/glTF/OBJ 等
  checksum?: string;
  note?: string;
}

// ---------- 媒体 ----------

export type MediaType = 'image' | 'video' | 'audio' | 'model' | 'document';

export interface MediaAsset extends BaseEntity {
  workspace_id: Id;
  media_type: MediaType;
  storage_uri: string; // provider-independent media object key
  mime: string;
  filename: string;
  size: number;
  duration?: number;
  fps?: number;
  width?: number;
  height?: number;
  checksum?: string;
  /** 可追溯：生成来源（回链） */
  provenance?: {
    task_id?: Id;
    scene_version_id?: Id;
    camera_id?: string;
    prompt?: string;
    model_id?: Id;
    seed?: number;
    params?: Record<string, unknown>;
  };
}

// ---------- 剧本 / 分镜 ----------

export type ScriptStatus = 'draft' | 'generating' | 'review' | 'locked';

export interface ScriptReference {
  label: string;
  kind: 'character' | 'scene';
  id: Id;
}

export interface Script extends BaseEntity {
  project_id: Id;
  title: string;
  description?: string;
  logline?: string;
  status: ScriptStatus;
  version: number;
  structured_content: {
    synopsis?: string;
    genres?: string[];
    characters?: Array<{ name: string; bio: string }>;
    episodes?: EpisodeDraft[];
  };
  source_brief?: string; // 创意/小说/约束
  content_text?: string;
  references?: ScriptReference[];
  shot_plan_version?: number;
}

export interface EpisodeDraft {
  index: number;
  title: string;
  outline: string;
  story_scenes: Array<{
    index: number;
    title: string;
    environment: string;
    time_of_day: string;
    summary: string;
    /** 场次相对篇幅权重（参与时长预算分配，PRD FR-D2） */
    weight?: number;
  }>;
}

export interface StoryScene extends BaseEntity {
  project_id: Id;
  script_id: Id;
  episode_index: number;
  order_no: number;
  title: string;
  scene_id?: Id | null; // 绑定场景库
  time_of_day?: string;
  environment_state?: string;
  summary?: string;
  /** 场次相对篇幅权重（LLM 生成时给出，参与时长预算分配，PRD FR-D2） */
  weight?: number;
}

export type ShotStatus = 'draft' | 'storyboard' | 'approved' | 'in_timeline';

export type ShotContinuityType = 'CUT' | 'CONTINUOUS' | 'EXTEND' | 'MATCH';
export type ShotBudgetSource = 'ai' | 'split' | 'manual';

export interface Shot extends BaseEntity {
  project_id: Id;
  story_scene_id: Id;
  order_no: number;
  title?: string;
  duration: number; // 秒（派生展示值）
  /** 帧数：镜头时长的唯一真源（按项目 fps 固化） */
  duration_frames: number;
  /** 生成时使用的帧率（防止项目改 fps 后历史镜头漂移） */
  fps: number;
  status: ShotStatus;
  shot_language_json: {
    shot_size?: string; // 景别
    camera_angle?: string;
    camera_position?: string;
    camera_move?: string;
    composition?: string;
    subject_action?: string;
    expression?: string;
    dialogue?: string;
    environment?: string;
    lighting?: string;
    sound?: string;
  };
  first_frame_prompt?: string;
  last_frame_prompt?: string;
  motion_prompt?: string;
  negative_prompt?: string;
  character_names?: string[];
  character_refs: Array<{ character_id: Id; character_version_id?: Id; look_id?: Id; state_json?: CharacterState }>;
  asset_refs: Array<{ asset_id: Id; asset_version_id?: Id; role_in_shot?: string }>;
  /** 与上一镜头的连续性关系 */
  continuity_type: ShotContinuityType;
  /** 时长来源：ai=模型给出 / split=超限自动拆分 / manual=人工调整 */
  budget_source: ShotBudgetSource;
  /** 被拆分时的父镜头 */
  split_from_shot_id?: Id | null;
  /** 拆分片段序号（从 0 开始）与总段数 */
  split_part?: number | null;
  split_parts?: number | null;
  /** 生成时使用的生产配置 */
  profile_id?: Id | null;
  /** 生成时绑定的视频模型 */
  model_id?: Id | null;
  /** 视频模型的秒数档位，独立于剪辑帧数取整 */
  generation_duration_sec?: number | null;
  selected_video_media_id?: Id | null;
  /** 锁定后的首帧媒体（分镜 take 锁定时回写） */
  first_frame_media_id?: Id | null;
  /** 锁定后的尾帧媒体 */
  last_frame_media_id?: Id | null;
  /** 分镜代码动画及其导出视频 */
  code_animation_json?: ShotCodeAnimation | null;
}

export interface ShotCodeAnimation {
  engine: 'canvas2d';
  code: string;
  duration_sec: number;
  width: number;
  height: number;
  updated_at: string;
  exports?: Array<{ media_id: Id; created_at: string }>;
}

/**
 * 生产配置（Production Profile）—— PRD《时长驱动的分镜生成》§4.2。
 * 项目级默认 + 剧本级覆盖；模型级最大输出时长为硬上限，此处只能收紧。
 */
export interface ProductionProfile extends BaseEntity {
  project_id: Id;
  script_id?: Id | null;
  name: string;
  video_model_id?: Id | null;
  text_model_id?: Id | null;
  image_model_id?: Id | null;
  /** 目标成片时长（秒） */
  target_duration_sec: number;
  /** 期望平均镜头时长（秒） */
  avg_shot_duration_sec: number;
  /** 单镜头时长上限（秒），≤ 模型硬上限 */
  max_shot_duration_sec: number;
  /** 单镜头时长下限（秒），≥ 模型最小时长 */
  min_shot_duration_sec: number;
  shot_count_mode: 'auto' | 'fixed' | 'manual';
  fixed_shot_count?: number | null;
  frame_mode: 'first_last' | 'first_only' | 'key';
  video_mode: 't2v' | 'i2v' | 'first_last';
  strategy: 'T2V' | 'I2V' | 'FIRST_LAST' | 'KEYFRAMES' | 'EXTEND' | 'MULTI_SHOT' | 'RETAKE';
  resolved_json?: {
    model_max_duration_sec: number;
    model_min_duration_sec: number;
    resolved_avg_shot_duration_sec: number;
    effective_max_shot_duration_sec: number;
    total_shot_count: number;
    per_scene_shot_count: Record<Id, number>;
    capability_warnings: string[];
  };
  status: 'draft' | 'locked';
}

/** 导演台流水线（PRD §4.4） */
export type DirectorPipelineStage = 'script' | 'shots' | 'storyboard' | 'video' | 'assemble';
export type DirectorPipelineStatus =
  | 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'CANCELLED';

export interface DirectorPipeline extends BaseEntity {
  project_id: Id;
  script_id?: Id | null;
  profile_id?: Id | null;
  stage: DirectorPipelineStage;
  status: DirectorPipelineStatus;
  shot_ids: Id[];
  task_ids: string[];
  progress_json: {
    total: number; succeeded: number; failed: number; running: number; pending: number;
  };
  errors: Array<{ code: string; message: string; shot_id?: Id }>;
}

/** 分镜图候选 take */
export interface StoryboardTake extends BaseEntity {
  shot_id: Id;
  frame_type: 'first' | 'last' | 'key';
  prompt: string;
  image_media_id?: Id | null;
  seed?: number;
  model_id?: Id | null;
  approval_status: 'candidate' | 'selected' | 'locked' | 'rejected';
}

// ---------- 无限画布 ----------

export type WorkflowStatus = 'draft' | 'validated' | 'running' | 'completed' | 'failed';

export interface WorkflowGraph extends BaseEntity {
  project_id: Id;
  name: string;
  status: WorkflowStatus;
  graph_json: {
    nodes: CanvasNode[];
    edges: CanvasEdge[];
    viewport?: { x: number; y: number; zoom: number };
  };
  version: number;
  /** 最近一次执行记录（逐节点结果缓存，用于增量重跑） */
  last_execution?: {
    task_id: Id;
    executed_at: string;
    node_results: Record<
      string,
      { cache_key: string; outputs: Record<string, { type: string; value: unknown }>; media_ids: Id[]; text?: string; from_cache?: boolean; note?: string }
    >;
  };
}

export interface CanvasNode {
  id: string;
  node_type: string;
  label?: string;
  position: { x: number; y: number };
  config: Record<string, unknown>;
}

export interface CanvasEdge {
  id: string;
  source: string;
  source_port: string;
  target: string;
  target_port: string;
}

// ---------- 模型管理（Provider / Model / Capability / Routing） ----------

export type CapabilityType =
  | 'text' | 'vision' | 'image_gen' | 'image_edit' | 'video_gen'
  | 'video_repaint' | 'tts' | 'asr' | 'voice_conversion' | '3d_gen' | 'segmentation';

export type ModelProviderType =
  | 'openai_compatible'
  | 'openai_responses'
  | 'anthropic'
  | 'gemini'
  | 'volcengine'
  | 'kling'
  | 'elevenlabs'
  | 'minimax'
  | 'grsai'
  | 'comfyui'
  | 'ollama'
  | 'vllm'
  | 'mock'
  | 'custom';

export type ModelAuthMode =
  | 'inherit'
  | 'bearer'
  | 'x-api-key'
  | 'x-goog-api-key'
  | 'query_key'
  | 'custom_header'
  | 'none';

export interface ProviderAuthConfig {
  mode?: Exclude<ModelAuthMode, 'inherit'>;
  header_name?: string;
  query_param?: string;
  extra_headers?: Record<string, string>;
}

export type ModelApiProtocol =
  // LLM
  | 'openai_chat'
  | 'openai_responses'
  | 'anthropic_claude'
  | 'google_gemini'
  // Image
  | 'openai_images'
  | 'google_gemini_image'
  | 'grsai_image'
  | 'comfyui_image'
  | 'custom_image'
  // Video
  | 'openai_video'
  | 'volcengine_seedance'
  | 'grsai_video'
  | 'kling_video'
  | 'comfyui_video'
  | 'custom_video'
  // Audio / Voice
  | 'openai_audio'
  | 'elevenlabs_audio'
  | 'minimax_audio'
  | 'volcengine_audio'
  | 'fish_audio'
  | 'custom_audio'
  // Builtin
  | 'mock';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiEndpointSpec {
  method: HttpMethod;
  path: string;
  action?: string;
  notes?: string;
}

export interface LlmModelConfig {
  /** 接口路径覆盖（如 /chat/completions、/responses、/messages、/models/{model}:generateContent） */
  endpoint_path?: string;
  /** OpenAI Responses API：是否启用 responseId / previous_response_id 上下文续接 */
  use_response_id?: boolean;
  /** OpenAI Responses API：是否在服务端存储响应以便按 responseId 续接 */
  store_response?: boolean;
  /** 推理强度（Responses / 思考模型） */
  reasoning_effort?: '' | 'low' | 'medium' | 'high';
  /** Anthropic Claude 请求头 anthropic-version */
  anthropic_version?: string;
  default_temperature?: number;
  default_max_tokens?: number;
  auth_mode?: ModelAuthMode;
}

export interface ImageModelConfig {
  generate_path?: string;
  edit_path?: string;
  status_path?: string;
  reference_mode?: 'auto' | 'multipart_edits' | 'json_data_url' | 'json_url';
  supported_sizes?: string[];
  supported_aspect_ratios?: string[];
  default_quality?: string;
  response_format?: 'auto' | 'url' | 'b64_json';
}

export interface VideoMaterialApiConfig {
  enabled: boolean;
  preset?: 'volcengine_ark' | 'rest_standard' | 'openai_files' | 'custom';
  /** 留空则复用 Provider 的 base_url */
  base_url?: string;
  auth_mode?: ModelAuthMode;
  auth_header?: string;
  /** 上传图片/视频素材的方式 */
  upload_mode?: 'multipart' | 'json_url' | 'json_base64';
  file_field?: string;
  url_field?: string;
  group_id_field?: string;
  /** 响应中提取素材组/素材 ID 的路径（如 id / data.id / Result.Id） */
  id_response_path?: string;
  /** 响应中提取素材处理状态的路径（如 status / data.status / Result.Status） */
  status_response_path?: string;
  ready_statuses?: string[];
  /** 支持通过素材接口入库的媒体类型 */
  supported_media_types?: Array<'image' | 'video' | 'audio'>;
  default_group_id?: string;
  /** 素材组管理接口 */
  group_endpoints?: {
    create?: ApiEndpointSpec;
    list?: ApiEndpointSpec;
    get?: ApiEndpointSpec;
    update?: ApiEndpointSpec;
    delete?: ApiEndpointSpec;
  };
  /** 素材管理接口（图片/视频/音频上传、查询、删除） */
  material_endpoints?: {
    upload?: ApiEndpointSpec;
    list?: ApiEndpointSpec;
    get?: ApiEndpointSpec;
    delete?: ApiEndpointSpec;
  };
  notes?: string;
}

export type VideoGenMode = 't2v' | 'i2v' | 'v2v' | 'first_last_frame' | 'multi_ref' | 'extend' | 'repaint';

export interface VideoModelConfig {
  endpoints?: {
    submit_path?: string;
    status_path?: string;
    content_path?: string;
    cancel_path?: string;
    poll_interval_ms?: number;
    timeout_ms?: number;
  };
  supported_modes?: VideoGenMode[];
  supported_aspect_ratios?: string[];
  supported_resolutions?: string[];
  /** 图生视频（I2V）图片传参方式 */
  image_input_mode?: 'auto' | 'url' | 'base64' | 'material_id';
  /** 视频生视频（V2V）视频传参方式 */
  video_input_mode?: 'auto' | 'url' | 'base64' | 'material_id';
  image_field?: string;
  last_frame_field?: string;
  video_field?: string;
  reference_images_field?: string;
  material_group_field?: string;
  material_ids_field?: string;
  /** 素材组与素材接口配置（方便图生视频 I2V 与视频生视频 V2V） */
  material_api?: VideoMaterialApiConfig;
}

export interface VoicePreset {
  id: string;
  name: string;
  language?: string;
  gender?: string;
  style?: string;
}

export interface AudioModelConfig {
  speech_path?: string;
  voices_path?: string;
  clone_path?: string;
  transcribe_path?: string;
  default_voice?: string;
  voices?: VoicePreset[];
  supported_formats?: string[];
  default_format?: string;
  sample_rate?: number;
  default_speed?: number;
  min_speed?: number;
  max_speed?: number;
  supported_languages?: string[];
  max_chars?: number;
}

export interface ModelProvider extends BaseEntity {
  name: string;
  provider_type: ModelProviderType;
  base_url?: string;
  /** 加密保存的凭证引用（MVP：对称加密存储，前端只显示脱敏值） */
  encrypted_credential?: string | null;
  credential_masked?: string | null;
  auth_config?: ProviderAuthConfig;
  enabled: boolean;
  notes?: string;
}

export interface ModelConfig extends BaseEntity {
  provider_id: Id;
  name: string;
  model_id: string; // 供应商侧模型 ID
  display_name: string;
  capability: CapabilityType;
  /** 接口协议（决定请求结构与鉴权方式） */
  api_protocol?: ModelApiProtocol;
  enabled: boolean;
  notes?: string;
  input_schema?: Record<string, unknown>;
  /** LLM 专属配置（Chat / Responses responseId / Claude / Gemini） */
  llm_config?: LlmModelConfig;
  /** 图片生成专属配置 */
  image_config?: ImageModelConfig;
  /** 视频生成专属配置（含图生视频/视频生视频与素材组/素材接口） */
  video_config?: VideoModelConfig;
  /** 声音模型专属配置（TTS / 音色克隆 / ASR） */
  audio_config?: AudioModelConfig;
  feature_flags?: {
    reference_image?: boolean; // 支持参考图（图生图）
    first_frame?: boolean; // 支持首帧引导
    last_frame?: boolean; // 支持尾帧引导
    duration_extend?: boolean; // 支持视频续写 EXTEND
    multi_reference?: boolean; // 支持多张参考图
    text_to_video?: boolean; // 支持文生视频
    image_to_video?: boolean; // 支持图生视频
    video_to_video?: boolean; // 支持视频生视频
    material_group?: boolean; // 支持素材组/素材引用
    audio_sync?: boolean; // 支持音画同出
    text_to_image?: boolean;
    inpaint?: boolean;
    transparent_bg?: boolean;
    vision?: boolean;
    json_mode?: boolean;
    streaming?: boolean;
    reasoning?: boolean;
    response_id_chain?: boolean;
    tool_calling?: boolean;
    voice_clone?: boolean;
    emotion_control?: boolean;
    timestamps?: boolean;
    multilingual?: boolean;
    seed?: boolean;
    negative_prompt?: boolean;
    [key: string]: boolean | undefined;
  };
  /**
   * 能力上限（模型级硬约束）。
   * PRD《时长驱动的分镜生成》§4.1 / 决策 Q1：模型级为硬上限，项目/剧本级配置只能收紧。
   */
  limits?: {
    /** 单次生成最大输出时长（秒）—— video_gen 能力必填 */
    max_duration?: number;
    /** 最小输出时长（秒） */
    min_duration?: number;
    /** 时长步进（秒），请求时长按步进向上对齐 */
    duration_step?: number;
    /** 支持的时长档位白名单（秒）；非空时请求时长需对齐到其中一个 */
    supported_durations?: number[];
    max_images?: number;
    /** 参考图数量上限 */
    max_input_images?: number;
    /** 参考视频数量上限 */
    max_input_videos?: number;
    context?: number;
    max_tokens?: number;
    max_chars?: number;
    concurrency?: number;
    /** 支持帧率 */
    fps?: number;
    /** 分辨率上限，如 '1080p' */
    max_resolution?: string;
  };
  license_profile?: { code_license?: string; weight_license?: string; commercial_ok?: boolean; notes?: string };
  cost_profile?: { unit?: string; price?: number; currency?: string };
  is_default?: boolean;
}

// ---------- 任务 ----------

export type TaskStatus =
  | 'Draft' | 'Validating' | 'Queued' | 'Running'
  | 'Succeeded' | 'Failed' | 'Cancelled' | 'PartialSucceeded';

export interface GenerationTask extends BaseEntity {
  task_type: string;
  queue: string; // CPU-MEDIA / GPU-IMAGE / GPU-VIDEO ...
  status: TaskStatus;
  progress: number; // 0-100
  stage?: string;
  project_id?: Id | null;
  input_snapshot: Record<string, unknown>; // 不可变输入快照
  output_media_ids: Id[];
  result?: Record<string, unknown>;
  error?: { code: string; message: string } | null;
  retry_count: number;
  max_retries: number;
  idempotency_key?: string;
  provider_id?: Id | null;
  model_id?: Id | null;
  worker?: string | null;
  logs: Array<{ ts: string; level: 'info' | 'warn' | 'error'; message: string }>;
  started_at?: string | null;
  finished_at?: string | null;
  cost_estimate?: number;
}

// ---------- 视频转绘 ----------

export type RepaintMode = 'face_only' | 'full_character' | 'outfit_edit' | 'object_replace';
export type RepaintAudioStrategy = 'keep_original' | 'character_voice' | 'silent' | 'custom_track';

export interface VideoRepaintJob extends BaseEntity {
  project_id?: Id | null;
  source_media_id: Id;
  character_mapping: Array<{ track_id: string; character_id: Id; character_version_id?: Id; look_id?: Id }>;
  repaint_mode: RepaintMode;
  audio_strategy: RepaintAudioStrategy;
  voice_profile_id?: Id | null;
  custom_audio_media_id?: Id | null;
  style_prompt?: string;
  model_id?: Id | null;
  result_media_id?: Id | null;
  shot_segments?: Array<{ index: number; start: number; end: number; status: string; note?: string }>;
  source_hash?: string;
  consent_declared?: boolean;
}

// ---------- 时间线 / 剪辑 ----------

export interface Timeline extends BaseEntity {
  project_id: Id;
  name: string;
  fps: number;
  width: number;
  height: number;
  tracks: TimelineTrack[];
  source?: { script_id: Id; preview_id: string };
}

export interface TimelineTrack {
  id: string;
  kind: 'video' | 'audio' | 'subtitle';
  name: string;
  clips: TimelineClip[];
  muted?: boolean;
  volume?: number; // 0-1
}

export interface TimelineClip {
  id: string;
  source_media_id: Id;
  /** 素材内入出点（秒） */
  source_in: number;
  source_out: number;
  /** 时间线上位置（秒） */
  position: number;
  volume?: number;
  transition_in?: 'none' | 'fade' | 'dissolve';
  transition_out?: 'none' | 'fade' | 'dissolve';
  subtitle_text?: string;
  /** 来源标注（§6.4）：片段来自哪个镜头，便于回溯 */
  source_label?: string;
  source_shot_id?: Id;
}

// ---------- 审计 ----------

export interface AuditLog extends BaseEntity {
  actor: string;
  action: string;
  resource_type: string;
  resource_id?: string;
  detail?: Record<string, unknown>;
}

// ---------- 角色导入解析 ----------

export interface CharacterIngestion extends BaseEntity {
  character_id: Id;
  source_type: 'image' | 'image_set' | 'video' | 'text';
  source_media_ids: Id[];
  status: 'queued' | 'analyzing' | 'review' | 'done' | 'failed';
  candidates: Array<{
    track_id: string;
    ref_media_ids: Id[];
    description_draft: string;
    uncertain: string[];
    confidence: number;
    confirmed?: boolean;
  }>;
  /** LLM 识别出的结构化身份档案（年龄段/性别/稳定外观/体型） */
  identity_profile?: {
    age_band?: string;
    gender?: string;
    stable_appearance?: string;
    body_features?: string;
  };
  voice_candidates?: Array<{ speaker_id: string; sample_media_id?: Id; transcript_sample?: string; confirmed?: boolean }>;
}
