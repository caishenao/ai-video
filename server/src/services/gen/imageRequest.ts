/**
 * 生图请求体构造 —— 支持图生图（参考图）。
 *
 * PRD《时长驱动的分镜生成》§13.1 / FR-G2：
 * 尾帧应由首帧「派生」而非独立生成，才能保证人物/构图连续。
 * 两种请求形态：
 * 1. `/images/edits`（multipart/form-data）—— OpenAI 官方图生图契约；
 * 2. `/images/generations`（JSON，携带 `image` data URL）—— 部分兼容网关的做法。
 *
 * 本模块只做「请求体构造」，不含网络调用，便于单元测试。
 */

export interface ImageRequestOptions {
  model: string;
  prompt: string;
  width: number;
  height: number;
  quality?: string;
  negativePrompt?: string;
  seed?: number;
  /** 参考图（data URL 或裸 base64）——单张，兼容旧调用 */
  referenceImage?: { dataUrl?: string; base64?: string; mime?: string; filename?: string };
  /** 参考图（多张）——角色多视角一致性：正面/45°/侧面/全身 + 表情 */
  referenceImages?: Array<{ dataUrl?: string; base64?: string; mime?: string; filename?: string }>;
}

/** 生成图请求体（无参考图） */
export function buildGenerationBody(opts: ImageRequestOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    prompt: opts.prompt,
    n: 1,
    size: `${opts.width}x${opts.height}`,
  };
  if (opts.quality) body.quality = opts.quality;
  if (opts.negativePrompt) body.negative_prompt = opts.negativePrompt;
  if (opts.seed != null) body.seed = opts.seed;
  return body;
}

/**
 * 生成图请求体（含参考图时的 JSON 变体）。
 * 把参考图以 data URL 放进 `image` 字段，供只实现 `/images/generations` 的网关使用。
 * 多张参考图时 `image` 为数组（部分网关支持多图参考）。
 */
export function buildGenerationBodyWithReference(opts: ImageRequestOptions): Record<string, unknown> {
  const body = buildGenerationBody(opts);
  const refs = allReferences(opts);
  if (refs.length === 1) {
    const url = toReferenceDataUrl(refs[0]);
    if (url) body.image = url;
  } else if (refs.length > 1) {
    const urls = refs.map((r) => toReferenceDataUrl(r)).filter(Boolean);
    if (urls.length) body.image = urls;
  }
  return body;
}

/**
 * 图生图 multipart 表单（`/images/edits`）。
 * 字段：model / prompt / n / size / image（文件，可多张）/ [quality] / [negative_prompt] / [seed]
 */
export function buildEditForm(opts: ImageRequestOptions): FormData {
  const form = new FormData();
  form.append('model', opts.model);
  form.append('prompt', opts.prompt);
  form.append('n', '1');
  form.append('size', `${opts.width}x${opts.height}`);
  if (opts.quality) form.append('quality', opts.quality);
  if (opts.negativePrompt) form.append('negative_prompt', opts.negativePrompt);
  if (opts.seed != null) form.append('seed', String(opts.seed));
  for (const [i, ref] of allReferences(opts).entries()) {
    const mime = ref.mime ?? 'image/png';
    const filename = ref.filename ?? `reference-${i + 1}.png`;
    if (ref.base64) {
      form.append('image', new Blob([Buffer.from(ref.base64, 'base64')], { type: mime }), filename);
    } else if (ref.dataUrl) {
      const parsed = parseDataUrl(ref.dataUrl);
      form.append(
        'image',
        new Blob([Buffer.from(parsed.base64, 'base64')], { type: parsed.mime || mime }),
        filename,
      );
    }
  }
  return form;
}

/** 归一化：多张参考图优先，单张作为兜底 */
function allReferences(opts: ImageRequestOptions): NonNullable<ImageRequestOptions['referenceImages']> {
  const multi = opts.referenceImages ?? [];
  if (multi.length) return multi.filter((r) => r.dataUrl || r.base64);
  return opts.referenceImage ? [opts.referenceImage] : [];
}

/** 参考图归一化为 data URL */
export function toReferenceDataUrl(ref?: ImageRequestOptions['referenceImage']): string | undefined {
  if (!ref) return undefined;
  if (ref.dataUrl) return ref.dataUrl;
  if (ref.base64) return `data:${ref.mime ?? 'image/png'};base64,${ref.base64}`;
  return undefined;
}

/** 解析 data URL */
export function parseDataUrl(dataUrl: string): { mime: string; base64: string } {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
  if (!m) return { mime: '', base64: dataUrl };
  return { mime: m[1] ?? '', base64: m[3] ?? '' };
}

/** 是否包含参考图 */
export function hasReference(opts: ImageRequestOptions): boolean {
  return allReferences(opts).length > 0;
}
