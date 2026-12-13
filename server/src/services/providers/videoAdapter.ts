/**
 * 视频 Provider 适配层 —— PRD《时长驱动的分镜生成》FR-H5。
 *
 * 定义统一的视频生成契约，Mock 与真实 Provider（如 ComfyUI / Wan / 可灵等）
 * 各自实现该契约；业务侧只依赖本接口，不绑定具体供应商参数。
 *
 * 当前内置实现：
 * - MockVideoAdapter：复用 Mock 渲染器（程序化帧序列 -> FFmpeg 合成 MP4）
 * 真实 Provider 接入方式：实现 VideoProviderAdapter 并在 registry 中按
 * provider_type 注册，能力参数（limits）由模型登记决定。
 */
import { col } from '../../core/store.js';
import { decryptSecret } from '../models/registry.js';
import type { ModelConfig } from '../../domain/types.js';
import { createComfyUiVideoAdapter } from './comfyuiVideoAdapter.js';
import { createOpenAiVideoAdapter } from './openaiCompatibleVideoAdapter.js';
import { createGrsaiVideoAdapter } from './grsaiVideoAdapter.js';

export interface VideoGenerateRequest {
  prompt: string;
  motion?: string;
  /** 时长（秒）—— 已通过模型能力校验 */
  duration_sec: number;
  fps: number;
  width: number;
  height: number;
  first_frame_media_id?: string;
  last_frame_media_id?: string;
  /** 身份参考图（角色多视角标准图 + 表情）：保持人物一致性，不占首/尾帧位 */
  reference_image_media_ids?: string[];
  /** 视频生视频（V2V）源视频媒体 ID */
  source_video_media_id?: string;
  /** 视频生视频（V2V）参考视频媒体 ID 列表 */
  reference_video_media_ids?: string[];
  /** 已上传到外部视频平台的素材组 ID */
  material_group_id?: string;
  /** 已上传到外部视频平台的素材 ID 列表（图片或视频素材） */
  material_ids?: string[];
  seed?: number;
  model_id: string;
  provider_id: string;
  /** 负面提示词 */
  negative_prompt?: string;
  /** 镜头语言（景别/机位/环境/光照/动作）——供需要结构化提示词的模型使用 */
  shot_language?: Record<string, string | undefined>;
  /** 项目画幅（16:9 / 9:16 等） */
  aspect_ratio?: string;
  /** 项目名（用于日志与产物命名） */
  project_name?: string;
}

export interface VideoGenerateResult {
  media_uri: string;
  media_id: string;
  duration: number;
  fps: number;
  width: number;
  height: number;
  seed: number;
  provider_task_id?: string;
}

export interface VideoProviderAdapter {
  readonly kind: string;
  generate(req: VideoGenerateRequest): Promise<VideoGenerateResult>;
}

/** 适配器注册表：按 provider_type 分发 */
const adapters = new Map<string, VideoProviderAdapter>();

export function registerVideoAdapter(providerType: string, adapter: VideoProviderAdapter): void {
  adapters.set(providerType, adapter);
}

export function getVideoAdapter(providerType: string): VideoProviderAdapter | undefined {
  return adapters.get(providerType);
}

export function listVideoAdapters(): string[] {
  return [...adapters.keys()];
}

/** 依据模型选择适配器；未注册时回落到 Mock */
export function adapterForModel(model: ModelConfig): VideoProviderAdapter {
  const providerType = providerTypeOf(model);
  const found = providerType ? adapters.get(providerType) : undefined;
  return found ?? getVideoAdapter('mock')!;
}

function providerTypeOf(model: ModelConfig): string | undefined {
  const provider = col('model_providers').get(model.provider_id) as { provider_type?: string } | undefined;
  return provider?.provider_type;
}

/**
 * Mock 适配器：直接调用 Mock 视频渲染管线。
 * 注意：Mock 渲染器本身是能力受限的占位实现，真实出图/出片请接入真实 Provider。
 */
export function createMockVideoAdapter(): VideoProviderAdapter {
  return {
    kind: 'mock',
    async generate(req) {
      const { genVideo } = await import('../gen/genRuntime.js');
      const result = await genVideo({
        prompt: req.prompt,
        motion: req.motion,
        duration: req.duration_sec,
        fps: req.fps,
        width: req.width,
        height: req.height,
        seed: req.seed,
        baseImageMediaId: req.first_frame_media_id,
        lastImageMediaId: req.last_frame_media_id,
        provenanceModelId: req.model_id,
      });
      return {
        media_uri: result.media_id,
        media_id: result.media_id,
        duration: result.duration,
        fps: result.fps,
        width: result.width,
        height: result.height,
        seed: result.seed,
      };
    },
  };
}

/** 注册内置 Mock 适配器（幂等） */
export function ensureVideoAdapters(): void {
  if (!adapters.has('mock')) registerVideoAdapter('mock', createMockVideoAdapter());
}

/**
 * 探测已落盘视频的真实元数据并回写（真实 Provider 的分辨率/时长常与请求值不一致）。
 * 保证剪辑台、时间线、媒体列表显示的是真实参数。
 */
export async function probeAndPatchVideoMeta(mediaId: string): Promise<void> {
  const { col } = await import('../../core/store.js');
  const { getMedia, withMediaFile, probeVideo } = await import('../media/mediaService.js');
  const media = getMedia(mediaId);
  if (!media || media.media_type !== 'video') return;
  try {
    const meta = await withMediaFile(media.storage_uri, (filePath) => probeVideo(filePath));
    col('media_assets').update(mediaId, {
      width: meta.width,
      height: meta.height,
      duration: Math.round(meta.duration * 100) / 100,
      fps: meta.fps,
    });
  } catch { /* 探测失败保留原值 */ }
}

/**
 * 按 Provider 分发适配器（PRD FR-H5 / M5）。
 * - `comfyui` → ComfyUI 提交→轮询→取回契约
 * - `openai_compatible` / `custom` → OpenAI 兼容视频端点契约
 * 未匹配到具体实现时回落到 Mock（离线可用）。
 *
 * 真实 Provider 的凭据与端点来自模型管理中登记的 Provider（base_url / API Key），
 * 适配器不做任何硬编码。
 */
export function adapterForProvider(
  providerType: string,
  model: ModelConfig,
  provider: { base_url?: string; encrypted_credential?: string | null },
): VideoProviderAdapter {
  const apiKey = provider.encrypted_credential ? decryptSecret(provider.encrypted_credential) ?? undefined : undefined;
  const baseUrl = provider.base_url ?? '';
  if (!baseUrl) return getVideoAdapter('mock')!;

  const protocol = model.api_protocol;
  const ep = model.video_config?.endpoints;

  if (providerType === 'comfyui' || protocol === 'comfyui_video') {
    return createComfyUiVideoAdapter({
      baseUrl,
      apiKey,
      pollIntervalMs: ep?.poll_interval_ms,
      timeoutMs: ep?.timeout_ms,
    }, model);
  }
  if (providerType === 'grsai' || protocol === 'grsai_video') {
    const limits = (model.limits ?? {}) as { max_resolution?: string };
    const resolution = (limits.max_resolution === '480p' || limits.max_resolution === '1080p' ? limits.max_resolution : '768p') as '480p' | '768p' | '1080p';
    return createGrsaiVideoAdapter({
      baseUrl,
      apiKey,
      resolution,
      submitPath: ep?.submit_path,
      resultPath: ep?.status_path,
      pollIntervalMs: ep?.poll_interval_ms,
      timeoutMs: ep?.timeout_ms,
    }, model);
  }
  if (
    providerType === 'openai_compatible' ||
    providerType === 'volcengine' ||
    providerType === 'kling' ||
    providerType === 'minimax' ||
    providerType === 'custom' ||
    protocol === 'openai_video' ||
    protocol === 'volcengine_seedance' ||
    protocol === 'kling_video' ||
    protocol === 'custom_video'
  ) {
    return createOpenAiVideoAdapter({
      baseUrl,
      apiKey,
      submitPath: ep?.submit_path,
      statusPathTemplate: ep?.status_path,
      contentPathTemplate: ep?.content_path,
      pollIntervalMs: ep?.poll_interval_ms,
      timeoutMs: ep?.timeout_ms,
    }, model);
  }
  return getVideoAdapter('mock')!;
}
