/**
 * LLM Provider Adapter —— 统一接口，屏蔽不同协议差异。
 * 支持四大真实协议 + 离线 Mock：
 * - openai_chat：OpenAI Chat Completions (/chat/completions)
 * - openai_responses：OpenAI Responses API (/responses，支持 responseId / previous_response_id 上下文链)
 * - anthropic_claude：Anthropic Claude Messages (/messages)
 * - google_gemini：Google Gemini (:generateContent)
 * - MockLLM：离线规则引擎，保证无外部依赖时全流程可用
 */
import type { ModelApiProtocol, ModelConfig, ModelProvider, SceneObjectType, SceneOperation } from '../../domain/types.js';
import { joinEndpointUrl, resolveAuth } from '../models/auth.js';

/** 多模态输入：图片以 data URL 形式随消息一起发送 */
export interface VisionInput {
  /** 图片 data URL（data:image/png;base64,...）或公网 URL */
  url: string;
  /** 可选说明 */
  caption?: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  /** OpenAI Responses API：传入上次响应 ID 续接上下文 */
  previousResponseId?: string;
}

export interface ChatResponseResult {
  text: string;
  responseId?: string;
  protocol?: ModelApiProtocol;
}

export interface LLMAdapter {
  readonly kind: 'mock' | 'openai_compatible' | 'openai_responses' | 'anthropic_claude' | 'google_gemini';
  readonly modelId: string;
  /** 最近一次调用返回的 responseId（仅 openai_responses 协议有值） */
  lastResponseId?: string;
  chatText(system: string, user: string, opts?: ChatOptions): Promise<string>;
  chatJSON<T>(system: string, user: string, opts?: ChatOptions): Promise<T>;
  /** 带 responseId 返回值的文本调用（用于 Responses API 链式多轮上下文） */
  chatWithMeta?(system: string, user: string, opts?: ChatOptions): Promise<ChatResponseResult>;
  /** 带图片的对话（视觉理解）。未实现视觉的模型会返回明确的"无法查看图像"说明。 */
  chatVisionText?(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<string>;
  /** 带图片的 JSON 对话（视觉理解） */
  chatVisionJSON?<T>(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<T>;
}

interface ProviderCreds {
  provider: ModelProvider;
  apiKey: string | null;
}

/** 根据模型配置或供应商类型推断 LLM 协议 */
export function resolveLlmProtocol(provider: ModelProvider, modelConfig?: ModelConfig): ModelApiProtocol {
  if (modelConfig?.api_protocol) return modelConfig.api_protocol;
  if (provider.provider_type === 'mock') return 'mock';
  if (provider.provider_type === 'openai_responses') return 'openai_responses';
  if (provider.provider_type === 'anthropic') return 'anthropic_claude';
  if (provider.provider_type === 'gemini') return 'google_gemini';
  return 'openai_chat';
}

export function createLLMAdapter(
  provider: ModelProvider,
  apiKey: string | null,
  modelId: string,
  modelConfig?: ModelConfig,
): LLMAdapter {
  if (provider.provider_type === 'mock') {
    return new MockLLM(modelId);
  }
  const protocol = resolveLlmProtocol(provider, modelConfig);
  if (protocol === 'openai_responses') {
    return new OpenAIResponsesLLM(provider, apiKey, modelId, modelConfig);
  }
  if (protocol === 'anthropic_claude') {
    return new AnthropicClaudeLLM(provider, apiKey, modelId, modelConfig);
  }
  if (protocol === 'google_gemini') {
    return new GoogleGeminiLLM(provider, apiKey, modelId, modelConfig);
  }
  if (
    provider.provider_type === 'openai_compatible' ||
    provider.provider_type === 'vllm' ||
    provider.provider_type === 'ollama' ||
    provider.provider_type === 'volcengine' ||
    provider.provider_type === 'custom' ||
    protocol === 'openai_chat'
  ) {
    return new OpenAICompatibleLLM(provider, apiKey, modelId, modelConfig);
  }
  return new MockLLM(modelId);
}

export function getProviderCreds(p: ModelProvider): ProviderCreds {
  return { provider: p, apiKey: null }; // 凭证由 modelRegistry 解密后传入
}

function parseDataUrlInline(url: string): { mime: string; base64: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
  if (!m) return null;
  return { mime: m[1] || 'image/png', base64: m[2] };
}

// ================= Mock LLM =================

export class MockLLM implements LLMAdapter {
  readonly kind = 'mock' as const;
  constructor(readonly modelId: string) {}

  async chatText(system: string, user: string): Promise<string> {
    return `[MockLLM:${this.modelId}] 已理解需求：${user.slice(0, 120)}。当前为离线 Mock 模型，请在"模型管理"中配置真实 LLM 供应商。`;
  }

  async chatWithMeta(system: string, user: string): Promise<ChatResponseResult> {
    return { text: await this.chatText(system, user) };
  }

  async chatJSON<T>(system: string, user: string, _opts?: ChatOptions): Promise<T> {
    if (system.includes('SCREENPLAY_DESCRIPTION_SCHEMA')) return mockScreenplayDraft(user, 'description') as T;
    if (system.includes('SCREENPLAY_DRAFT_SCHEMA')) return mockScreenplayDraft(user, 'body') as T;
    if (system.includes('SCREENPLAY_SHOTS_SCHEMA')) return mockScreenplayShots(user) as T;
    // 按任务类别路由到内置结构化生成器
    const s = `${system}\n${user}`;
    if (s.includes('SCENE_OPERATION_SCHEMA')) return mockSceneOperations(user) as unknown as T;
    if (s.includes('SCRIPT_SCHEMA')) return mockScriptGeneration(user) as unknown as T;
    if (s.includes('SHOTLIST_SCHEMA')) return mockShotList(user) as unknown as T;
    if (s.includes('EXTRACT_SCHEMA')) return mockElementExtraction(user) as unknown as T;
    if (s.includes('IDENTITY_SCHEMA')) return mockIdentityProfile(1) as unknown as T;
    if (s.includes('DESCRIPTION_SCHEMA')) return mockDescriptionDraft(user) as unknown as T;
    throw new Error(`MockLLM 不支持的 Schema: ${system.slice(0, 60)}`);
  }

  /** Mock 视觉理解：按素材数量给出可用的占位识别结果（保证离线链路可跑通） */
  async chatVisionText(system: string, user: string, images: VisionInput[]): Promise<string> {
    return `[MockLLM:${this.modelId}] 已接收 ${images.length} 张图像素材，但当前为离线 Mock 模型，无法真正解析画面内容。请在"模型管理"中配置支持视觉的模型。`;
  }

  async chatVisionJSON<T>(system: string, user: string, images: VisionInput[]): Promise<T> {
    const s = `${system}\n${user}`;
    if (s.includes('IDENTITY_SCHEMA')) return mockIdentityProfile(images.length) as unknown as T;
    if (s.includes('DESCRIPTION_SCHEMA')) return mockDescriptionDraft(user) as unknown as T;
    return mockIdentityProfile(images.length) as unknown as T;
  }
}

// ================= 1. OpenAI Chat Completions (/chat/completions) =================

export class OpenAICompatibleLLM implements LLMAdapter {
  readonly kind = 'openai_compatible' as const;
  constructor(
    private provider: ModelProvider,
    private apiKey: string | null,
    readonly modelId: string,
    private modelConfig?: ModelConfig,
  ) {}

  private buildRequest(): { url: string; headers: Record<string, string> } {
    const base = this.provider.base_url || 'https://api.openai.com/v1';
    const path = this.modelConfig?.llm_config?.endpoint_path || '/chat/completions';
    const auth = resolveAuth(this.provider, this.apiKey, this.modelConfig?.llm_config?.auth_mode);
    return {
      url: joinEndpointUrl(base, path, auth.queryParams),
      headers: { 'Content-Type': 'application/json', ...auth.headers },
    };
  }

  async chatText(system: string, user: string, opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.modelId,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: opts?.temperature ?? cfg?.default_temperature ?? 0.7,
        max_tokens: opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens ?? 4096,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`LLM 调用失败 HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return json.choices?.[0]?.message?.content ?? '';
  }

  async chatWithMeta(system: string, user: string, opts?: ChatOptions): Promise<ChatResponseResult> {
    return { text: await this.chatText(system, user, opts), protocol: 'openai_chat' };
  }

  async chatJSON<T>(system: string, user: string, opts?: ChatOptions): Promise<T> {
    const text = await this.chatText(system, user, opts);
    return extractJson<T>(text);
  }

  /** 多模态对话：图片以 image_url 内容块随消息发送（OpenAI 兼容视觉模型契约） */
  async chatVisionText(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: user }];
    for (const img of images) {
      // 注意：不要插入空 text block——部分网关会因此丢弃后续的 image_url
      if (img.caption) content.push({ type: 'text', text: img.caption });
      content.push({ type: 'image_url', image_url: { url: img.url } });
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.modelId,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
        temperature: opts?.temperature ?? cfg?.default_temperature ?? 0.4,
        max_tokens: opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens ?? 4096,
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`视觉理解调用失败 HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const out = json.choices?.[0]?.message?.content ?? '';
    console.log(`[llm] 视觉理解完成：模型=${this.modelId} 图片=${images.length} 输出长度=${out.length}`);
    return out;
  }

  async chatVisionJSON<T>(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<T> {
    const text = await this.chatVisionText(system, user, images, opts);
    return extractJson<T>(text);
  }
}

// ================= 2. OpenAI Responses API (/responses，支持 responseId) =================

interface OpenAIResponsesPayload {
  id?: string;
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
}

/** 从 OpenAI Responses API 返回中提取纯文本（兼容 output_text 与 output[].content[]） */
export function extractResponsesText(json: OpenAIResponsesPayload): string {
  if (typeof json.output_text === 'string' && json.output_text.length > 0) {
    return json.output_text;
  }
  const chunks: string[] = [];
  for (const item of json.output ?? []) {
    for (const block of item.content ?? []) {
      if (typeof block.text === 'string') chunks.push(block.text);
    }
  }
  return chunks.join('');
}

function isGenericUpstreamError(status: number, body: string): boolean {
  if (status !== 400) return false;
  try {
    const payload = JSON.parse(body) as { error?: { type?: unknown } };
    return payload.error?.type === 'upstream_error';
  } catch {
    return false;
  }
}

export class OpenAIResponsesLLM implements LLMAdapter {
  readonly kind = 'openai_responses' as const;
  lastResponseId?: string;

  constructor(
    private provider: ModelProvider,
    private apiKey: string | null,
    readonly modelId: string,
    private modelConfig?: ModelConfig,
  ) {}

  private buildRequest(): { url: string; headers: Record<string, string> } {
    const base = this.provider.base_url || 'https://api.openai.com/v1';
    const path = this.modelConfig?.llm_config?.endpoint_path || '/responses';
    const auth = resolveAuth(this.provider, this.apiKey, this.modelConfig?.llm_config?.auth_mode);
    return {
      url: joinEndpointUrl(base, path, auth.queryParams),
      headers: { 'Content-Type': 'application/json', ...auth.headers },
    };
  }

  private buildBody(system: string, input: unknown, opts?: ChatOptions): Record<string, unknown> {
    const cfg = this.modelConfig?.llm_config;
    const body: Record<string, unknown> = {
      model: this.modelId,
      input,
    };
    if (system) body.instructions = system;
    const maxTokens = opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens;
    if (maxTokens) body.max_output_tokens = maxTokens;
    const temp = opts?.temperature ?? cfg?.default_temperature;
    if (typeof temp === 'number' && !cfg?.reasoning_effort) body.temperature = temp;
    if (cfg?.reasoning_effort) body.reasoning = { effort: cfg.reasoning_effort };
    if (typeof cfg?.store_response === 'boolean') body.store = cfg.store_response;
    const prevId = opts?.previousResponseId ?? (cfg?.use_response_id ? this.lastResponseId : undefined);
    if (prevId) body.previous_response_id = prevId;
    return body;
  }

  private createChatFallback(): OpenAICompatibleLLM {
    const modelConfig = this.modelConfig
      ? {
          ...this.modelConfig,
          api_protocol: 'openai_chat' as const,
          llm_config: {
            ...this.modelConfig.llm_config,
            endpoint_path: '/chat/completions',
            use_response_id: false,
            store_response: false,
            reasoning_effort: undefined,
          },
        }
      : undefined;
    return new OpenAICompatibleLLM(this.provider, this.apiKey, this.modelId, modelConfig);
  }

  private async runChatFallback(call: (adapter: OpenAICompatibleLLM) => Promise<string>, responseBody: string): Promise<string> {
    console.warn(`[llm] Responses API returned upstream_error for ${this.modelId}, retrying with Chat Completions`);
    try {
      return await call(this.createChatFallback());
    } catch (error) {
      throw new Error(
        `OpenAI Responses 调用失败 HTTP 400: ${responseBody.slice(0, 300)}；` +
        `Chat Completions 兼容回退失败: ${(error as Error).message.slice(0, 300)}`,
      );
    }
  }

  async chatWithMeta(system: string, user: string, opts?: ChatOptions): Promise<ChatResponseResult> {
    const { url, headers } = this.buildRequest();
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(this.buildBody(system, user, opts)),
    });
    if (!res.ok) {
      const body = await res.text();
      if (this.provider.provider_type === 'openai_compatible' && isGenericUpstreamError(res.status, body)) {
        this.lastResponseId = undefined;
        const text = await this.runChatFallback(
          (adapter) => adapter.chatText(system, user, opts),
          body,
        );
        return { text, protocol: 'openai_chat' };
      }
      throw new Error(`OpenAI Responses 调用失败 HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as OpenAIResponsesPayload;
    if (json.id) this.lastResponseId = json.id;
    return { text: extractResponsesText(json), responseId: json.id, protocol: 'openai_responses' };
  }

  async chatText(system: string, user: string, opts?: ChatOptions): Promise<string> {
    const r = await this.chatWithMeta(system, user, opts);
    return r.text;
  }

  async chatJSON<T>(system: string, user: string, opts?: ChatOptions): Promise<T> {
    const text = await this.chatText(system, user, opts);
    return extractJson<T>(text);
  }

  async chatVisionText(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const content: Array<Record<string, unknown>> = [{ type: 'input_text', text: user }];
    for (const img of images) {
      if (img.caption) content.push({ type: 'input_text', text: img.caption });
      content.push({ type: 'input_image', image_url: img.url });
    }
    const input = [{ role: 'user', content }];
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(this.buildBody(system, input, opts)),
    });
    if (!res.ok) {
      const body = await res.text();
      if (this.provider.provider_type === 'openai_compatible' && isGenericUpstreamError(res.status, body)) {
        this.lastResponseId = undefined;
        const text = await this.runChatFallback(
          (adapter) => adapter.chatVisionText(system, user, images, opts),
          body,
        );
        return text;
      }
      throw new Error(`Responses 视觉调用失败 HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const json = (await res.json()) as OpenAIResponsesPayload;
    if (json.id) this.lastResponseId = json.id;
    return extractResponsesText(json);
  }

  async chatVisionJSON<T>(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<T> {
    const text = await this.chatVisionText(system, user, images, opts);
    return extractJson<T>(text);
  }
}

// ================= 3. Anthropic Claude Messages (/messages) =================

export class AnthropicClaudeLLM implements LLMAdapter {
  readonly kind = 'anthropic_claude' as const;
  constructor(
    private provider: ModelProvider,
    private apiKey: string | null,
    readonly modelId: string,
    private modelConfig?: ModelConfig,
  ) {}

  private buildRequest(): { url: string; headers: Record<string, string> } {
    const base = this.provider.base_url || 'https://api.anthropic.com/v1';
    const path = this.modelConfig?.llm_config?.endpoint_path || '/messages';
    const authMode = this.modelConfig?.llm_config?.auth_mode && this.modelConfig.llm_config.auth_mode !== 'inherit'
      ? this.modelConfig.llm_config.auth_mode
      : (this.provider.auth_config?.mode ?? 'x-api-key');
    const auth = resolveAuth(this.provider, this.apiKey, authMode);
    return {
      url: joinEndpointUrl(base, path, auth.queryParams),
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': this.modelConfig?.llm_config?.anthropic_version || '2023-06-01',
        ...auth.headers,
      },
    };
  }

  async chatText(system: string, user: string, opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const body: Record<string, unknown> = {
      model: this.modelId,
      max_tokens: opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens ?? 4096,
      messages: [{ role: 'user', content: user }],
    };
    if (system) body.system = system;
    const temp = opts?.temperature ?? cfg?.default_temperature;
    if (typeof temp === 'number') body.temperature = temp;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Claude 调用失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (json.content ?? []).filter((c) => c.type === 'text' || typeof c.text === 'string').map((c) => c.text ?? '').join('');
  }

  async chatWithMeta(system: string, user: string, opts?: ChatOptions): Promise<ChatResponseResult> {
    return { text: await this.chatText(system, user, opts) };
  }

  async chatJSON<T>(system: string, user: string, opts?: ChatOptions): Promise<T> {
    const text = await this.chatText(system, user, opts);
    return extractJson<T>(text);
  }

  async chatVisionText(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const blocks: Array<Record<string, unknown>> = [];
    for (const img of images) {
      const inline = parseDataUrlInline(img.url);
      if (inline) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: inline.mime, data: inline.base64 } });
      } else {
        blocks.push({ type: 'image', source: { type: 'url', url: img.url } });
      }
      if (img.caption) blocks.push({ type: 'text', text: img.caption });
    }
    blocks.push({ type: 'text', text: user });

    const body: Record<string, unknown> = {
      model: this.modelId,
      max_tokens: opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens ?? 4096,
      messages: [{ role: 'user', content: blocks }],
    };
    if (system) body.system = system;
    const temp = opts?.temperature ?? cfg?.default_temperature;
    if (typeof temp === 'number') body.temperature = temp;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Claude 视觉调用失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (json.content ?? []).filter((c) => c.type === 'text' || typeof c.text === 'string').map((c) => c.text ?? '').join('');
  }

  async chatVisionJSON<T>(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<T> {
    const text = await this.chatVisionText(system, user, images, opts);
    return extractJson<T>(text);
  }
}

// ================= 4. Google Gemini (:generateContent) =================

export class GoogleGeminiLLM implements LLMAdapter {
  readonly kind = 'google_gemini' as const;
  constructor(
    private provider: ModelProvider,
    private apiKey: string | null,
    readonly modelId: string,
    private modelConfig?: ModelConfig,
  ) {}

  private buildRequest(): { url: string; headers: Record<string, string> } {
    const base = this.provider.base_url || 'https://generativelanguage.googleapis.com/v1beta';
    const rawPath = this.modelConfig?.llm_config?.endpoint_path || '/models/{model}:generateContent';
    const path = rawPath.replace('{model}', encodeURIComponent(this.modelId));
    const authMode = this.modelConfig?.llm_config?.auth_mode && this.modelConfig.llm_config.auth_mode !== 'inherit'
      ? this.modelConfig.llm_config.auth_mode
      : (this.provider.auth_config?.mode ?? 'x-goog-api-key');
    const auth = resolveAuth(this.provider, this.apiKey, authMode);
    return {
      url: joinEndpointUrl(base, path, auth.queryParams),
      headers: { 'Content-Type': 'application/json', ...auth.headers },
    };
  }

  private extractText(json: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }): string {
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    return parts.map((p) => p.text ?? '').join('');
  }

  async chatText(system: string, user: string, opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const generationConfig: Record<string, unknown> = {};
    const temp = opts?.temperature ?? cfg?.default_temperature;
    if (typeof temp === 'number') generationConfig.temperature = temp;
    const maxTokens = opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens;
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;

    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: user }] }],
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Gemini 调用失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return this.extractText(json);
  }

  async chatWithMeta(system: string, user: string, opts?: ChatOptions): Promise<ChatResponseResult> {
    return { text: await this.chatText(system, user, opts) };
  }

  async chatJSON<T>(system: string, user: string, opts?: ChatOptions): Promise<T> {
    const text = await this.chatText(system, user, opts);
    return extractJson<T>(text);
  }

  async chatVisionText(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<string> {
    const { url, headers } = this.buildRequest();
    const cfg = this.modelConfig?.llm_config;
    const parts: Array<Record<string, unknown>> = [{ text: user }];
    for (const img of images) {
      if (img.caption) parts.push({ text: img.caption });
      const inline = parseDataUrlInline(img.url);
      if (inline) {
        parts.push({ inlineData: { mimeType: inline.mime, data: inline.base64 } });
      } else {
        parts.push({ fileData: { mimeType: 'image/png', fileUri: img.url } });
      }
    }
    const generationConfig: Record<string, unknown> = {};
    const temp = opts?.temperature ?? cfg?.default_temperature;
    if (typeof temp === 'number') generationConfig.temperature = temp;
    const maxTokens = opts?.maxTokens ?? cfg?.default_max_tokens ?? this.modelConfig?.limits?.max_tokens;
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;

    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts }],
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Gemini 视觉调用失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return this.extractText(json);
  }

  async chatVisionJSON<T>(system: string, user: string, images: VisionInput[], opts?: ChatOptions): Promise<T> {
    const text = await this.chatVisionText(system, user, images, opts);
    return extractJson<T>(text);
  }
}

/** 从模型输出中提取 JSON（容忍代码块包裹） */
export function extractJson<T>(text: string): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.search(/[[{]/);
  if (start < 0) throw new Error('模型输出中未找到 JSON');
  const openChar = candidate[start];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return JSON.parse(candidate.slice(start, i + 1)) as T;
    }
  }
  throw new Error('JSON 解析失败：模型输出被截断');
}

// ================= Mock 生成器（离线可用） =================

function mockSceneOperations(user: string): { operations: SceneOperation[]; note: string } {
  // 规则引擎：中文指令 -> 白名单 Scene Operation JSON
  const ops: SceneOperation[] = [];
  const num = (s: string | undefined): number | null => {
    if (!s) return null;
    const n = parseFloat(s);
    if (!isNaN(n)) return n;
    const zh: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    for (const [k, v] of Object.entries(zh)) if (s.includes(k)) return v;
    return null;
  };
  const COLORS: Record<string, string> = {
    红: '#c05050', 蓝: '#5080c0', 绿: '#58a860', 黄: '#d8c050', 白: '#e8e8e8',
    黑: '#303030', 灰: '#909498', 暖色: '#d8b26a', 冷色: '#8ab6d8', 橙: '#d89050', 粉: '#d8a0b0',
  };
  const TYPE_WORDS: Array<[RegExp, string, string]> = [
    [/墙/, 'wall', '墙体'],
    [/门/, 'door', '门'],
    [/窗/, 'window', '窗户'],
    [/桌|台|案/, 'furniture', '桌子'],
    [/椅|凳|沙发/, 'furniture', '椅子'],
    [/柜|架子/, 'furniture', '柜子'],
    [/灯/, 'light', '灯'],
    [/楼梯/, 'stair', '楼梯'],
    [/楼|房子|建筑/, 'building', '建筑'],
    [/相机|摄像机|机位/, 'camera', '摄像机'],
    [/道具|箱子|盒子/, 'prop', '道具箱'],
  ];
  // 删除
  for (const m of user.matchAll(/(?:删除|移除|去掉|清掉)(?:那个|这个|该)?([\u4e00-\u9fa5a-zA-Z0-9]+)/g)) {
    ops.push({ op: 'delete_object', object_id: `@name:${m[1].slice(0, 12)}` });
  }
  // 添加
  for (const m of user.matchAll(/(?:添加|增加|新建|放)(?:一个|一面|一扇|一台|一组|一盏|一间)?([\u4e00-\u9fa5a-zA-Z0-9]+)/g)) {
    const hit = TYPE_WORDS.find(([re]) => re.test(m[1]));
    if (hit) {
      const isLight = hit[1] === 'light';
      const isCamera = hit[1] === 'camera';
      ops.push({
        op: 'add_object',
        object_type: hit[1] as SceneObjectType,
        name: m[1].slice(0, 16),
        position: [round2((Math.random() - 0.5) * 4), 0, round2((Math.random() - 0.5) * 4)],
        size: isCamera ? [0.3, 0.2, 0.3] : isLight ? [0.4, 1.6, 0.4] : undefined,
        color: isLight ? '#f0e0a0' : undefined,
      });
    }
  }
  // 移动：把 X 向/向左/向右/向前/向后/向上/下 移动 N 米
  for (const m of user.matchAll(/(?:把|将|让)?([\u4e00-\u9fa5a-zA-Z0-9]{1,8})(?:向|往)(左|右|前|后|上|下)(?:移动|挪|平移)\s*([0-9.]+|一|两|二|三|四|五|六|七|八|九|十)\s*(米|m|cm|毫米)?/g)) {
    const dist = (num(m[3]) ?? 1) * (m[4] === 'cm' ? 0.01 : 1);
    const delta: [number, number, number] = [0, 0, 0];
    if (m[2] === '左') delta[0] = -dist;
    if (m[2] === '右') delta[0] = dist;
    if (m[2] === '前') delta[2] = -dist;
    if (m[2] === '后') delta[2] = dist;
    if (m[2] === '上') delta[1] = dist;
    if (m[2] === '下') delta[1] = -dist;
    ops.push({ op: 'set_transform', object_id: `@name:${m[1]}`, position: delta, relative: true });
  }
  // 直接定位：把 X 放到/移动到 (x,y,z)
  for (const m of user.matchAll(/(?:把|将)([\u4e00-\u9fa5a-zA-Z0-9]{1,8})(?:放到|移动到|挪到|放在)\s*\(?\s*(-?[0-9.]+)\s*[,，]\s*(-?[0-9.]+)\s*[,，]\s*(-?[0-9.]+)\s*\)?/g)) {
    ops.push({
      op: 'set_transform',
      object_id: `@name:${m[1]}`,
      position: [round2(+m[2]), round2(+m[3]), round2(+m[4])],
      relative: false,
    });
  }
  // 颜色/材质
  for (const m of user.matchAll(/(?:把|将)?([\u4e00-\u9fa5a-zA-Z0-9]{1,8})(?:的)?(?:颜色|材质)(?:改[成为]|换成|变成|调成)?\s*(红|蓝|绿|黄|白|黑|灰|暖色|冷色|橙|粉)(?:色)?/g)) {
    ops.push({ op: 'set_material', object_id: `@name:${m[1]}`, color: COLORS[m[2]] });
  }
  // 缩放
  for (const m of user.matchAll(/(?:把|将)?([\u4e00-\u9fa5a-zA-Z0-9]{1,8})(?:放大|变大|加高|加长|加宽|缩小|变小|变矮)/g)) {
    const grow = /放大|变大|加高|加长|加宽/.test(m[0]);
    ops.push({ op: 'set_size_scale', object_id: `@name:${m[1]}`, scale: grow ? 1.4 : 0.7 });
  }
  // 相机
  for (const m of user.matchAll(/(?:相机|摄像机|机位)(?:设置|调|移)?[为到]?\s*\(?\s*(-?[0-9.]+)\s*[,，]\s*(-?[0-9.]+)\s*[,，]\s*(-?[0-9.]+)\s*\)?/g)) {
    ops.push({ op: 'set_camera', name: 'NL 调整机位', position: [round2(+m[1]), round2(+m[2]), round2(+m[3])], target: [0, 1, 0] });
  }
  if (ops.length === 0) {
    return {
      operations: [],
      note: '未识别到可执行的结构化操作。支持：添加/删除物体、移动（"把窗户向左移动 0.5 米"）、改颜色（"灯光改暖色"）、缩放、机位调整。',
    };
  }
  return { operations: ops, note: `已解析出 ${ops.length} 个操作（Mock 规则引擎）。` };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface MockScriptShape {
  title: string;
  logline: string;
  synopsis: string;
  genres: string[];
  characters: Array<{ name: string; bio: string }>;
  episodes: Array<{
    index: number;
    title: string;
    outline: string;
    story_scenes: Array<{ index: number; title: string; environment: string; time_of_day: string; summary: string }>;
  }>;
}

function mockScreenplayDraft(user: string, target: 'description' | 'body') {
  const { title, description, brief, content_text: source } = JSON.parse(user) as {
    title: string; description: string; brief: string; content_text: string;
  };
  if (target === 'description') {
    const premise = (source || description || brief || title)
      .replace(/@「(?:角色|场景)·([^」]+)」/g, '$1').replace(/^#+\s+/gm, '').replace(/\s+/g, ' ');
    return { description: `故事围绕${premise.slice(0, 120)}展开，主角在接连发生的变化中作出决定。` };
  }
  return {
    content_text: source || [
      '## 第一场 · 室内 · 夜',
      brief || description || (title ? `故事从「${title}」开始。` : '主角在房间里整理桌面的资料。'),
      '主角把笔记翻到最后一页，停顿片刻，拿起桌上的钥匙。',
      '**主角**：出发吧。',
    ].join('\n\n'),
  };
}

function mockScreenplayShots(user: string) {
  const limits = /每镜 ([\d.]+)–([\d.]+) 秒/.exec(user);
  const duration = Math.min(Number(limits?.[2] ?? 4), Math.max(Number(limits?.[1] ?? 1), 3));
  const source = (user.split('\n正文：\n')[1] ?? '').split('\n请重新生成完整 JSON')[0].trim();
  const library = JSON.parse(/项目资产及正文 @ 引用：(.+)/.exec(user)?.[1] ?? '{}') as {
    characters?: Array<{ id: string; name: string }>;
    scenes?: Array<{ id: string; name: string }>;
    references?: Array<{ label: string; id: string; kind: string }>;
  };
  const location = library.scenes?.find((scene) => library.references?.some((ref) => ref.kind === 'scene' && ref.id === scene.id))
    ?? library.scenes?.find((scene) => source.includes(scene.name));
  const paragraphs = source.split(/\n+/).filter((line) => !!line.trim());
  const step = Math.max(1, Math.ceil(paragraphs.length / 8));
  const beats = paragraphs.filter((_, index) => index % step === 0).map((_, index) => paragraphs.slice(index * step, (index + 1) * step).join('\n'));
  return { scenes: [{
    title: location?.name || paragraphs[0]?.slice(0, 20) || '场次',
    scene_id: location?.id, environment: location?.name || '剧本描述的地点', summary: source,
    shots: beats.map((beat, index) => {
      const characters = (library.characters ?? []).filter((character) => beat.includes(character.name)
        || library.references?.some((ref) => ref.kind === 'character' && ref.id === character.id && beat.includes(`@「${ref.label}」`)));
      return {
        title: `镜头 ${index + 1}`, duration,
        character_ids: characters.map((item) => item.id), character_names: characters.map((item) => item.name),
        subject_action: beat, camera_position: index === 0 ? '位于场景入口一侧' : '位于主动作侧前方',
        camera_angle: '平拍', shot_size: index === 0 ? '全景' : '中景', camera_move: index === 0 ? '固定' : '缓推',
        first_frame_prompt: beat, last_frame_prompt: `动作结束：${beat}`, motion_prompt: beat,
      };
    }),
  }] };
}

function mockScriptGeneration(user: string): MockScriptShape {
  // 从 brief 提取主题关键词
  const briefMatch = /创作简报[：:]?\s*([\s\S]*?)(?:目标时长|目标平台|集数|$)/.exec(user);
  const brief = briefMatch?.[1]?.trim() ?? '一个关于创意与坚持的短故事';
  const epCount = /集数\s*[::]?\s*(\d+)/.exec(user);
  const eps = Math.max(1, Math.min(6, parseInt(epCount?.[1] ?? '1', 10)));
  const titles = ['初遇', '风波', '转机', '抉择', '落幕', '新生'];
  const chars = ['林晓', '陈默', '苏蔓', '老周'];
  const charBios = [
    '青年创作者，敏锐而执着，习惯把想法画在随身笔记本上。',
    '沉稳的技术合伙人，少言寡语，行动力强，总在关键时刻补位。',
    '市场负责人，热情外向，擅长把冷门创意讲成动人故事。',
    '工作室房东兼扫地僧式导师，看似随性，点拨一针见血。',
  ];
  const environments = ['创意工作室', '城市天台', '老街咖啡馆', '深夜机房', '地铁车厢'];
  const times = ['白天', '黄昏', '夜晚', '清晨'];
  const rnd = mulberryStr(brief);
  const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
  return {
    title: brief.slice(0, 12) || '未命名剧本',
    logline: `一个源于"${brief.slice(0, 18)}"的故事：一群创作者在有限时间里完成一件看似不可能的作品。`,
    synopsis: `故事围绕一群年轻创作者展开。他们从${brief.slice(0, 24)}中获得灵感，在资源匮乏、deadline 临近的处境下分工协作，经历争执与和解，最终用一场出人意料的呈现打动所有人。（Mock 生成，可配置真实 LLM 后重新生成）`,
    genres: ['剧情', '成长'],
    characters: chars.slice(0, 2 + Math.floor(rnd() * 3)).map((n, i) => ({ name: n, bio: charBios[i] })),
    episodes: Array.from({ length: eps }, (_, e) => ({
      index: e + 1,
      title: `${titles[e % titles.length]}（第${e + 1}集）`,
      outline: `第${e + 1}集：创作团队在"${pick(environments)}"推进核心计划，冲突与信任并行推进，主角面对一个必须立刻做出的选择。`,
      story_scenes: Array.from({ length: 2 + Math.floor(rnd() * 2) }, (_, si) => ({
        index: si + 1,
        title: `场景${e + 1}-${si + 1}：${pick(environments)}`,
        environment: pick(environments),
        time_of_day: pick(times),
        summary: `${pick(chars)}在${pick(environments)}（${pick(times)}）推进任务，出现新的阻碍，节奏由缓到急，收在一个悬念上。`,
      })),
    })),
  };
}

interface MockShotListShape {
  shots: Array<{
    title: string;
    duration: number;
    shot_size: string;
    camera_angle: string;
    camera_move: string;
    subject_action: string;
    dialogue?: string;
    lighting?: string;
    first_frame_prompt: string;
    last_frame_prompt: string;
    motion_prompt: string;
  }>;
}

function mockShotList(user: string): MockShotListShape {
  const sceneMatch = /场景[：:]?\s*([\s\S]*?)(?:镜头数|$)/.exec(user);
  const env = sceneMatch?.[1]?.trim().slice(0, 24) ?? '室内场景';
  const countMatch = /镜头数\s*[::]?\s*(\d+)/.exec(user);
  const n = Math.max(2, Math.min(10, parseInt(countMatch?.[1] ?? '4', 10)));
  const sizes = ['远景', '全景', '中景', '近景', '特写'];
  const angles = ['平拍', '俯拍', '仰拍', '过肩'];
  const moves = ['固定镜头', '缓推', '横移', '手持跟拍', '摇镜'];
  const rnd = mulberryStr(env + n);
  return {
    shots: Array.from({ length: n }, (_, i) => ({
      title: `镜头 ${i + 1}`,
      duration: [2, 3, 4, 5][Math.floor(rnd() * 4)],
      shot_size: sizes[Math.min(sizes.length - 1, Math.floor((i / n) * sizes.length + rnd() * 1.4))],
      camera_angle: angles[Math.floor(rnd() * angles.length)],
      camera_move: moves[Math.floor(rnd() * moves.length)],
      subject_action: i === 0 ? '主角入场，环顾环境' : i === n - 1 ? '主角定格，目光望向画外' : '主角推进任务，与对手产生交集',
      dialogue: i % 2 === 0 ? '（主角）我们得在今晚之前搞定它。' : undefined,
      lighting: ['自然光，柔和侧光', '暖色台灯，低照度', '窗外逆光，剪影感', '顶光，戏剧性阴影'][Math.floor(rnd() * 4)],
      first_frame_prompt: `${env}，${sizes[Math.floor(rnd() * sizes.length)]}，构图稳定，主体位置明确，光线氛围清晰`,
      last_frame_prompt: `${env}，动作结束瞬间，情绪落点明确，画外留白`,
      motion_prompt: moves[Math.floor(rnd() * moves.length)],
    })),
  };
}

function mockElementExtraction(user: string): { characters: string[]; environments: string[]; props: string[] } {
  const textMatch = /剧本内容[：:]?\s*([\s\S]*)/.exec(user);
  const text = textMatch?.[1] ?? user;
  const charNames = new Set<string>();
  for (const m of text.matchAll(/(?:角色|人物)[：:]\s*([\u4e00-\u9fa5]{2,4})/g)) charNames.add(m[1]);
  const known = ['林晓', '陈默', '苏蔓', '老周'];
  for (const k of known) if (text.includes(k)) charNames.add(k);
  if (charNames.size === 0) charNames.add('主角');
  const envs = new Set<string>();
  for (const m of text.matchAll(/([\u4e00-\u9fa5]{2,6}(?:室|厅|馆|台|房|站|街|桥|场|房|楼|园|屋))/g)) envs.add(m[1]);
  if (envs.size === 0) envs.add('通用室内');
  const props = new Set<string>();
  for (const m of text.matchAll(/([\u4e00-\u9fa5]{1,4}(?:冰箱|汽车|电脑|手机|包|箱子|杯子|相机|书|灯|模型))/g)) props.add(m[1]);
  if (props.size === 0) props.add('笔记本');
  return {
    characters: [...charNames].slice(0, 6),
    environments: [...envs].slice(0, 6),
    props: [...props].slice(0, 6),
  };
}

function mockDescriptionDraft(user: string): { description_draft: string; uncertain: string[] } {
  return {
    description_draft:
      '候选人物描述（草稿，需人工确认）：成年人物；发型与服装特征清晰可见；姿态自然。年龄段仅供参考，不构成真实身份判断。',
    uncertain: ['年龄段', '配饰细节', '服装颜色（光照影响）'],
  };
}

/** Mock 身份档案（离线占位；真实识别需配置支持视觉的模型） */
function mockIdentityProfile(imageCount: number): {
  description_draft: string;
  uncertain: string[];
  age_band: string;
  gender: string;
  stable_appearance: string;
  body_features: string;
} {
  return {
    description_draft: `基于 ${imageCount} 张素材的离线占位描述（Mock 视觉模型，未真正解析画面内容）`,
    uncertain: ['年龄段', '性别', '稳定外观', '体型特征'],
    age_band: '',
    gender: '',
    stable_appearance: '',
    body_features: '',
  };
}

function mulberryStr(s: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
