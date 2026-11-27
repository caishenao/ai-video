/**
 * grsai 网关视频适配器（minimax-h3 / MiniMax 海螺）—— PRD《时长驱动的分镜生成》FR-H5 / M5。
 *
 * 契约（依据官方接口文档）：
 * 1. `POST {base}/v1/api/generate`  提交 → `{ id, status: 'running' }`
 * 2. `GET  {base}/v1/api/result?id=` 轮询 → `{ id, status, results: [{ url }], progress, error }`
 * 3. 下载 `results[0].url` 落盘
 *
 * 关键特性：
 * - `images` 支持 base64 或 URL（最多 9 张）→ 首帧/尾帧可直接以 data URL 传入，实现首尾帧引导
 * - `duration` 为 1~15 的**整数秒**；1080p 最多 10 秒（超出显式报错，不静默截断）
 * - 生成耗时 1~15 分钟 → 必须使用 `replyType: 'async'` + 轮询
 * - `promptSkill: true` 由服务端做提示词优化（minimax-h3 对提示词要求高）
 */
import type { ModelConfig } from '../../domain/types.js';
import { defaultWorkspaceId, getMedia, saveMediaBuffer, withMediaFile } from '../media/mediaService.js';
import { probeAndPatchVideoMeta } from './videoAdapter.js';
import type { VideoGenerateRequest, VideoGenerateResult, VideoProviderAdapter } from './videoAdapter.js';

export interface GrsaiAdapterConfig {
  baseUrl: string;
  apiKey?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  submitPath?: string;
  resultPath?: string;
  /** 画幅：portrait(竖屏) / landscape(横屏) */
  aspectRatio?: 'portrait' | 'landscape';
  /** 分辨率：480p / 768p / 1080p */
  resolution?: '480p' | '768p' | '1080p';
  /** 提示词优化（默认开启） */
  promptSkill?: boolean;
}

export type GrsaiStatus = 'running' | 'violation' | 'succeeded' | 'failed';

export interface GrsaiResponse {
  id?: string;
  status?: GrsaiStatus;
  results?: Array<{ url?: string }>;
  progress?: number;
  error?: string;
}

/** 1080p 的时长上限（秒）——文档明确 1080p 最多 10 秒 */
export const RESOLUTION_MAX_DURATION: Record<string, number> = {
  '480p': 15,
  '768p': 15,
  '1080p': 10,
};

/** 项目画幅 → 接口画幅（接口仅支持 portrait / landscape） */
export function mapAspectRatio(projectRatio?: string): 'portrait' | 'landscape' {
  const r = (projectRatio ?? '16:9').trim().toLowerCase();
  if (r === '9:16' || r === '3:4' || r === '1:1') return 'portrait';
  return 'landscape';
}

/** 时长（秒）→ 接口要求的整数秒（向上取整，且不超过模型上限） */
export function toIntegerDuration(seconds: number, maxAllowed: number): number {
  const n = Math.max(1, Math.min(maxAllowed, Math.round(seconds)));
  return n;
}

/** 把本地媒体读成 data URL（接口的 images 支持 base64） */
export async function mediaToDataUrl(mediaId: string): Promise<string> {
  const media = getMedia(mediaId);
  if (!media) throw new Error(`参考图媒体不存在: ${mediaId}`);
  const bytes = await withMediaFile(media.storage_uri, async (filePath) => {
    const fs = await import('node:fs/promises');
    return fs.readFile(filePath);
  });
  const mime = media.mime || 'image/png';
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/**
 * 组装结构化提示词（minimax-h3 需要精确的提示词控制）。
 * 结构：时长 → 场景 → 分段动作 → 镜头语言 → 光照 → 视觉/声音要求 → 负面提示词
 */
export function buildStructuredPrompt(req: VideoGenerateRequest, opts: { motion?: string; negative?: string; shotLanguage?: Record<string, string | undefined> }): string {
  const lang = opts.shotLanguage ?? {};
  const lines: string[] = [];
  lines.push(`视频时长：${req.duration_sec}秒｜电影级写实风格`);
  if (opts.motion) lines.push(`镜头运动：${opts.motion}`);
  if (lang.shot_size) lines.push(`景别：${lang.shot_size}`);
  if (lang.camera_angle) lines.push(`机位角度：${lang.camera_angle}`);
  if (lang.environment) lines.push(`场景：${lang.environment}`);
  if (lang.lighting) lines.push(`光照：${lang.lighting}`);
  if (lang.subject_action) lines.push(`画面内容：${lang.subject_action}`);
  lines.push(req.prompt);
  lines.push('视觉要求：真实电影质感、人物外观前后一致、场景连续、镜头运动稳定流畅、自然运动模糊。');
  if (opts.negative) lines.push(`负面提示词：${opts.negative}`);
  return lines.join('\n');
}

/** 构造提交请求体（纯函数，便于单元测试） */
export function buildGrsaiSubmitBody(req: VideoGenerateRequest, model: ModelConfig, opts: {
  aspectRatio: 'portrait' | 'landscape';
  resolution: '480p' | '768p' | '1080p';
  durationSec: number;
  promptSkill: boolean;
  images?: string[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.model_id,
    prompt: req.prompt,
    aspectRatio: opts.aspectRatio,
    resolution: opts.resolution,
    duration: opts.durationSec,
    replyType: 'async',
    promptSkill: opts.promptSkill,
  };
  if (req.seed != null) body.seed = req.seed;
  if (opts.images?.length) body.images = opts.images;
  return body;
}

/** 状态是否为终态 */
export function isGrsaiTerminal(status?: string): boolean {
  return ['succeeded', 'failed', 'violation'].includes((status ?? '').toLowerCase());
}

/** 状态是否失败 */
export function isGrsaiFailed(status?: string): boolean {
  return ['failed', 'violation'].includes((status ?? '').toLowerCase());
}

/** 从响应中取成品地址 */
export function pickGrsaiArtifact(res: GrsaiResponse): string | undefined {
  const url = res.results?.[0]?.url;
  return url ?? undefined;
}

export function createGrsaiVideoAdapter(config: GrsaiAdapterConfig, model: ModelConfig): VideoProviderAdapter {
  const base = config.baseUrl.replace(/\/$/, '');
  const pollInterval = config.pollIntervalMs ?? 8000;
  const timeout = config.timeoutMs ?? 20 * 60 * 1000; // 文档：生成 1~15 分钟，任务超时 2 小时
  const submitPath = config.submitPath ?? '/v1/api/generate';
  const resultPath = config.resultPath ?? '/v1/api/result';

  const headers = (json = true): Record<string, string> => {
    const h: Record<string, string> = {};
    if (json) h['Content-Type'] = 'application/json';
    if (config.apiKey) h.Authorization = `Bearer ${config.apiKey}`;
    return h;
  };

  return {
    kind: 'grsai',
    async generate(req: VideoGenerateRequest): Promise<VideoGenerateResult> {
      const resolution = config.resolution ?? '768p';
      const maxForResolution = RESOLUTION_MAX_DURATION[resolution] ?? 15;
      // 时长必须是 1~maxForResolution 的整数秒；超出显式报错，不静默截断
      if (req.duration_sec > maxForResolution) {
        throw new Error(
          `请求时长 ${req.duration_sec}s 超过模型「${model.display_name}」在 ${resolution} 下的上限 ${maxForResolution}s —— 不静默截断，请拆分镜头或改用更低分辨率`,
        );
      }
      const durationSec = toIntegerDuration(req.duration_sec, maxForResolution);
      const aspectRatio = config.aspectRatio ?? mapAspectRatio(req.aspect_ratio);

      // 结构化提示词：minimax-h3 需要精确控制（时长/场景/镜头/光照/负面）
      const prompt = buildStructuredPrompt(req, {
        motion: req.motion,
        negative: req.negative_prompt,
        shotLanguage: req.shot_language,
      });

      // 参考图：首帧 + 尾帧（接口支持 base64），再追加角色身份参考图（多视角/表情）
      const images: string[] = [];
      if (req.first_frame_media_id) images.push(await mediaToDataUrl(req.first_frame_media_id));
      if (req.last_frame_media_id) images.push(await mediaToDataUrl(req.last_frame_media_id));
      for (const id of req.reference_image_media_ids ?? []) {
        if (images.length >= 9) break; // 接口上限 9 张
        try {
          images.push(await mediaToDataUrl(id));
        } catch {
          // 单张身份参考图读取失败不影响整体生成
        }
      }

      const body = buildGrsaiSubmitBody({ ...req, prompt }, model, {
        aspectRatio,
        resolution,
        durationSec,
        promptSkill: config.promptSkill ?? true,
        images: images.length ? images : undefined,
      });

      // 1) 提交
      const submitRes = await fetch(`${base}${submitPath}`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      const submitText = await submitRes.text();
      if (!submitRes.ok) {
        throw new Error(`视频接口提交失败 HTTP ${submitRes.status}: ${submitText.slice(0, 400)}`);
      }
      let current = JSON.parse(submitText) as GrsaiResponse;
      if (current.status && isGrsaiFailed(current.status)) {
        throw new Error(`视频任务提交失败（${current.status}）：${current.error ?? '未知错误'}`);
      }
      const taskId = current.id;
      if (!taskId) throw new Error(`视频接口未返回任务 id：${submitText.slice(0, 300)}`);

      // 2) 轮询
      const deadline = Date.now() + timeout;
      let artifact = pickGrsaiArtifact(current);
      let lastProgress = -1;
      while (!artifact && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollInterval));
        const resultUrl = new URL(`${base}${resultPath}`);
        resultUrl.searchParams.set('id', taskId);
        const res = await fetch(resultUrl.toString(), {
          headers: headers(false),
          signal: AbortSignal.timeout(60000),
        });
        if (!res.ok) continue;
        current = (await res.json()) as GrsaiResponse;
        if (current.status && isGrsaiFailed(current.status)) {
          throw new Error(`视频生成失败（${current.status}）：${current.error ?? '未知错误'}`);
        }
        if (typeof current.progress === 'number' && current.progress !== lastProgress) {
          lastProgress = current.progress;
          console.log(`[grsai] 任务 ${taskId} 进度 ${current.progress}%`);
        }
        artifact = pickGrsaiArtifact(current);
      }
      if (!artifact) throw new Error(`视频任务 ${taskId} 超时（等待 ${Math.round(timeout / 60000)} 分钟）`);

      // 3) 下载成品
      const fileRes = await fetch(artifact, { signal: AbortSignal.timeout(600000) });
      if (!fileRes.ok) throw new Error(`视频成品下载失败 HTTP ${fileRes.status}`);
      const bytes = Buffer.from(await fileRes.arrayBuffer());
      const ext = artifact.includes('.webm') ? 'webm' : 'mp4';
      // 文件名用任务 id 保证唯一（同一 seed 多次生成不会互相覆盖）
      const saved = await saveMediaBuffer(defaultWorkspaceId(), `grsai_video_${taskId}.${ext}`, bytes, {
        duration: durationSec,
        fps: req.fps,
        width: req.width,
        height: req.height,
        provenance: {
          prompt: req.prompt,
          model_id: req.model_id,
          seed: req.seed,
          params: {
            provider_type: 'grsai',
            model: model.model_id,
            task_id: taskId,
            duration_sec: durationSec,
            resolution,
            aspect_ratio: aspectRatio,
            first_frame_media_id: req.first_frame_media_id ?? null,
            last_frame_media_id: req.last_frame_media_id ?? null,
            reference_images: images.length,
            prompt_skill: config.promptSkill ?? true,
          },
        },
      });
      // 真实产物的分辨率/时长常与请求值不同，探测后回写
      await probeAndPatchVideoMeta(saved.id);
      return {
        media_uri: saved.storage_uri,
        media_id: saved.id,
        duration: durationSec,
        fps: req.fps,
        width: req.width,
        height: req.height,
        seed: req.seed ?? 0,
        provider_task_id: taskId,
      };
    },
  };
}
