/**
 * 模型注册中心：能力路由、凭证加解密、连通性测试。
 * 对应选型文档 §5.5「模型能力注册」：任务发起前验证能力，不静默丢弃参数。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DB_DIR } from '../../config.js';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type { CapabilityType, Id, ModelConfig, ModelProvider, Project } from '../../domain/types.js';
import { joinEndpointUrl, resolveAuth } from './auth.js';

// ---------- 凭证加密（AES-256-GCM，密钥存于数据目录，不入库不入日志） ----------

const SECRET_FILE = path.join(DB_DIR, '.credential.key');

function masterKey(): Buffer {
  if (!fs.existsSync(SECRET_FILE)) {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32), { mode: 0o600 });
  }
  return Buffer.from(fs.readFileSync(SECRET_FILE));
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc1.${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith('enc1.')) return null;
  try {
    const [, ivB64, tagB64, dataB64] = stored.split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf-8');
  } catch {
    return null;
  }
}

export function maskSecret(plain: string): string {
  if (plain.length <= 8) return '****';
  return `${plain.slice(0, 4)}****${plain.slice(-4)}`;
}

// ---------- 模型查询与能力路由 ----------

export function listProviders(): ModelProvider[] {
  return col<ModelProvider>('model_providers').all();
}

export function listModels(): ModelConfig[] {
  return col<ModelConfig>('model_configs').all();
}

export function getModel(modelId: string): ModelConfig | undefined {
  return col<ModelConfig>('model_configs').get(modelId);
}

function supportsCapability(model: ModelConfig, capability: string): boolean {
  return model.capability === capability || (capability === 'text' && model.capability === 'vision');
}

/** 按能力选择默认启用的模型（RoutingPolicy MVP：能力匹配 -> enabled -> 默认标记） */
export function routeModel(capability: CapabilityType, preferredModelId?: string): ModelConfig | null {
  const models = listModels().filter((m) => m.enabled && supportsCapability(m, capability));
  if (preferredModelId) {
    const hit = models.find((m) => m.id === preferredModelId);
    if (hit) return hit;
  }
  // 真实模型优先，避免内置 Mock 的历史 default 标记遮蔽已接入的 Provider。
  const realModels = models.filter((m) => getProvider(m.provider_id)?.provider_type !== 'mock');
  const candidates = realModels.length ? realModels : models;
  const exact = candidates.filter((m) => m.capability === capability);
  const defaults = exact.length ? exact : candidates;
  return defaults.find((m) => m.is_default) ?? defaults[0] ?? null;
}

/**
 * 项目级模型路由：显式指定 > 项目绑定（project.model_bindings）> 全局默认。
 * 绑定失效（模型不存在/停用/能力不匹配）时静默回退全局默认，不阻断生成。
 */
export function routeModelForProject(capability: CapabilityType, projectId?: Id | null, preferredModelId?: string): ModelConfig | null {
  if (preferredModelId) {
    const m = getModel(preferredModelId);
    if (m?.enabled && supportsCapability(m, capability)) return m;
  }
  const project = projectId ? col<Project>('projects').get(projectId) : undefined;
  const boundId = project?.model_bindings?.[capability];
  if (boundId) {
    const bound = getModel(boundId);
    if (bound?.enabled && supportsCapability(bound, capability)) return bound;
  }
  return routeModel(capability, preferredModelId);
}

/** 项目创建/更新时的模型绑定校验：模型必须存在、启用且能力匹配（显式拒绝而非静默修正） */
export function validateModelBindings(bindings: Partial<Record<CapabilityType, Id>> | undefined | null): void {
  if (!bindings) return;
  for (const [capability, modelId] of Object.entries(bindings)) {
    if (!modelId) continue;
    const m = getModel(modelId);
    if (!m) throw new Error(`绑定的模型 ${modelId} 不存在`);
    if (!m.enabled) throw new Error(`模型「${m.display_name}」已停用，不能绑定为项目的 ${capability} 模型`);
    if (!supportsCapability(m, capability)) {
      throw new Error(`模型「${m.display_name}」的能力是 ${m.capability}，不能绑定为项目的 ${capability} 模型`);
    }
  }
}

export function getProvider(providerId: string): ModelProvider | undefined {
  return col<ModelProvider>('model_providers').get(providerId);
}

type LlmCapability = Extract<CapabilityType, 'text' | 'vision'>;

async function resolveLLMForCapability(capability: LlmCapability, preferredModelId?: string, projectId?: Id | null): Promise<{
  adapter: import('../llm/adapter.js').LLMAdapter;
  model: ModelConfig;
  provider: ModelProvider;
}> {
  const { createLLMAdapter } = await import('../llm/adapter.js');
  const model = routeModelForProject(capability, projectId, preferredModelId);
  if (!model) {
    // 真实 Provider 未配置时继续允许对应的离线 LLM 工作流使用内置 Mock。
    const builtin = ensureBuiltinProviders();
    const mockModel = capability === 'vision' ? builtin.vision : builtin.mockText;
    const provider = getProvider(mockModel.provider_id)!;
    return { adapter: createLLMAdapter(provider, null, mockModel.model_id), model: mockModel, provider };
  }
  const provider = getProvider(model.provider_id)!;
  const apiKey = decryptSecret(provider.encrypted_credential);
  return { adapter: createLLMAdapter(provider, apiKey, model.model_id, model), model, provider };
}

/** 解析可处理文本输入的 LLM，接受纯文本或多模态模型。 */
export async function resolveLLM(preferredModelId?: string, projectId?: Id | null) {
  return resolveLLMForCapability('text', preferredModelId, projectId);
}

/** 解析多模态模型，用于包含图片输入的任务。 */
export async function resolveVisionLLM(preferredModelId?: string) {
  return resolveLLMForCapability('vision', preferredModelId);
}

// ==================== 视频能力上限（PRD《时长驱动的分镜生成》§0.1 决策 Q1） ====================
// 模型级 limits.max_duration 为硬上限；项目/剧本级配置只能收紧，不得放宽。

export interface VideoLimits {
  max_duration?: number;
  min_duration?: number;
  duration_step?: number;
  supported_durations?: number[];
  max_input_images?: number;
  fps?: number;
  max_resolution?: string;
  concurrency?: number;
}

export function videoLimits(model: ModelConfig): VideoLimits {
  return (model.limits ?? {}) as VideoLimits;
}

export function videoFlags(model: ModelConfig): Record<string, boolean | undefined> {
  return (model.feature_flags ?? {}) as Record<string, boolean | undefined>;
}

/**
 * 解析用于生成视频的模型（全局默认路由）。
 * 未登记最大输出时长的模型一律拒绝使用（不猜、不回落默认值），
 * 避免出现「静默截断到 10 秒」这类不可解释的行为。
 */
export function resolveVideoModel(preferredModelId?: string): ModelConfig {
  return resolveVideoModelForProject(undefined, preferredModelId);
}

/** 项目感知版视频模型解析：优先项目绑定的 video_gen 模型 */
export function resolveVideoModelForProject(projectId?: Id | null, preferredModelId?: string): ModelConfig {
  const model = routeModelForProject('video_gen', projectId, preferredModelId);
  if (!model) throw new Error('没有可用的视频生成模型，请在模型管理中启用 video_gen 能力');
  const max = videoLimits(model).max_duration;
  if (!max || max <= 0) {
    throw new Error(`视频模型「${model.display_name}」未登记最大输出时长，请在模型管理的能力参数中配置后使用`);
  }
  return model;
}

export interface VideoCapabilityRequest {
  durationSec: number;
  needFirstFrame?: boolean;
  needLastFrame?: boolean;
}

/**
 * 能力校验（不静默截断 / 不静默降级）。
 * 失败时抛出可执行的错误信息：指出越界数值、模型上限与建议动作。
 */
export function assertVideoCapability(model: ModelConfig, req: VideoCapabilityRequest): void {
  const limits = videoLimits(model);
  const flags = videoFlags(model);
  const max = limits.max_duration;
  const min = limits.min_duration ?? 1;
  if (!max || max <= 0) {
    throw new Error(`视频模型「${model.display_name}」未登记最大输出时长，请在模型管理的能力参数中配置后使用`);
  }
  if (req.durationSec > max + 1e-6) {
    const parts = Math.ceil(req.durationSec / max);
    throw new Error(
      `请求时长 ${req.durationSec.toFixed(1)}s 超过模型「${model.display_name}」单次上限 ${max}s —— 不静默截断。` +
      `请拆分为 ${parts} 个镜头（每段 ≤ ${max}s）或改用更长时长的模型`,
    );
  }
  if (req.durationSec < min - 1e-6) {
    throw new Error(`请求时长 ${req.durationSec.toFixed(1)}s 小于模型「${model.display_name}」最小输出时长 ${min}s`);
  }
  if (req.needFirstFrame && flags.first_frame === false) {
    throw new Error(`模型「${model.display_name}」未启用首帧引导能力，请改用文生视频或在模型管理中开启`);
  }
  // 尾帧为显式 opt-in 能力：未开启时上层走「尾帧独立生成」降级路径（PRD FR-G2 / 决策 Q5）
  if (req.needLastFrame && flags.last_frame !== true) {
    throw new Error(`模型「${model.display_name}」未启用尾帧引导能力`);
  }
}

export interface DurationAlignment {
  durationSec: number;
  adjusted: boolean;
  reason?: string;
}

/**
 * 把请求时长对齐到模型支持的档位。
 * - 支持 supported_durations 时：取不小于请求值的最小档位
 * - 否则按 duration_step 向上对齐（以 min_duration 为原点）
 * 对齐结果超过模型上限时抛错，绝不向下截断。
 */
export function alignDurationToModel(model: ModelConfig, durationSec: number): DurationAlignment {
  const limits = videoLimits(model);
  const max = limits.max_duration!;
  const min = limits.min_duration ?? 1;
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error('视频时长需要大于 0');
  let d = Math.max(min, durationSec);
  let reason: string | undefined;

  const supported = (limits.supported_durations ?? []).filter((v) => Number.isFinite(v) && v >= min && v <= max).sort((a, b) => a - b);
  if (limits.supported_durations?.length && !supported.length) {
    throw new Error(`模型「${model.display_name}」没有可用的时长档位`);
  }
  if (supported.length) {
    const hit = supported.find((v) => v >= d - 1e-6);
    if (!hit) {
      throw new Error(
        `模型「${model.display_name}」支持的时长档位为 ${supported.join(' / ')}s，${d}s 没有可用档位（上限 ${max}s）`,
      );
    }
    if (hit !== d) {
      reason = `已对齐到模型支持的时长档位 ${hit}s`;
      d = hit;
    }
  } else if (limits.duration_step && limits.duration_step > 0) {
    const step = limits.duration_step;
    const snapped = Number((min + Math.ceil((d - min) / step - 1e-9) * step).toFixed(6));
    if (Math.abs(snapped - d) > 1e-6) {
      reason = `已按模型时长步进 ${step}s 对齐到 ${snapped}s`;
    }
    d = snapped;
  }

  if (d > max + 1e-6) {
    const parts = Math.ceil(durationSec / max);
    throw new Error(
      `请求时长 ${durationSec}s 超过模型「${model.display_name}」单次上限 ${max}s —— 不静默截断。` +
      `请拆分为 ${parts} 个镜头（每段 ≤ ${max}s）或改用更长时长的模型`,
    );
  }
  if (d < min - 1e-6) d = min;
  return { durationSec: d, adjusted: Math.abs(d - durationSec) > 1e-6, reason };
}


/** 连通性测试（脱敏：永不返回密钥） */
export async function testProvider(provider: ModelProvider): Promise<{ ok: boolean; detail: string }> {
  if (provider.provider_type === 'mock') {
    return { ok: true, detail: 'Mock Provider 就绪（离线模拟，无需网络）' };
  }
  const base = (provider.base_url ?? '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false, detail: '未配置 base_url' };
  const apiKey = decryptSecret(provider.encrypted_credential);
  const auth = resolveAuth(provider, apiKey);

  // 不同类型供应商的探测路径
  let probePath = '/models';
  const extraHeaders: Record<string, string> = {};
  if (provider.provider_type === 'comfyui') {
    probePath = '/system_stats';
  } else if (provider.provider_type === 'anthropic') {
    probePath = '/models';
    extraHeaders['anthropic-version'] = '2023-06-01';
  } else if (provider.provider_type === 'gemini') {
    probePath = '/models';
  } else if (provider.provider_type === 'elevenlabs') {
    probePath = '/voices';
  } else if (provider.provider_type === 'grsai') {
    probePath = '';
  }

  try {
    const url = probePath ? joinEndpointUrl(base, probePath, auth.queryParams) : base;
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...extraHeaders, ...auth.headers },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as {
        data?: unknown[];
        models?: unknown[];
        voices?: unknown[];
      } | null;
      const count = json?.data?.length ?? json?.models?.length ?? json?.voices?.length;
      if (typeof count === 'number') {
        return { ok: true, detail: `连接成功，发现可用项 ${count} 个` };
      }
      return { ok: true, detail: `连接成功（HTTP ${res.status}）` };
    }
    // 部分私有/自定义视频或声音网关不开放 GET /models，但能连通并返回 404/405
    if ((provider.provider_type === 'grsai' || provider.provider_type === 'volcengine' || provider.provider_type === 'kling' || provider.provider_type === 'minimax' || provider.provider_type === 'custom') && (res.status === 404 || res.status === 405)) {
      return { ok: true, detail: `端点可达（HTTP ${res.status}，该网关未开放 /models 列表接口，可在具体模型中测试）` };
    }
    return { ok: false, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, detail: `连接失败: ${(e as Error).message.slice(0, 120)}` };
  }
}

/** 单模型级协议测试（LLM 真发一次最小对话验证协议与 responseId；其他能力校验端点与配置） */
export async function testModel(model: ModelConfig): Promise<{ ok: boolean; detail: string; response_id?: string }> {
  const provider = getProvider(model.provider_id);
  if (!provider) return { ok: false, detail: '关联的供应商不存在' };
  if (provider.provider_type === 'mock') {
    return { ok: true, detail: `Mock 模型「${model.display_name}」就绪` };
  }
  if (!provider.base_url) {
    return { ok: false, detail: `供应商「${provider.name}」未配置 base_url` };
  }
  const apiKey = decryptSecret(provider.encrypted_credential);

  if (model.capability === 'text' || model.capability === 'vision') {
    try {
      const { createLLMAdapter, resolveLlmProtocol } = await import('../llm/adapter.js');
      const protocol = resolveLlmProtocol(provider, model);
      const adapter = createLLMAdapter(provider, apiKey, model.model_id, model);
      const result = adapter.chatWithMeta
        ? await adapter.chatWithMeta('You are a connectivity probe.', 'Reply with OK only.', { maxTokens: 16, temperature: 0 })
        : { text: await adapter.chatText('You are a connectivity probe.', 'Reply with OK only.', { maxTokens: 16, temperature: 0 }) };
      const preview = result.text.trim().slice(0, 60) || '(空响应)';
      const actualProtocol = result.protocol ?? protocol;
      const fallbackNote = actualProtocol === protocol ? '' : `（已从 ${protocol} 回退）`;
      return {
        ok: true,
        response_id: result.responseId,
        detail: result.responseId
          ? `协议 ${actualProtocol} 调用成功${fallbackNote}，responseId=${result.responseId}，回复：${preview}`
          : `协议 ${actualProtocol} 调用成功${fallbackNote}，回复：${preview}`,
      };
    } catch (e) {
      return { ok: false, detail: (e as Error).message.slice(0, 240) };
    }
  }

  // 图片 / 视频 / 声音模型：先测供应商可达性 + 输出配置校验摘要
  const provRes = await testProvider(provider);
  const summary: string[] = [];
  if (model.capability === 'video_gen' || model.capability === 'video_repaint') {
    const maxDur = model.limits?.max_duration;
    if (maxDur) summary.push(`最长 ${maxDur}s`);
    const mat = model.video_config?.material_api;
    if (mat?.enabled) {
      const gCount = Object.values(mat.group_endpoints ?? {}).filter((e) => e?.path).length;
      const mCount = Object.values(mat.material_endpoints ?? {}).filter((e) => e?.path).length;
      summary.push(`素材组接口 ${gCount} 个 / 素材接口 ${mCount} 个`);
    }
  } else if (model.capability === 'image_gen' || model.capability === 'image_edit') {
    summary.push(`生图路径 ${model.image_config?.generate_path || '/images/generations'}`);
    if (model.image_config?.edit_path) summary.push(`编辑路径 ${model.image_config.edit_path}`);
  } else if (model.capability === 'tts' || model.capability === 'voice_conversion' || model.capability === 'asr') {
    summary.push(`语音路径 ${model.audio_config?.speech_path || '/audio/speech'}`);
    if (model.audio_config?.default_voice) summary.push(`默认音色 ${model.audio_config.default_voice}`);
  }

  return {
    ok: provRes.ok,
    detail: summary.length ? `${provRes.detail}｜${summary.join('，')}` : provRes.detail,
  };
}

// ---------- 内置 Provider / Model 初始化 ----------

/** 内置 Mock 模型的能力登记（与实现行为保持一致：能力驱动路由必须与真实行为一致） */
const BUILTIN_LIMITS: Record<string, ModelConfig['limits']> = {
  text: { concurrency: 4 },
  vision: { concurrency: 2 },
  image_gen: { max_images: 1, max_input_images: 2, concurrency: 2 },
  // Mock 视频引擎：单次上限 10s、最小 1s、步进 1s（任意时长）、支持首尾帧
  video_gen: {
    max_duration: 10,
    min_duration: 1,
    duration_step: 1,
    max_input_images: 2,
    fps: 24,
    max_resolution: '1080p',
    concurrency: 2,
  },
  tts: { max_duration: 60, concurrency: 2 },
};

const BUILTIN_FLAGS: Record<string, ModelConfig['feature_flags']> = {
  text: { seed: false },
  vision: {},
  image_gen: { reference_image: true, seed: true, negative_prompt: true },
  video_gen: { reference_image: true, first_frame: true, last_frame: true, seed: true },
  tts: { seed: false },
};

export function ensureBuiltinProviders(): { mockText: ModelConfig; image: ModelConfig; video: ModelConfig; tts: ModelConfig; vision: ModelConfig } {
  let mock = listProviders().find((p) => p.provider_type === 'mock');
  if (!mock) {
    mock = col<ModelProvider>('model_providers').insert({
      id: newId('prov'),
      created_at: nowIso(),
      updated_at: nowIso(),
      name: '内置 Mock 推理引擎',
      provider_type: 'mock',
      enabled: true,
      notes: '离线演示用：程序化生成图像/视频/音频，无需 GPU 与网络。生产环境由 ComfyUI/vLLM 等真实 Provider 替换。',
    });
  }
  const existing = listModels();
  const findOrInsert = (cap: CapabilityType, modelId: string, displayName: string, flags: Record<string, boolean>, isDefault = false): ModelConfig => {
    const hit = existing.find((m) => m.provider_id === mock!.id && m.model_id === modelId);
    const limits = BUILTIN_LIMITS[cap] ?? {};
    const mergedFlags = { ...(BUILTIN_FLAGS[cap] ?? {}), ...flags };
    if (hit) {
      // 能力开关与实现强绑定：必须与真实行为一致，强制同步
      if (JSON.stringify(hit.feature_flags ?? {}) !== JSON.stringify(mergedFlags)) {
        col<ModelConfig>('model_configs').update(hit.id, { feature_flags: mergedFlags });
      }
      // 能力上限由管理员配置：保留用户已登记的值，仅补齐缺失字段（内置值兜底）
      const curLimits = (hit.limits ?? {}) as ModelConfig['limits'];
      const mergedLimits = { ...limits, ...curLimits } as ModelConfig['limits'];
      if (JSON.stringify(curLimits) !== JSON.stringify(mergedLimits)) {
        col<ModelConfig>('model_configs').update(hit.id, { limits: mergedLimits });
      }
      return col<ModelConfig>('model_configs').get(hit.id)!;
    }
    return col<ModelConfig>('model_configs').insert({
      id: newId('mconf'),
      created_at: nowIso(),
      updated_at: nowIso(),
      provider_id: mock!.id,
      name: displayName,
      model_id: modelId,
      display_name: displayName,
      capability: cap,
      enabled: true,
      feature_flags: mergedFlags,
      limits: limits as ModelConfig['limits'],
      license_profile: { code_license: 'MIT(演示实现)', weight_license: 'N/A(Mock)', commercial_ok: true, notes: '程序化生成占位内容' },
      cost_profile: { unit: 'call', price: 0.02, currency: 'CNY' },
      is_default: isDefault,
    });
  };
  return {
    mockText: findOrInsert('text', 'mock-llm-v1', 'Mock 文本模型', { seed: false }, true),
    vision: findOrInsert('vision', 'mock-vision-v1', 'Mock 视觉理解', {}, false),
    image: findOrInsert('image_gen', 'mock-image-v1', 'Mock 生图引擎', { reference_image: true, seed: true, negative_prompt: true }, true),
    video: findOrInsert('video_gen', 'mock-video-v1', 'Mock 视频引擎', { reference_image: true, first_frame: true, last_frame: true, seed: true }, true),
    tts: findOrInsert('tts', 'mock-tts-v1', 'Mock TTS', { seed: false }, true),
  };
}
