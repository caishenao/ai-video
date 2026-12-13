/**
 * OpenAI 兼容视频端点适配器 —— PRD《时长驱动的分镜生成》FR-H5 / M5。
 *
 * 覆盖「提交 → 轮询 → 取回」三段式契约（与 Sora 类 API 形态一致）：
 * 1. `POST {base}/videos`                     提交 → `{ id }`（或直接返回成品）
 * 2. `GET  {base}/videos/{id}`                轮询 → `{ status, progress, url|data }`
 * 3. `GET  {base}/videos/{id}/content`        取回成品（部分实现直接给 url）
 *
 * 同时兼容「同步返回」形态：`POST {base}/videos/generations` 直接返回
 * `{ data: [{ url | b64_json }] }`。
 *
 * 凭据与端点由 Provider 提供（base_url / API Key），本文件不硬编码任何地址。
 */
import type { ModelConfig } from '../../domain/types.js';
import { defaultWorkspaceId, saveMediaBuffer } from '../media/mediaService.js';
import { probeAndPatchVideoMeta } from './videoAdapter.js';
import type { VideoGenerateRequest, VideoGenerateResult, VideoProviderAdapter } from './videoAdapter.js';

export interface OpenAiVideoAdapterConfig {
  baseUrl: string;
  apiKey?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** 提交端点（默认 /videos） */
  submitPath?: string;
  /** 状态轮询端点模板（默认 /videos/{id}） */
  statusPathTemplate?: string;
  /** 成品取回端点模板（默认 /videos/{id}/content） */
  contentPathTemplate?: string;
}

interface VideoSubmitResponse {
  id?: string;
  status?: string;
  url?: string;
  b64_json?: string;
  data?: Array<{ url?: string; b64_json?: string }>;
}

interface VideoStatusResponse extends VideoSubmitResponse {
  status?: string;
  progress?: number;
  error?: { message?: string } | string;
}

/** 构造提交请求体（纯函数，便于单元测试） */
export function buildVideoSubmitBody(req: VideoGenerateRequest, model: ModelConfig): Record<string, unknown> {
  const vcfg = model.video_config;
  const body: Record<string, unknown> = {
    model: model.model_id,
    prompt: req.prompt,
    seconds: Number(req.duration_sec.toFixed(2)),
    size: `${req.width}x${req.height}`,
    fps: req.fps,
  };
  if (req.seed != null) body.seed = req.seed;
  if (req.negative_prompt) body.negative_prompt = req.negative_prompt;
  if (req.motion) body.motion = req.motion;
  // 图生视频（I2V）：首尾帧引导（支持自定义字段名）
  const imageField = vcfg?.image_field || 'image';
  const lastFrameField = vcfg?.last_frame_field || 'last_frame';
  const videoField = vcfg?.video_field || 'video';
  if (req.first_frame_media_id) body[imageField] = req.first_frame_media_id;
  if (req.last_frame_media_id) body[lastFrameField] = req.last_frame_media_id;
  // 视频生视频（V2V）：源视频参考
  if (req.source_video_media_id) body[videoField] = req.source_video_media_id;
  if (req.reference_image_media_ids?.length) {
    body[vcfg?.reference_images_field || 'reference_images'] = req.reference_image_media_ids;
  }
  // 素材组与素材引用（方便 I2V / V2V 绑定已上传素材）
  const groupId = req.material_group_id || vcfg?.material_api?.default_group_id;
  if (groupId && vcfg?.material_group_field) {
    body[vcfg.material_group_field] = groupId;
  } else if (req.material_group_id) {
    body.material_group_id = req.material_group_id;
  }
  if (req.material_ids?.length) {
    body[vcfg?.material_ids_field || 'material_ids'] = req.material_ids;
  }
  return body;
}

/** 状态是否终态 */
export function isTerminalStatus(status?: string): boolean {
  return ['succeeded', 'completed', 'failed', 'cancelled', 'canceled', 'error'].includes((status ?? '').toLowerCase());
}

/** 状态是否失败 */
export function isFailedStatus(status?: string): boolean {
  return ['failed', 'cancelled', 'canceled', 'error'].includes((status ?? '').toLowerCase());
}

/** 从响应中取出成品地址（url 或 base64） */
export function pickArtifact(res: VideoStatusResponse): { url?: string; b64?: string } | undefined {
  if (res.url) return { url: res.url };
  if (res.b64_json) return { b64: res.b64_json };
  const item = res.data?.[0];
  if (item?.url) return { url: item.url };
  if (item?.b64_json) return { b64: item.b64_json };
  return undefined;
}

export function createOpenAiVideoAdapter(config: OpenAiVideoAdapterConfig, model: ModelConfig): VideoProviderAdapter {
  const base = config.baseUrl.replace(/\/$/, '');
  const pollInterval = config.pollIntervalMs ?? 5000;
  const timeout = config.timeoutMs ?? 900000;
  const submitPath = config.submitPath ?? '/videos';
  const statusTemplate = config.statusPathTemplate ?? '/videos/{id}';
  const contentTemplate = config.contentPathTemplate ?? '/videos/{id}/content';

  const headers = (json = true): Record<string, string> => {
    const h: Record<string, string> = {};
    if (json) h['Content-Type'] = 'application/json';
    if (config.apiKey) h.Authorization = `Bearer ${config.apiKey}`;
    return h;
  };

  const download = async (artifact: { url?: string; b64?: string }): Promise<{ bytes: Buffer; extension: string }> => {
    if (artifact.b64) return { bytes: Buffer.from(artifact.b64, 'base64'), extension: 'mp4' };
    if (!artifact.url) throw new Error('视频接口未返回成品地址');
    const res = await fetch(artifact.url, { headers: headers(false), signal: AbortSignal.timeout(600000) });
    if (!res.ok) throw new Error(`视频成品下载失败 HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') ?? 'video/mp4';
    const extension = contentType.includes('webm') ? 'webm' : contentType.includes('quicktime') ? 'mov' : 'mp4';
    return { bytes: Buffer.from(await res.arrayBuffer()), extension };
  };

  return {
    kind: 'openai_compatible_video',
    async generate(req: VideoGenerateRequest): Promise<VideoGenerateResult> {
      const body = buildVideoSubmitBody(req, model);
      const submitRes = await fetch(`${base}${submitPath}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      if (!submitRes.ok) {
        throw new Error(`视频接口提交失败 HTTP ${submitRes.status}: ${(await submitRes.text()).slice(0, 300)}`);
      }
      let current = (await submitRes.json()) as VideoStatusResponse;

      // 同步返回成品的形态
      const immediate = pickArtifact(current);
      if (immediate && (!current.status || isTerminalStatus(current.status))) {
        const file = await download(immediate);
        const saved = await saveMediaBuffer(defaultWorkspaceId(), `video_${req.seed ?? 0}.${file.extension}`, file.bytes, {
          duration: req.duration_sec,
          fps: req.fps,
          width: req.width,
          height: req.height,
          provenance: {
            prompt: req.prompt,
            model_id: req.model_id,
            seed: req.seed,
            params: {
              provider_type: 'openai_compatible_video',
              duration_sec: req.duration_sec,
              first_frame_media_id: req.first_frame_media_id ?? null,
              last_frame_media_id: req.last_frame_media_id ?? null,
              mode: 'sync',
            },
          },
        });
        return {
          media_uri: saved.storage_uri,
          media_id: saved.id,
          duration: req.duration_sec,
          fps: req.fps,
          width: req.width,
          height: req.height,
          seed: req.seed ?? 0,
          provider_task_id: current.id,
        };
      }

      if (!current.id) throw new Error('视频接口未返回任务 id');
      const videoId = current.id;

      // 轮询
      const deadline = Date.now() + timeout;
      let artifact = pickArtifact(current);
      while (!artifact && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollInterval));
        const statusRes = await fetch(`${base}${statusTemplate.replace('{id}', videoId)}`, {
          headers: headers(false),
          signal: AbortSignal.timeout(30000),
        });
        if (!statusRes.ok) continue;
        current = (await statusRes.json()) as VideoStatusResponse;
        if (isFailedStatus(current.status)) {
          const msg = typeof current.error === 'string' ? current.error : current.error?.message;
          throw new Error(`视频生成失败（${current.status}）：${msg ?? '未知错误'}`);
        }
        artifact = pickArtifact(current);
      }
      if (!artifact) throw new Error(`视频任务 ${videoId} 超时（等待 ${Math.round(timeout / 1000)}s）`);

      const file = await download(artifact);
      const saved = await saveMediaBuffer(defaultWorkspaceId(), `video_${req.seed ?? 0}.${file.extension}`, file.bytes, {
        duration: req.duration_sec,
        fps: req.fps,
        width: req.width,
        height: req.height,
        provenance: {
          prompt: req.prompt,
          model_id: req.model_id,
          seed: req.seed,
          params: {
            provider_type: 'openai_compatible_video',
            duration_sec: req.duration_sec,
            frames: Math.round(req.duration_sec * req.fps),
            first_frame_media_id: req.first_frame_media_id ?? null,
            last_frame_media_id: req.last_frame_media_id ?? null,
            mode: 'async',
            video_id: videoId,
          },
        },
      });
      // 真实产物的分辨率/时长常与请求值不同，探测后回写
      await probeAndPatchVideoMeta(saved.id);
      return {
        media_uri: saved.storage_uri,
        media_id: saved.id,
        duration: req.duration_sec,
        fps: req.fps,
        width: req.width,
        height: req.height,
        seed: req.seed ?? 0,
        provider_task_id: videoId,
      };
    },
  };
}
