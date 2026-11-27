/**
 * 长视频制作中心领域模型 —— 对齐《长视频 PRD V1.0》§7。
 * 关键约束：目标时长/计划时长/时间线时长分别保存；内部时间统一用帧数；
 * Generation 版本不可覆盖；时间线片段引用具体 Generation。
 */
import type { BaseEntity, Id } from './types.js';

export type LvpProjectStatus =
  | 'DRAFT' | 'PLANNED' | 'GENERATING' | 'REVIEWING' | 'PARTIAL' | 'EDITING'
  | 'RENDERING' | 'COMPLETED' | 'PAUSED' | 'FAILED' | 'ARCHIVED';

export type LvpMode = 'auto' | 'manual' | 'hybrid';

export interface LongVideoProject extends BaseEntity {
  workspace_id: Id;
  name: string;
  description?: string;
  /** 目标时长（帧），目标=期望长度，≠单次生成时长 */
  target_duration_frames: number;
  fps: number;
  fps_num: number;
  fps_den: number;
  aspect_ratio: string;
  resolution: '720p' | '1080p' | '4K';
  mode: LvpMode;
  status: LvpProjectStatus;
  budget_limit_cny?: number;
  review_policy: 'manual' | 'auto_pass_low_risk';
  active_plan_version_id?: Id | null;
  style_guide?: string;
  brief?: string;
}

export interface VideoPlanVersion extends BaseEntity {
  project_id: Id;
  version_no: number;
  target_duration_frames: number;
  planned_duration_frames: number;
  plan_json: {
    synopsis: string;
    genres: string[];
    character_ids: Id[];
    scene_ids: Id[];
    asset_ids: Id[];
    notes?: string;
  };
  status: 'draft' | 'validated' | 'confirmed' | 'superseded';
  confirmed_by?: string | null;
  confirmed_at?: string | null;
}

export interface VideoEpisode extends BaseEntity {
  project_id: Id;
  plan_version_id: Id;
  title: string;
  order_no: number;
  planned_duration_frames: number;
  outline?: string;
}

export interface VideoSceneUnit extends BaseEntity {
  project_id: Id;
  plan_version_id: Id;
  episode_id?: Id | null;
  /** 场景库 Scene 引用（非必填） */
  scene_id?: Id | null;
  title: string;
  order_no: number;
  planned_duration_frames: number;
  environment_state_json: { time_of_day?: string; weather?: string; lighting?: string };
}

export type ContinuityType = 'CUT' | 'CONTINUOUS' | 'EXTEND' | 'MATCH';

export type LvpShotStatus =
  | 'DRAFT' | 'VALIDATING' | 'READY' | 'QUEUED' | 'PREPARING' | 'GENERATING'
  | 'POST_PROCESSING' | 'AUTO_QC' | 'NEEDS_REVIEW' | 'APPROVED' | 'REJECTED'
  | 'FAILED' | 'CANCELLED' | 'BLOCKED';

export interface VideoShot extends BaseEntity {
  project_id: Id;
  plan_version_id: Id;
  scene_unit_id: Id;
  shot_code: string;
  order_no: number;
  planned_duration_frames: number;
  shot_type: string; // 景别
  camera_plan_json: { angle?: string; move?: string; composition?: string };
  action_prompt: string;
  dialogue_json?: { text: string; character_id?: Id; emotion?: string } | null;
  continuity_type: ContinuityType;
  continuity_note?: string;
  status: LvpShotStatus;
}

export interface VideoShotAssetRef extends BaseEntity {
  shot_id: Id;
  asset_type: 'character' | 'scene' | 'prop' | 'voice';
  asset_id: Id;
  asset_version_id?: Id | null;
  role: string;
  required_flag: boolean;
}

export interface VideoShotStateSnapshot extends BaseEntity {
  shot_id: Id;
  snapshot_type: 'pre' | 'post';
  state_json: {
    characters: Array<{ character_id: Id; look_id?: Id | null; state?: Record<string, string> }>;
    scene_state?: { scene_id?: Id | null; time_of_day?: string; lighting?: string; props?: string[] };
    camera?: { shot_type?: string; move?: string };
  };
  source_shot_id?: Id | null;
  version_no: number;
}

export type GenStrategy = 'T2V' | 'I2V' | 'FIRST_LAST' | 'KEYFRAMES' | 'EXTEND' | 'MULTI_SHOT' | 'RETAKE';

export interface VideoGeneration extends BaseEntity {
  shot_id: Id;
  project_id: Id;
  generation_no: number;
  strategy: GenStrategy;
  provider_id?: Id | null;
  model_id?: Id | null;
  model_version?: string | null;
  /** 不可变输入快照：Prompt/参数/Seed/资产版本/状态快照/源 Hash */
  input_snapshot_json: Record<string, unknown>;
  status: LvpShotStatus;
  selected_flag: boolean;
  expected_duration_frames: number;
  task_id?: Id | null;
}

export interface VideoGenerationAttempt extends BaseEntity {
  generation_id: Id;
  attempt_no: number;
  worker?: string | null;
  provider_task_id?: Id | null; // taskEngine 任务 ID
  started_at?: string | null;
  ended_at?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  output_media_ids: Id[];
  metrics_json?: Record<string, unknown>;
}

export type QcStatus = 'PASS' | 'REVIEW' | 'FAIL' | 'EXEMPT' | 'NOT_APPLICABLE';

export interface VideoQcResult extends BaseEntity {
  generation_id: Id;
  qc_type: 'auto' | 'manual';
  status: QcStatus;
  dimensions: Array<{ dimension: string; status: QcStatus; score?: number; confidence?: number; note?: string }>;
  reviewer_id?: string | null;
  reviewed_at?: string | null;
  reason?: string | null;
}

export interface VideoTimeline extends BaseEntity {
  project_id: Id;
  version_no: number;
  fps: number;
  duration_frames: number;
  status: 'draft' | 'locked';
}

export interface VideoTrack extends BaseEntity {
  timeline_id: Id;
  track_type: 'video' | 'dialogue' | 'ambience' | 'music' | 'subtitle';
  name: string;
  order_no: number;
  muted?: boolean;
  volume?: number;
}

export interface VideoTimelineClip extends BaseEntity {
  track_id: Id;
  timeline_id: Id;
  source_generation_id?: Id | null;
  media_id: Id;
  timeline_start_frame: number;
  source_in_frame: number;
  source_out_frame: number;
  transition?: { type: 'cut' | 'dissolve'; duration_frames?: number } | null;
  clip_props_json?: { volume?: number; label?: string };
}

export interface VideoAudioSegment extends BaseEntity {
  project_id: Id;
  timeline_id?: Id | null;
  character_id?: Id | null;
  voice_profile_id?: Id | null;
  audio_type: 'dialogue' | 'voiceover' | 'ambience' | 'music' | 'sfx';
  text?: string;
  start_frame: number;
  duration_frames: number;
  media_id?: Id | null;
  status: 'draft' | 'generating' | 'ready' | 'failed';
}

export interface VideoRenderJob extends BaseEntity {
  project_id: Id;
  timeline_id: Id;
  timeline_version_no: number;
  render_profile_json: { resolution: string; fps: number; width: number; height: number; format: string; burn_subtitle: boolean };
  status: 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Cancelled';
  progress: number;
  stage?: string;
  output_media_id?: Id | null;
  error_message?: string | null;
  preflight_report?: Array<{ level: 'error' | 'warn'; message: string }>;
  started_at?: string | null;
  ended_at?: string | null;
}

export interface OrchestrationJob extends BaseEntity {
  project_id: Id;
  plan_version_id: Id;
  status: 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED';
  submitted_shots: number;
  blocked_shots: number;
  progress_json: {
    total: number;
    succeeded: number;
    needs_review: number;
    failed: number;
    running: number;
    pending: number;
  };
  retry_policy_json: { max_retries_per_generation: number };
}
