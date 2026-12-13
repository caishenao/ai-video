/**
 * 生成运行时：提示词组装（资产先于提示词）+ 各能力内部生成实现。
 * 被 任务中心 handler 与画布节点 runner 共用。
 * 真实生图通过模型注册中心调用 OpenAI-compatible Provider；视频、TTS 和 3D 能力仍由各自运行时实现。
 */
import fs from 'node:fs';
import path from 'node:path';
import { TMP_DIR } from '../../config.js';
import { newId } from '../../core/ids.js';
import { hashString, mulberry32 } from '../media/png.js';
import { decryptSecret, getModel, getProvider, routeModel, resolveVideoModel, alignDurationToModel, assertVideoCapability, videoLimits } from '../models/registry.js';
import { joinEndpointUrl, resolveAuth } from '../models/auth.js';
import { synthesizeRemoteSpeech } from '../providers/audioAdapter.js';
import {
  renderStoryboard,
  renderVideoFrames,
  readPngSize,
  synthesizeTtsWav,
} from '../media/generators.js';
import {
  framesToVideo,
  getMedia,
  withMediaFile,
  probeVideo,
  saveMediaBuffer,
  saveMediaFile,
  defaultWorkspaceId,
} from '../media/mediaService.js';
import type { Character, CharacterLook, MediaAsset, SceneVersion, Shot } from '../../domain/types.js';
import {
  buildEditForm,
  buildGenerationBody,
  buildGenerationBodyWithReference,
  parseDataUrl,
} from './imageRequest.js';

// ---------- 提示词组装 ----------

export interface PromptParts {
  characters: Array<{ character: Character; look?: CharacterLook; state?: Shot['character_refs'][number]['state_json'] }>;
  scene?: { name: string; mode: string; camera?: string };
  assets: Array<{ name: string; asset_type: string; role?: string }>;
  style?: string;
  shotLanguage?: Shot['shot_language_json'];
}

/** 自动组合：角色身份 + Look + State + 场景 + 道具 + 风格 + 镜头语言 */
export function assemblePrompt(parts: PromptParts): string {
  const segs: string[] = [];
  for (const { character, look, state } of parts.characters) {
    const id = character.identity_profile;
    let s = `角色「${character.name}」`;
    const bits = [id?.stable_appearance, id?.body_features, id?.age_band && `年龄段:${id.age_band}`].filter(Boolean);
    if (bits.length) s += `（${bits.join('，')}）`;
    if (look) {
      const lookBits = [look.hair && `发型:${look.hair}`, look.makeup && `妆容:${look.makeup}`, look.accessories && `配饰:${look.accessories}`, look.name && `服装:${look.name}`].filter(Boolean);
      if (lookBits.length) s += `，造型【${lookBits.join('，')}】`;
    }
    if (state) {
      const stBits = [state.emotion && `情绪:${state.emotion}`, state.action && `动作:${state.action}`, state.condition && `状态:${state.condition}`].filter(Boolean);
      if (stBits.length) s += `，剧情状态【${stBits.join('，')}】`;
    }
    segs.push(s);
  }
  if (parts.scene) {
    segs.push(`场景「${parts.scene.name}」（${parts.scene.mode === 'whitebox' ? '白模空间' : parts.scene.mode}${parts.scene.camera ? `，${parts.scene.camera}` : ''}）`);
  }
  for (const a of parts.assets) {
    segs.push(`资产「${a.name}」${a.role ? `（${a.role}）` : ''}`);
  }
  const lang = parts.shotLanguage;
  if (lang) {
    const langBits = [lang.shot_size, lang.camera_position, lang.camera_angle, lang.camera_move, lang.composition, lang.subject_action, lang.lighting && `光照:${lang.lighting}`, lang.environment].filter(Boolean);
    if (langBits.length) segs.push(`镜头语言：${langBits.join('，')}`);
  }
  if (parts.style) segs.push(`整体风格：${parts.style}`);
  return segs.join('；');
}

// ---------- 能力实现 ----------

export interface GenImageParams {
  prompt: string;
  seed?: number;
  width?: number;
  height?: number;
  negativePrompt?: string;
  quality?: string;
  characters?: PromptParts['characters'];
  sceneVersion?: SceneVersion;
  camera?: { id?: string; name?: string; position: [number, number, number]; target: [number, number, number]; fov: number };
  shotSize?: string;
  timeOfDay?: string;
  lighting?: string;
  caption?: string;
  frameLabel?: string;
  provenanceTaskId?: string;
  provenancePrompt?: string;
  provenanceModelId?: string;
  provenanceParams?: Record<string, unknown>;
  styleTags?: string;
  /** 参考图（媒体库 ID）：图生图模式——尾帧由首帧派生，保证连续性（PRD FR-G2） */
  referenceImageMediaId?: string;
  /** 参考图（多张，媒体库 ID）：角色多视角标准图 + 表情，用于保持人物一致性 */
  referenceImageMediaIds?: string[];
  /** 参考图（直接给 data URL / base64），优先级高于 referenceImageMediaId */
  referenceImageDataUrl?: string;
  /** 临时参考图（视频抽帧等），不写入媒体库 */
  referenceImageDataUrls?: string[];
}

export const GEN_IMAGE_RUNTIME_VERSION = 'remote-openai-compatible-v5-multiref';

interface ImageGenerationResponse {
  data?: Array<{ url?: string; b64_json?: string; revised_prompt?: string }>;
}

/** 参考图解析结果 */
interface ResolvedReference {
  dataUrl?: string;
  base64?: string;
  mime?: string;
  filename?: string;
  mediaId?: string;
}

async function resolveReferenceImage(p: GenImageParams): Promise<ResolvedReference | undefined> {
  if (p.referenceImageDataUrl) {
    const parsed = parseDataUrl(p.referenceImageDataUrl);
    return { dataUrl: p.referenceImageDataUrl, base64: parsed.base64, mime: parsed.mime || 'image/png' };
  }
  if (p.referenceImageMediaId) {
    const media = getMedia(p.referenceImageMediaId);
    if (!media) throw new Error(`参考图媒体不存在: ${p.referenceImageMediaId}`);
    const bytes = await withMediaFile(media.storage_uri, (filePath) => fs.promises.readFile(filePath));
    const mime = media.mime || 'image/png';
    const base64 = bytes.toString('base64');
    return { dataUrl: `data:${mime};base64,${base64}`, base64, mime, filename: media.filename, mediaId: media.id };
  }
  return undefined;
}

/**
 * 解析多张参考图（角色多视角 + 表情）。
 * 顺序即优先级；缺失的媒体跳过而不是整体失败。
 */
async function resolveReferenceImages(p: GenImageParams): Promise<ResolvedReference[]> {
  const ids = [...new Set(p.referenceImageMediaIds ?? [])];
  const out: ResolvedReference[] = [];
  for (const id of ids) {
    const media = getMedia(id);
    if (!media || media.media_type !== 'image') continue;
    try {
      const bytes = await withMediaFile(media.storage_uri, (filePath) => fs.promises.readFile(filePath));
      const mime = media.mime || 'image/png';
      const base64 = bytes.toString('base64');
      out.push({ dataUrl: `data:${mime};base64,${base64}`, base64, mime, filename: media.filename, mediaId: media.id });
    } catch {
      // 单张参考图读取失败不影响整体生成
    }
  }
  for (const dataUrl of p.referenceImageDataUrls ?? []) {
    if (!dataUrl.startsWith('data:image/')) continue;
    const parsed = parseDataUrl(dataUrl);
    if (!parsed.base64) continue;
    out.push({ dataUrl, base64: parsed.base64, mime: parsed.mime || 'image/png' });
  }
  return out;
}

function resolveImageModel(preferredModelId?: string): {
  model: NonNullable<ReturnType<typeof routeModel>>;
  modelId: string;
  provider: NonNullable<ReturnType<typeof getProvider>>;
  apiKey: string;
} {
  const explicit = preferredModelId ? getModel(preferredModelId) : undefined;
  const model = (explicit && explicit.enabled && (explicit.capability === 'image_gen' || explicit.capability === 'image_edit'))
    ? explicit
    : routeModel('image_gen', preferredModelId);
  if (!model) throw new Error('未配置可用的生图模型，请在模型管理中配置 image_gen 模型');
  const provider = getProvider(model.provider_id);
  if (!provider || !provider.enabled) throw new Error(`生图模型 Provider 不可用：${model.display_name}`);
  if (provider.provider_type === 'mock') {
    throw new Error(`生图模型 Provider 暂不支持真实调用：${provider.provider_type}`);
  }
  const apiKey = decryptSecret(provider.encrypted_credential);
  if (!apiKey) throw new Error(`生图模型 Provider 未配置有效凭据：${provider.name}`);
  return { model, modelId: model.model_id, provider, apiKey };
}

async function requestRemoteImage(
  p: GenImageParams,
  model: NonNullable<ReturnType<typeof routeModel>>,
  provider: NonNullable<ReturnType<typeof getProvider>>,
  apiKey: string,
): Promise<{ bytes: Buffer; extension: string; revisedPrompt?: string; usedReference: boolean; mode: 'generations' | 'edits' | 'edits_fallback' }> {
  const base = (provider.base_url ?? '').replace(/\/$/, '');
  if (!base) throw new Error(`生图 Provider 未配置 base_url：${provider.name}`);
  const imgCfg = model.image_config ?? {};
  const modelId = model.model_id;
  const auth = resolveAuth(provider, apiKey);
  const requestedWidth = Math.min(4096, Math.max(256, p.width ?? 1024));
  const requestedHeight = Math.min(4096, Math.max(256, p.height ?? 1024));
  const reference = await resolveReferenceImage(p);
  const additionalReferences = await resolveReferenceImages({ ...p, referenceImageMediaId: undefined, referenceImageDataUrl: undefined });
  const references = [...(reference ? [reference] : []), ...additionalReferences];
  // 参考图数量受模型能力上限约束（limits.max_input_images），超出部分丢弃而不是报错
  const maxRefs = model.limits?.max_input_images ?? 0;
  const limited = maxRefs > 0 ? references.slice(0, maxRefs) : references;
  const opts = {
    model: modelId,
    prompt: p.prompt,
    width: requestedWidth,
    height: requestedHeight,
    quality: p.quality ?? imgCfg.default_quality,
    negativePrompt: p.negativePrompt,
    seed: p.seed,
    referenceImages: limited.map((r) => ({ dataUrl: r.dataUrl, base64: r.base64, mime: r.mime, filename: r.filename })),
  };

  // Gemini Image (:generateContent 返回 inlineData)
  if (model.api_protocol === 'google_gemini_image' || provider.provider_type === 'gemini') {
    const rawPath = imgCfg.generate_path || '/models/{model}:generateContent';
    const url = joinEndpointUrl(base, rawPath.replace('{model}', encodeURIComponent(modelId)), auth.queryParams);
    const parts: Array<Record<string, unknown>> = [{ text: p.prompt }];
    for (const r of limited) {
      if (r.base64) parts.push({ inlineData: { mimeType: r.mime || 'image/png', data: r.base64 } });
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.headers },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
      }),
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) {
      throw new Error(`Gemini 生图调用失败 HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string }; text?: string }> } }>;
    };
    const imgPart = json.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data);
    if (!imgPart?.inlineData?.data) throw new Error('Gemini 生图返回未包含图片数据');
    const mime = imgPart.inlineData.mimeType || 'image/png';
    const extension = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    return {
      bytes: Buffer.from(imgPart.inlineData.data, 'base64'),
      extension,
      usedReference: limited.length > 0,
      mode: limited.length > 0 ? 'edits' : 'generations',
    };
  }

  const genUrl = joinEndpointUrl(base, imgCfg.generate_path || '/images/generations', auth.queryParams);
  const editUrl = joinEndpointUrl(base, imgCfg.edit_path || '/images/edits', auth.queryParams);
  const refMode = imgCfg.reference_mode ?? 'auto';

  // 有参考图：按 reference_mode 或默认先走 /images/edits，404/405/501 时回退 /images/generations + image
  if (references.length) {
    if (refMode === 'json_data_url' || refMode === 'json_url') {
      const body = buildGenerationBodyWithReference(opts);
      if (imgCfg.response_format && imgCfg.response_format !== 'auto') body.response_format = imgCfg.response_format;
      const directRes = await fetch(genUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
      if (!directRes.ok) {
        const detail = (await directRes.text()).slice(0, 500);
        throw new Error(`图生图模型调用失败 HTTP ${directRes.status}: ${detail}`);
      }
      const json = (await directRes.json()) as ImageGenerationResponse;
      const parsed = await parseImageResponse(json);
      return { ...parsed, usedReference: true, mode: 'edits_fallback' };
    }

    const form = buildEditForm(opts);
    const res = await fetch(editUrl, {
      method: 'POST',
      headers: { ...auth.headers },
      body: form,
      signal: AbortSignal.timeout(180000),
    });
    if (res.ok) {
      const json = (await res.json()) as ImageGenerationResponse;
      const parsed = await parseImageResponse(json);
      return { ...parsed, usedReference: true, mode: 'edits' };
    }
    // 端点不存在/未实现（部分网关只实现 generations）：回退为 generations + image 参考图
    const status = res.status;
    if (refMode === 'multipart_edits' || (status !== 404 && status !== 405 && status !== 501)) {
      const detail = (await res.text()).slice(0, 500);
      throw new Error(`图生图模型调用失败 HTTP ${status}: ${detail}`);
    }
    console.warn(`[genImage] Provider 未提供 /images/edits（HTTP ${status}），回退为 /images/generations + image 参考图`);
    const fallback = await fetch(genUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.headers },
      body: JSON.stringify(buildGenerationBodyWithReference(opts)),
      signal: AbortSignal.timeout(180000),
    });
    if (!fallback.ok) {
      const detail = (await fallback.text()).slice(0, 500);
      throw new Error(`图生图模型调用失败 HTTP ${fallback.status}: ${detail}`);
    }
    const json = (await fallback.json()) as ImageGenerationResponse;
    const parsed = await parseImageResponse(json);
    return { ...parsed, usedReference: true, mode: 'edits_fallback' };
  }

  // 无参考图：标准文生图
  const genBody = buildGenerationBody(opts);
  if (imgCfg.response_format && imgCfg.response_format !== 'auto') genBody.response_format = imgCfg.response_format;
  const res = await fetch(genUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth.headers },
    body: JSON.stringify(genBody),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 500);
    throw new Error(`生图模型调用失败 HTTP ${res.status}: ${detail}`);
  }
  const json = (await res.json()) as ImageGenerationResponse;
  const parsed = await parseImageResponse(json);
  return { ...parsed, usedReference: false, mode: 'generations' };
}

/** 解析生图响应（b64 或 url 下载） */
async function parseImageResponse(json: ImageGenerationResponse): Promise<{ bytes: Buffer; extension: string; revisedPrompt?: string }> {
  const item = json.data?.[0];
  if (!item) throw new Error('生图模型返回为空');
  if (item.b64_json) return { bytes: Buffer.from(item.b64_json, 'base64'), extension: 'png', revisedPrompt: item.revised_prompt };
  if (item.url) {
    const imageRes = await fetch(item.url, { signal: AbortSignal.timeout(180000) });
    if (!imageRes.ok) throw new Error(`生图结果下载失败 HTTP ${imageRes.status}`);
    const contentType = imageRes.headers.get('content-type') ?? 'image/png';
    const extension = contentType.includes('jpeg') || contentType.includes('jpg') ? 'jpg' : contentType.includes('webp') ? 'webp' : 'png';
    return { bytes: Buffer.from(await imageRes.arrayBuffer()), extension, revisedPrompt: item.revised_prompt };
  }
  throw new Error('生图模型返回既无 b64_json 也无 url');
}

/** 通过已配置的真实 OpenAI-compatible Provider 生图；未配置时明确失败，不回退到 Mock。 */
export async function genImage(p: GenImageParams): Promise<{ media_id: string; seed: number; width: number; height: number }> {
  const seed = p.seed ?? (hashString(p.prompt + Date.now()) % 1000000);
  const { model, modelId, provider, apiKey } = resolveImageModel(p.provenanceModelId);
  const remote = await requestRemoteImage(p, model, provider, apiKey);
  const requestedWidth = Math.min(4096, Math.max(256, p.width ?? 1024));
  const requestedHeight = Math.min(4096, Math.max(256, p.height ?? 1024));
  const media = await saveMediaBuffer(defaultWorkspaceId(), `gen_image_${seed}.${remote.extension}`, remote.bytes, {
    width: requestedWidth,
    height: requestedHeight,
    provenance: {
      task_id: p.provenanceTaskId,
      scene_version_id: p.sceneVersion?.id,
      camera_id: p.camera?.id,
      prompt: p.provenancePrompt ?? p.prompt,
      model_id: model?.id,
      seed,
      params: {
        provider: provider.name,
        provider_type: provider.provider_type,
        model: modelId,
        width: requestedWidth,
        height: requestedHeight,
        revised_prompt: remote.revisedPrompt,
        image_to_image: remote.usedReference,
        image_to_image_mode: remote.mode,
        reference_image_media_id: p.referenceImageMediaId ?? null,
        reference_image_media_ids: p.referenceImageMediaIds ?? [],
        ...p.provenanceParams,
      },
    },
  });
  return { media_id: media.id, seed, width: media.width ?? requestedWidth, height: media.height ?? requestedHeight };
}
export interface GenVideoParams {
  prompt: string;
  motion?: string;
  /** 镜头语言（景别/机位/环境/光照/动作），供需要结构化提示词的模型使用 */
  shotLanguage?: Record<string, string | undefined>;
  /** 项目画幅（16:9 / 9:16 等），供适配器映射到接口参数 */
  aspectRatio?: string;
  negativePrompt?: string;
  duration?: number;
  fps?: number;
  width?: number;
  height?: number;
  seed?: number;
  baseImageMediaId?: string;
  /** 尾帧引导图（首尾帧模式）；未提供时仅按首帧 + 运动生成 */
  lastImageMediaId?: string;
  /** 身份参考图（角色多视角标准图 + 表情）：保持人物一致性，不占首/尾帧位 */
  identityReferenceMediaIds?: string[];
  /** 视频生视频（V2V）源视频媒体 ID */
  sourceVideoMediaId?: string;
  /** 视频生视频（V2V）参考视频媒体 ID 列表 */
  referenceVideoMediaIds?: string[];
  /** 外部视频平台素材组 ID */
  materialGroupId?: string;
  /** 外部视频平台素材 ID 列表 */
  materialIds?: string[];
  provenanceTaskId?: string;
  provenanceModelId?: string;
}

/**
 * 生视频（Mock：底图 + 相机运动帧序列 -> ffmpeg 合成 MP4）。
 * 时长严格遵循模型能力上限（limits.max_duration），超限时抛错而非静默截断
 * —— PRD《时长驱动的分镜生成》FR-H2 / FR-H3。
 */
export async function genVideo(p: GenVideoParams): Promise<{ media_id: string; seed: number; duration: number; fps: number; width: number; height: number }> {
  // 能力校验：解析视频模型 + 对齐时长档位 + 校验上限与帧能力
  const model = resolveVideoModel(p.provenanceModelId);
  const requested = Number(p.duration ?? 4);
  const aligned = alignDurationToModel(model, requested);
  assertVideoCapability(model, {
    durationSec: aligned.durationSec,
    needFirstFrame: !!p.baseImageMediaId,
    needLastFrame: !!p.lastImageMediaId,
  });
  if (aligned.adjusted) {
    console.warn(`[genVideo] ${model.display_name}: ${requested}s → ${aligned.durationSec}s（${aligned.reason ?? '模型档位对齐'}）`);
  }

  // 真实 Provider 适配（PRD FR-H5 / M5）：ComfyUI / OpenAI 兼容视频端点
  const provider = getProvider(model.provider_id);
  const effectiveFps = Math.min(24, Math.max(8, p.fps ?? 12));
  if (provider && provider.provider_type !== 'mock' && provider.base_url) {
    const { adapterForProvider } = await import('../providers/videoAdapter.js');
    const adapter = adapterForProvider(provider.provider_type, model, provider);
    if (adapter.kind !== 'mock') {
      const result = await adapter.generate({
        prompt: p.prompt,
        motion: p.motion,
        duration_sec: aligned.durationSec,
        fps: effectiveFps,
        width: p.width ?? 720,
        height: p.height ?? 408,
        first_frame_media_id: p.baseImageMediaId,
        last_frame_media_id: p.lastImageMediaId,
        // 身份参考图（角色多视角/表情）：保持人物一致性，按模型能力上限截断
      reference_image_media_ids: (p.identityReferenceMediaIds ?? []).slice(0, Math.max(0, (videoLimits(model).max_input_images ?? 2))),
        source_video_media_id: p.sourceVideoMediaId,
        reference_video_media_ids: p.referenceVideoMediaIds,
        material_group_id: p.materialGroupId,
        material_ids: p.materialIds,
        seed: p.seed,
        model_id: model.id,
        provider_id: provider.id,
        // 结构化提示词与画幅（供 grsai/minimax-h3 等需要精确控制的模型使用）
        shot_language: p.shotLanguage,
        aspect_ratio: p.aspectRatio,
        negative_prompt: p.negativePrompt,
      });
      return {
        media_id: result.media_id,
        seed: result.seed,
        duration: result.duration,
        fps: result.fps,
        width: result.width,
        height: result.height,
      };
    }
  }

  const fps = effectiveFps;
  const duration = aligned.durationSec;
  // libx264 yuv420p 要求偶数宽高
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const seed = p.seed ?? (hashString(p.prompt + p.motion + Date.now()) % 1000000);

  // 底图：上游首帧 或 程序化渲染
  let basePng: Buffer;
  let baseMedia: MediaAsset | undefined;
  if (p.baseImageMediaId) {
    const media = getMedia(p.baseImageMediaId);
    if (!media) throw new Error(`首帧媒体不存在: ${p.baseImageMediaId}`);
    baseMedia = media;
    basePng = await withMediaFile(media.storage_uri, (imagePath) => fs.promises.readFile(imagePath));
  } else {
    basePng = renderStoryboard({
      seed,
      width: even(p.width ?? 720),
      height: even(p.height ?? 408),
      caption: p.prompt,
      frameLabel: 'T2V',
    });
  }
  // 尾帧：首尾帧模式下末帧精确落在尾帧图上
  let lastPng: Buffer | undefined;
  if (p.lastImageMediaId) {
    const media = getMedia(p.lastImageMediaId);
    if (!media) throw new Error(`尾帧媒体不存在: ${p.lastImageMediaId}`);
    lastPng = await withMediaFile(media.storage_uri, (imagePath) => fs.promises.readFile(imagePath));
  }
  // 有首帧时跟随首帧图的实际尺寸，避免首尾帧被重采样导致画质损失
  // 尺寸以文件实际内容为准（存量媒体可能缺少 width/height 元数据）
  const baseSize = readPngSize(basePng);
  const width = even(p.width ?? baseSize?.width ?? baseMedia?.width ?? 720);
  const height = even(p.height ?? baseSize?.height ?? baseMedia?.height ?? 408);
  const frames = Math.min(600, Math.max(fps, Math.round(duration * fps)));
  const framesPng = renderVideoFrames({ seed, frames, width, height, motion: p.motion ?? '', base: basePng, target: lastPng });

  // 写帧文件
  const dir = path.join(TMP_DIR, `gen_${newId('f').slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  framesPng.forEach((buf, i) => fs.writeFileSync(path.join(dir, `frame_${String(i).padStart(4, '0')}.png`), buf));
  const outName = `gen_video_${seed}.mp4`;
  const outPath = path.join(dir, outName);
  await framesToVideo(dir, 'frame_%04d.png', fps, outPath);
  const media = await saveMediaFile(defaultWorkspaceId(), outName, outPath, {
    width,
    height,
    duration,
    fps,
    provenance: {
      task_id: p.provenanceTaskId,
      prompt: `${p.prompt}｜运动:${p.motion ?? ''}`,
      model_id: p.provenanceModelId ?? model.id,
      seed,
      params: {
        duration,
        fps,
        model_max_duration: videoLimits(model).max_duration,
        first_frame_media_id: p.baseImageMediaId ?? null,
        last_frame_media_id: p.lastImageMediaId ?? null,
        duration_aligned: aligned.adjusted,
      },
    },
  });
  // 清理临时目录
  try {
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    fs.rmdirSync(dir);
  } catch { /* ignore */ }
  return { media_id: media.id, seed, duration, fps, width, height };
}

export interface GenTtsParams {
  text: string;
  voice?: string;
  format?: string;
  voiceSeed?: number;
  speed?: number;
  provenanceTaskId?: string;
  provenanceModelId?: string;
}

/** TTS：若已配置真实声音模型则调用远程接口，否则使用内置 Mock WAV 离线合成 */
export async function genTts(p: GenTtsParams): Promise<{ media_id: string; duration: number }> {
  if (!p.text?.trim()) throw new Error('TTS 文本为空');
  const voiceSeed = p.voiceSeed ?? hashString(p.text) % 1000;
  const model = routeModel('tts', p.provenanceModelId);
  const provider = model ? getProvider(model.provider_id) : undefined;
  if (model && provider && provider.enabled && provider.provider_type !== 'mock' && provider.base_url) {
    const apiKey = decryptSecret(provider.encrypted_credential);
    const remote = await synthesizeRemoteSpeech(model, provider, apiKey, {
      text: p.text,
      voice: p.voice,
      speed: p.speed,
      format: p.format,
    });
    const approxDuration = Math.max(0.5, Math.round((p.text.length / 4.5) * 100) / 100);
    const media = await saveMediaBuffer(defaultWorkspaceId(), `tts_${voiceSeed}.${remote.extension}`, remote.bytes, {
      duration: approxDuration,
      provenance: {
        task_id: p.provenanceTaskId,
        prompt: p.text.slice(0, 200),
        model_id: model.id,
        seed: voiceSeed,
        params: {
          provider: provider.name,
          protocol: model.api_protocol ?? 'openai_audio',
          voice: p.voice ?? model.audio_config?.default_voice ?? null,
          format: remote.extension,
        },
      },
    });
    return { media_id: media.id, duration: approxDuration };
  }
  const wav = synthesizeTtsWav(p.text, voiceSeed, { speed: p.speed });
  const duration = (wav.length - 44) / 2 / 16000;
  const media = await saveMediaBuffer(defaultWorkspaceId(), `tts_${voiceSeed}.wav`, wav, {
    duration: Math.round(duration * 100) / 100,
    provenance: { task_id: p.provenanceTaskId, prompt: p.text.slice(0, 200), model_id: p.provenanceModelId, seed: voiceSeed },
  });
  return { media_id: media.id, duration: Math.round(duration * 100) / 100 };
}

/** 3D 单物件生成（Mock：输出简单 OBJ） */
export async function gen3dObject(name: string, seed?: number, provenanceTaskId?: string): Promise<{ media_id: string }> {
  const s = seed ?? hashString(name) % 100000;
  const rnd = mulberry32(s);
  const w = (0.6 + rnd()).toFixed(2);
  const h = (0.6 + rnd()).toFixed(2);
  const d = (0.6 + rnd()).toFixed(2);
  const obj = [
    '# Mock generated OBJ (占位白模物件，生产环境接 TRELLIS.2/TripoSR/Hunyuan3D)',
    `o ${name.replace(/\s+/g, '_')}`,
    `v -${w} 0 -${d}`, `v ${w} 0 -${d}`, `v ${w} ${h} -${d}`, `v -${w} ${h} -${d}`,
    `v -${w} 0 ${d}`, `v ${w} 0 ${d}`, `v ${w} ${h} ${d}`, `v -${w} ${h} ${d}`,
    'f 1 2 3 4', 'f 8 7 6 5', 'f 4 3 7 8', 'f 5 6 2 1', 'f 1 4 8 5', 'f 2 6 7 3',
  ].join('\n');
  const media = await saveMediaBuffer(defaultWorkspaceId(), `${name.slice(0, 12)}.obj`, Buffer.from(obj, 'utf-8'), {
    provenance: { task_id: provenanceTaskId, prompt: name, params: { seed: s } },
  });
  return { media_id: media.id };
}

/** 视频探测信息（用于转绘预检） */
export async function probeMediaVideo(mediaId: string): Promise<Awaited<ReturnType<typeof probeVideo>>> {
  const media = getMedia(mediaId);
  if (!media) throw new Error(`媒体不存在: ${mediaId}`);
  return withMediaFile(media.storage_uri, (filePath) => probeVideo(filePath));
}



