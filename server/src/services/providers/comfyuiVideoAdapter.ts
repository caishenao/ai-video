/**
 * ComfyUI 视频 Provider 适配器 —— PRD《时长驱动的分镜生成》FR-H5 / M5。
 *
 * ComfyUI 标准契约：
 * 1. `POST {base}/prompt`  提交工作流 → `{ prompt_id }`
 * 2. `GET  {base}/history/{prompt_id}`  轮询 → `outputs[nodeId].videos/gifs/images`
 * 3. `GET  {base}/view?filename=&subfolder=&type=`  取回产物文件
 *
 * 工作流模板放在模型 `input_schema.workflow` 中，适配器按占位符注入参数：
 *   {{prompt}} {{negative_prompt}} {{seed}} {{width}} {{height}} {{frames}}
 *   {{first_frame}} {{last_frame}} {{fps}}
 *
 * 需要在模型管理中登记 `video_gen` 模型并填写 `limits.max_duration`（硬约束）。
 * 凭据（base_url / API Key）由 Provider 提供，本文件不硬编码任何端点。
 */
import type { ModelConfig } from '../../domain/types.js';
import { defaultWorkspaceId, saveMediaBuffer } from '../media/mediaService.js';
import { probeAndPatchVideoMeta } from './videoAdapter.js';
import type { VideoGenerateRequest, VideoGenerateResult, VideoProviderAdapter } from './videoAdapter.js';

export interface ComfyUiAdapterConfig {
  baseUrl: string;
  apiKey?: string;
  /** 轮询间隔（毫秒）与最大等待时间 */
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** 输出节点 id（取回产物用）；缺省时自动在 history 中查找第一个含 videos/gifs 的输出 */
  outputNodeId?: string;
  /** 产物子目录前缀（如 output） */
  outputType?: string;
}

type WorkflowNode = { class_type?: string; inputs?: Record<string, unknown> };

/** 工作流模板类型：节点 id → 节点定义 */
export type WorkflowTemplate = Record<string, WorkflowNode>;

export interface TemplateContext {
  prompt: string;
  negative_prompt?: string;
  seed: number;
  width: number;
  height: number;
  frames: number;
  fps: number;
  first_frame?: string;
  last_frame?: string;
  reference_images?: string[];
}

/**
 * 把模板中的占位符替换为实际参数。
 * 纯函数，便于单元测试（PRD §13.4 适配层测试要求）。
 */
export function applyTemplate(template: WorkflowTemplate, ctx: TemplateContext): WorkflowTemplate {
  const substitute = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (value === '{{prompt}}') return ctx.prompt;
      if (value === '{{negative_prompt}}') return ctx.negative_prompt ?? '';
      if (value === '{{seed}}') return ctx.seed;
      if (value === '{{width}}') return ctx.width;
      if (value === '{{height}}') return ctx.height;
      if (value === '{{frames}}') return ctx.frames;
      if (value === '{{fps}}') return ctx.fps;
      if (value === '{{first_frame}}') return ctx.first_frame ?? '';
      if (value === '{{last_frame}}') return ctx.last_frame ?? '';
      if (value === '{{reference_images}}') return ctx.reference_images ?? [];
      return value;
    }
    if (Array.isArray(value)) return value.map(substitute);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = substitute(v);
      return out;
    }
    return value;
  };

  const out: WorkflowTemplate = {};
  for (const [nodeId, node] of Object.entries(template)) {
    out[nodeId] = { ...node, inputs: substitute(node.inputs ?? {}) as Record<string, unknown> };
  }
  return out;
}

/** 从模型登记中读取工作流模板 */
export function workflowTemplateOf(model: ModelConfig): WorkflowTemplate | undefined {
  const schema = (model.input_schema ?? {}) as { workflow?: WorkflowTemplate };
  return schema.workflow;
}

/** 时长（秒）→ 帧数 */
export function secondsToFrames(durationSec: number, fps: number): number {
  return Math.max(1, Math.round(durationSec * fps));
}

/** 从 history 响应中找出视频产物 */
export function pickVideoOutput(
  history: Record<string, { outputs?: Record<string, { videos?: unknown[]; gifs?: unknown[]; images?: unknown[] }> }>,
  outputNodeId?: string,
): { filename: string; subfolder: string; type: string } | undefined {
  const entry = Object.values(history)[0];
  if (!entry?.outputs) return undefined;
  const candidates = outputNodeId ? [entry.outputs[outputNodeId]].filter(Boolean) : Object.values(entry.outputs);
  for (const node of candidates) {
    const list = [...(node?.videos ?? []), ...(node?.gifs ?? [])];
    for (const item of list) {
      const v = item as { filename?: string; subfolder?: string; type?: string };
      if (v?.filename) {
        return { filename: v.filename, subfolder: v.subfolder ?? '', type: v.type ?? 'output' };
      }
    }
  }
  return undefined;
}

/**
 * 把媒体（首/尾帧）上传到 ComfyUI，返回其在 ComfyUI 侧的相对路径。
 * ComfyUI 契约：`POST {base}/upload/image`（multipart：image / type / overwrite / subfolder）
 * → `{ name, subfolder, type }`
 */
export async function uploadImageToComfyUi(
  base: string,
  apiKey: string | undefined,
  mediaId: string,
  fileName: string,
  bytes: Buffer,
  mime = 'image/png',
  subfolder = 'ai-video',
): Promise<string> {
  const form = new FormData();
  form.append('image', new Blob([bytes], { type: mime }), fileName);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  form.append('subfolder', subfolder);
  const res = await fetch(`${base}/upload/image`, {
    method: 'POST',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`ComfyUI 上传参考图失败 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = (await res.json()) as { name?: string; subfolder?: string; type?: string };
  const sub = json.subfolder ?? subfolder;
  return sub ? `${sub}/${json.name ?? fileName}` : (json.name ?? fileName);
}

/**
 * 读取本地媒体并上传到 ComfyUI，返回 ComfyUI 侧相对路径。
 */
export async function uploadMediaToComfyUi(
  base: string,
  apiKey: string | undefined,
  mediaId: string,
  role: string,
): Promise<string> {
  const { getMedia } = await import('../media/mediaService.js');
  const media = getMedia(mediaId);
  if (!media) throw new Error(`参考帧媒体不存在: ${mediaId}`);
  const { withMediaFile } = await import('../media/mediaService.js');
  const bytes = await withMediaFile(media.storage_uri, async (filePath) => {
    const fs = await import('node:fs/promises');
    return fs.readFile(filePath);
  });
  return uploadImageToComfyUi(base, apiKey, mediaId, `${role}-${media.filename}`, bytes, media.mime || 'image/png');
}

export function createComfyUiVideoAdapter(config: ComfyUiAdapterConfig, model: ModelConfig): VideoProviderAdapter {
  const base = config.baseUrl.replace(/\/$/, '');
  const pollInterval = config.pollIntervalMs ?? 3000;
  const timeout = config.timeoutMs ?? 600000;

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) h.Authorization = `Bearer ${config.apiKey}`;
    return h;
  };

  return {
    kind: 'comfyui',
    async generate(req: VideoGenerateRequest): Promise<VideoGenerateResult> {
      const template = workflowTemplateOf(model);
      if (!template) {
        throw new Error(`模型「${model.display_name}」未登记 ComfyUI 工作流模板（input_schema.workflow）`);
      }
      const fps = req.fps || 24;
      const seed = req.seed ?? Math.floor(Math.random() * 1_000_000);

      // 0) 首/尾帧图片上传到 ComfyUI（工作流需要的是 ComfyUI 侧路径，不是本地 media id）
      let firstFramePath: string | undefined;
      let lastFramePath: string | undefined;
      if (req.first_frame_media_id) {
        firstFramePath = await uploadMediaToComfyUi(base, config.apiKey, req.first_frame_media_id, 'first');
      }
      if (req.last_frame_media_id) {
        lastFramePath = await uploadMediaToComfyUi(base, config.apiKey, req.last_frame_media_id, 'last');
      }
      const referenceImagePaths = await Promise.all((req.reference_image_media_ids ?? []).map((mediaId, index) =>
        uploadMediaToComfyUi(base, config.apiKey, mediaId, `reference-${index + 1}`)));

      const workflow = applyTemplate(template, {
        prompt: req.prompt,
        negative_prompt: req.negative_prompt,
        seed,
        width: req.width,
        height: req.height,
        frames: secondsToFrames(req.duration_sec, fps),
        fps,
        first_frame: firstFramePath,
        last_frame: lastFramePath,
        reference_images: referenceImagePaths,
      });

      // 1) 提交
      const submitRes = await fetch(`${base}/prompt`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ prompt: workflow, client_id: `ai-video-${req.model_id}` }),
        signal: AbortSignal.timeout(60000),
      });
      if (!submitRes.ok) {
        throw new Error(`ComfyUI 提交工作流失败 HTTP ${submitRes.status}: ${(await submitRes.text()).slice(0, 300)}`);
      }
      const submitted = (await submitRes.json()) as { prompt_id?: string; error?: unknown };
      if (!submitted.prompt_id) throw new Error(`ComfyUI 未返回 prompt_id：${JSON.stringify(submitted).slice(0, 300)}`);
      const promptId = submitted.prompt_id;

      // 2) 轮询
      const deadline = Date.now() + timeout;
      let output: { filename: string; subfolder: string; type: string } | undefined;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollInterval));
        const histRes = await fetch(`${base}/history/${promptId}`, {
          headers: headers(),
          signal: AbortSignal.timeout(30000),
        });
        if (!histRes.ok) continue;
        const history = (await histRes.json()) as Record<string, { outputs?: Record<string, { videos?: unknown[]; gifs?: unknown[] }> }>;
        output = pickVideoOutput(history, config.outputNodeId);
        if (output) break;
      }
      if (!output) throw new Error(`ComfyUI 任务 ${promptId} 超时或未产出视频（等待 ${Math.round(timeout / 1000)}s）`);

      // 3) 取回产物
      const viewUrl = new URL(`${base}/view`);
      viewUrl.searchParams.set('filename', output.filename);
      viewUrl.searchParams.set('subfolder', output.subfolder);
      viewUrl.searchParams.set('type', output.type);
      const viewRes = await fetch(viewUrl.toString(), {
        headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
        signal: AbortSignal.timeout(300000),
      });
      if (!viewRes.ok) throw new Error(`ComfyUI 取回产物失败 HTTP ${viewRes.status}`);
      const bytes = Buffer.from(await viewRes.arrayBuffer());
      const name = output.filename.endsWith('.mp4') ? output.filename : `${output.filename}.mp4`;
      const saved = await saveMediaBuffer(defaultWorkspaceId(), name, bytes, {
        duration: req.duration_sec,
        fps,
        width: req.width,
        height: req.height,
        provenance: {
          prompt: req.prompt,
          model_id: req.model_id,
          seed,
          params: {
            provider_type: 'comfyui',
            workflow_prompt_id: promptId,
            duration_sec: req.duration_sec,
            frames: secondsToFrames(req.duration_sec, fps),
            first_frame_media_id: req.first_frame_media_id ?? null,
            last_frame_media_id: req.last_frame_media_id ?? null,
          },
        },
      });
      // 真实产物的分辨率/时长常与请求值不同，探测后回写
      await probeAndPatchVideoMeta(saved.id);
      return {
        media_uri: saved.storage_uri,
        media_id: saved.id,
        duration: req.duration_sec,
        fps,
        width: req.width,
        height: req.height,
        seed,
        provider_task_id: promptId,
      };
    },
  };
}
