/** 与 server/src/domain/types.ts 对齐的前端类型（核心字段） */

export interface BaseEntity { id: string; created_at: string; updated_at: string }

export type ProjectType = 'ai_video' | 'repaint';

export type CapabilityType =
  | 'text' | 'vision' | 'image_gen' | 'image_edit' | 'video_gen'
  | 'video_repaint' | 'tts' | 'asr' | 'voice_conversion' | '3d_gen' | 'segmentation';

export interface Project extends BaseEntity {
  name: string; type: ProjectType; description?: string; aspect_ratio: string; fps: number;
  style_guide?: string; quality_target?: string;
  model_bindings?: Partial<Record<CapabilityType, string>>;
  status: 'active' | 'archived'; workspace_id: string;
}

export interface CharacterKitSummary {
  primary_media_id?: string | null;
  primary_storage_uri?: string | null;
  view_count: number;
  expression_count: number;
  action_count: number;
  readiness_level: 'enough' | 'recommended' | 'insufficient';
  expression_labels: string[];
  action_labels: string[];
}

export interface Character extends BaseEntity {
  workspace_id: string; project_id?: string | null; name: string; handle?: string;
  identity_profile?: { age_band?: string; gender?: string; stable_appearance?: string; body_features?: string; identity_notes?: string };
  active_version_id?: string | null;
  face_anchor_media_id?: string | null;
  status: string;
  kit_summary?: CharacterKitSummary;
}

export interface CharacterLook extends BaseEntity {
  character_id: string; name: string; hair?: string; makeup?: string; accessories?: string;
  season_time?: string; valid_story_range?: string; reference_media_ids: string[];
}

export interface VoiceProfile extends BaseEntity {
  character_id: string; language: string; style_notes?: string; voice_asset_id?: string | null; provider_model_id?: string | null;
}

export interface CharacterIngestion extends BaseEntity {
  character_id: string; source_type: string; source_media_ids: string[]; status: string;
  candidates: Array<{ track_id: string; ref_media_ids: string[]; description_draft: string; uncertain: string[]; confidence: number; confirmed?: boolean }>;
}

// ---- 角色参考素材库（多视角标准图 / 表情 / 动作） ----

export type CharacterViewType =
  | 'front_portrait' | 'front_half_body' | 'three_quarter_left' | 'three_quarter_right'
  | 'profile' | 'full_body' | 'back' | 'custom';

export interface CharacterView extends BaseEntity {
  character_id: string; view_type: CharacterViewType; media_id?: string | null;
  label?: string; note?: string; look_id?: string | null; style?: string;
  is_primary?: boolean; source: 'upload' | 'ai_generated'; model_id?: string | null;
  status?: 'ready' | 'generating' | 'failed'; task_id?: string | null; error?: string;
}

export interface CharacterExpression extends BaseEntity {
  character_id: string; label: string; media_id: string; prompt?: string; note?: string;
  face_anchor_media_id?: string | null; reference_media_ids?: string[];
  source: 'upload' | 'ai_generated'; model_id?: string | null;
}

export interface CharacterAction extends BaseEntity {
  character_id: string; label: string; media_id: string; prompt?: string; note?: string;
  frame_media_id?: string | null; last_frame_media_id?: string | null;
  view_ids?: string[]; expression_ids?: string[]; expression_labels?: string[];
  reference_media_ids?: string[];
  duration?: number; aspect_ratio?: string;
  source: 'upload' | 'ai_generated'; model_id?: string | null; image_model_id?: string | null;
}

/** 参考充分度评估 */
export interface KitReadiness {
  view_count: number;
  expression_count: number;
  action_count: number;
  has_full_body: boolean;
  has_multi_angle: boolean;
  level: 'enough' | 'recommended' | 'insufficient';
  advice: string;
}

export type SceneGeometry = 'box' | 'sphere' | 'cylinder' | 'cone';

export interface SceneObject {
  id: string; name: string; object_type: string; parent_id?: string | null;
  position: [number, number, number]; rotation: [number, number, number]; size: [number, number, number];
  geometry?: SceneGeometry;
  material: { color: string; roughness?: number; metalness?: number; opacity?: number };
  intensity?: number;
  meta?: Record<string, unknown>;
}

export interface CameraPreset { id: string; name: string; position: [number, number, number]; target: [number, number, number]; fov: number; locked?: boolean }

export interface SceneGraph { unit: string; objects: SceneObject[]; cameras: CameraPreset[]; background?: string; lights?: Array<{ id: string; type: string; color: string; intensity: number }> }

export interface Scene extends BaseEntity {
  workspace_id: string; project_id?: string | null; name: string; scene_mode: string; description?: string; active_version_id?: string | null;
}

export interface SceneVersion extends BaseEntity {
  scene_id: string; version: number; scene_graph_json: SceneGraph; reference_media_ids: string[]; change_note?: string;
}

export interface SceneOperationPayload { op: string; [k: string]: unknown }

export interface Asset extends BaseEntity {
  workspace_id: string; project_id?: string | null; asset_type: string; name: string; category?: string;
  brand?: string; description?: string; tags: string[]; rights_json?: Record<string, unknown>; meta_json?: Record<string, unknown>;
  active_version_id?: string | null;
}

export interface MediaAsset extends BaseEntity {
  workspace_id: string; media_type: 'image' | 'video' | 'audio' | 'model' | 'document';
  storage_uri: string; mime: string; filename: string; size: number;
  duration?: number; fps?: number; width?: number; height?: number; checksum?: string;
  provenance?: { task_id?: string; scene_version_id?: string; camera_id?: string; prompt?: string; model_id?: string; seed?: number; params?: Record<string, unknown> };
}

export interface ScriptReference {
  label: string;
  kind: 'character' | 'scene';
  id: string;
}

export interface Script extends BaseEntity {
  project_id: string; title: string; logline?: string; status: string; version: number;
  description?: string;
  structured_content: {
    synopsis?: string; genres?: string[];
    characters?: Array<{ name: string; bio: string }>;
    episodes?: Array<{ index: number; title: string; outline: string; story_scenes: Array<{ index: number; title: string; environment: string; time_of_day: string; summary: string }> }>;
  };
  source_brief?: string;
  content_text?: string;
  references?: ScriptReference[];
  shot_plan_version?: number;
}

export interface StoryScene extends BaseEntity {
  project_id: string; script_id: string; episode_index: number; order_no: number; title: string;
  scene_id?: string | null; time_of_day?: string; environment_state?: string; summary?: string;
}

export interface Shot extends BaseEntity {
  project_id: string; story_scene_id: string; order_no: number; title?: string; duration: number; status: string;
  duration_frames?: number; fps?: number;
  shot_language_json: Record<string, string | undefined>;
  first_frame_prompt?: string; last_frame_prompt?: string; motion_prompt?: string; negative_prompt?: string;
  character_names?: string[];
  character_refs: Array<{ character_id: string; character_version_id?: string; look_id?: string; state_json?: Record<string, string> }>;
  asset_refs: Array<{ asset_id: string; asset_version_id?: string; role_in_shot?: string }>;
  continuity_type?: 'CUT' | 'CONTINUOUS' | 'EXTEND' | 'MATCH';
  budget_source?: 'ai' | 'split' | 'manual';
  split_from_shot_id?: string | null; split_part?: number | null; split_parts?: number | null;
  profile_id?: string | null; model_id?: string | null;
  generation_duration_sec?: number | null; selected_video_media_id?: string | null;
  first_frame_media_id?: string | null; last_frame_media_id?: string | null;
  code_animation_json?: ShotCodeAnimation | null;
}

export interface ShotCodeAnimation {
  engine: 'canvas2d'; code: string; duration_sec: number; width: number; height: number; updated_at: string;
  exports?: Array<{ media_id: string; created_at: string }>;
}

export interface ShotVideoVersion {
  media_id: string;
  storage_uri: string;
  created_at: string;
  duration?: number;
}

export interface DirectorShot extends Shot {
  videos: ShotVideoVersion[];
  video_task?: Pick<GenerationTask, 'id' | 'status' | 'progress' | 'stage' | 'error'>;
}

/** 生产配置（时长驱动的分镜生成） */
export interface ProductionProfile extends BaseEntity {
  project_id: string; script_id?: string | null; name: string;
  video_model_id?: string | null; text_model_id?: string | null; image_model_id?: string | null;
  target_duration_sec: number; avg_shot_duration_sec: number;
  max_shot_duration_sec: number; min_shot_duration_sec: number;
  shot_count_mode: 'auto' | 'fixed' | 'manual'; fixed_shot_count?: number | null;
  frame_mode: 'first_last' | 'first_only' | 'key';
  video_mode: 't2v' | 'i2v' | 'first_last';
  strategy: string;
  status: string;
}

/** 生产配置解析结果 */
export interface ProfileResolution {
  profile: ProductionProfile;
  model: ModelConfig | null;
  default_video_model_id?: string;
  default_text_model_id?: string;
  effective_max_shot_duration_sec: number;
  effective_min_shot_duration_sec: number;
  avg_shot_duration_sec: number;
  total_shot_count: number;
  target_duration_sec: number;
  gap_ratio: number;
  per_scene: Array<{ sceneId: string; title?: string; durationSec: number; shotCount: number; shotDurationSec: number }>;
  /** 成本预估（PRD FR-J6） */
  cost_estimate?: {
    total: number;
    currency: string;
    breakdown: Array<{ item: string; calls: number; unit_price: number; subtotal: number }>;
  };
  warnings: string[];
}

/** 导演台流水线 */
export interface DirectorPipeline extends BaseEntity {
  project_id: string; script_id?: string | null; profile_id?: string | null;
  stage: string; status: string; shot_ids: string[]; task_ids: string[];
  progress_json: { total: number; succeeded: number; failed: number; running: number; pending: number };
  errors: Array<{ code: string; message: string; shot_id?: string }>;
}

export interface StoryboardTake extends BaseEntity {
  shot_id: string; frame_type: 'first' | 'last' | 'key'; prompt: string; image_media_id?: string | null;
  seed?: number; model_id?: string | null; approval_status: string;
}

export interface CanvasNode { id: string; node_type: string; label?: string; position: { x: number; y: number }; config: Record<string, unknown> }
export interface CanvasEdge { id: string; source: string; source_port: string; target: string; target_port: string }

export interface WorkflowGraph extends BaseEntity {
  project_id: string; name: string; status: string; version: number;
  graph_json: { nodes: CanvasNode[]; edges: CanvasEdge[]; viewport?: { x: number; y: number; zoom: number } };
  last_execution?: {
    task_id: string; executed_at: string;
    node_results: Record<string, { cache_key: string; outputs: Record<string, { type: string; value: unknown }>; media_ids: string[]; text?: string; from_cache?: boolean; note?: string }>;
  };
}

export interface NodeDef {
  type: string; label: string; category: string; color: string; desc?: string;
  inputs: Array<{ name: string; type: string; required?: boolean; multi?: boolean }>;
  outputs: Array<{ name: string; type: string }>;
  configSchema: Array<{ key: string; label: string; widget: string; options?: string[]; default?: unknown; entity?: string }>;
}

export interface GenerationTask extends BaseEntity {
  task_type: string; queue: string; status: string; progress: number; stage?: string; project_id?: string | null;
  input_snapshot: Record<string, unknown>; output_media_ids: string[];
  result?: Record<string, unknown>; error?: { code: string; message: string } | null;
  retry_count: number; max_retries: number; idempotency_key?: string;
  logs: Array<{ ts: string; level: string; message: string }>;
  started_at?: string | null; finished_at?: string | null; cost_estimate?: number;
}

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
  | 'openai_chat'
  | 'openai_responses'
  | 'anthropic_claude'
  | 'google_gemini'
  | 'openai_images'
  | 'google_gemini_image'
  | 'grsai_image'
  | 'comfyui_image'
  | 'custom_image'
  | 'openai_video'
  | 'volcengine_seedance'
  | 'grsai_video'
  | 'kling_video'
  | 'comfyui_video'
  | 'custom_video'
  | 'openai_audio'
  | 'elevenlabs_audio'
  | 'minimax_audio'
  | 'volcengine_audio'
  | 'fish_audio'
  | 'custom_audio'
  | 'mock';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiEndpointSpec {
  method: HttpMethod;
  path: string;
  action?: string;
  notes?: string;
}

export interface LlmModelConfig {
  endpoint_path?: string;
  use_response_id?: boolean;
  store_response?: boolean;
  reasoning_effort?: '' | 'low' | 'medium' | 'high';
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
  base_url?: string;
  auth_mode?: ModelAuthMode;
  auth_header?: string;
  upload_mode?: 'multipart' | 'json_url' | 'json_base64';
  file_field?: string;
  url_field?: string;
  group_id_field?: string;
  id_response_path?: string;
  status_response_path?: string;
  ready_statuses?: string[];
  supported_media_types?: Array<'image' | 'video' | 'audio'>;
  default_group_id?: string;
  group_endpoints?: {
    create?: ApiEndpointSpec;
    list?: ApiEndpointSpec;
    get?: ApiEndpointSpec;
    update?: ApiEndpointSpec;
    delete?: ApiEndpointSpec;
  };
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
  image_input_mode?: 'auto' | 'url' | 'base64' | 'material_id';
  video_input_mode?: 'auto' | 'url' | 'base64' | 'material_id';
  image_field?: string;
  last_frame_field?: string;
  video_field?: string;
  reference_images_field?: string;
  material_group_field?: string;
  material_ids_field?: string;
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
  name: string; provider_type: ModelProviderType | string; base_url?: string; credential_masked?: string | null;
  auth_config?: ProviderAuthConfig; enabled: boolean; notes?: string;
}

export interface ModelConfig extends BaseEntity {
  provider_id: string; name: string; model_id: string; display_name: string; capability: string; enabled: boolean;
  api_protocol?: ModelApiProtocol;
  notes?: string;
  llm_config?: LlmModelConfig;
  image_config?: ImageModelConfig;
  video_config?: VideoModelConfig;
  audio_config?: AudioModelConfig;
  feature_flags?: Record<string, boolean>; limits?: Record<string, unknown>;
  license_profile?: Record<string, unknown>; cost_profile?: Record<string, unknown>; is_default?: boolean;
}

export interface TimelineClip {
  id: string; source_media_id: string; source_in: number; source_out: number; position: number;
  volume?: number; subtitle_text?: string;
  /** 来源标注：片段来自哪个镜头（PRD §6.4） */
  source_label?: string; source_shot_id?: string;
}

export interface TimelineTrack { id: string; kind: 'video' | 'audio' | 'subtitle'; name: string; clips: TimelineClip[]; muted?: boolean; volume?: number }

export interface Timeline extends BaseEntity {
  project_id: string; name: string; fps: number; width: number; height: number; tracks: TimelineTrack[];
}

export interface VideoRepaintJob extends BaseEntity {
  project_id?: string | null; source_media_id: string;
  character_mapping: Array<{ track_id: string; character_id: string; character_version_id?: string; look_id?: string }>;
  repaint_mode: string; audio_strategy: string; voice_profile_id?: string | null; custom_audio_media_id?: string | null;
  style_prompt?: string; result_media_id?: string | null; consent_declared?: boolean;
  shot_segments?: Array<{ index: number; start: number; end: number; status: string }>; source_hash?: string;
}

export interface AuditLog extends BaseEntity {
  actor: string; action: string; resource_type: string; resource_id?: string; detail?: Record<string, unknown>;
}
