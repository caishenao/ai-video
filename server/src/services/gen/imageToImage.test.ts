import assert from 'node:assert/strict';
import test from 'node:test';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { encryptSecret } from '../models/registry.js';
import { genImage } from '../gen/genRuntime.js';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';

const realFetch = globalThis.fetch;

interface Captured {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

function stubFetch(captured: Captured[], status = 200): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    captured.push({
      url: typeof input === 'string' ? input : String(input),
      method: init?.method ?? 'GET',
      body: init?.body,
      headers,
    });
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('PNG-BYTES').toString('base64') }] }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

/** 注册一个临时的 openai_compatible 生图 provider + 模型 */
function registerFakeImageModel(): { providerId: string; modelId: string } {
  const providerId = newId('prov');
  col<ModelProvider>('model_providers').insert({
    id: providerId,
    created_at: nowIso(),
    updated_at: nowIso(),
    name: '测试用 OpenAI 兼容网关',
    provider_type: 'openai_compatible',
    base_url: 'https://fake-gateway.local/v1',
    encrypted_credential: encryptSecret('test-key'),
    credential_masked: 'test****-key',
    enabled: true,
  });
  const modelId = newId('mconf');
  col<ModelConfig>('model_configs').insert({
    id: modelId,
    created_at: nowIso(),
    updated_at: nowIso(),
    provider_id: providerId,
    name: 'fake-image',
    model_id: 'fake-image-v1',
    display_name: 'Fake Image',
    capability: 'image_gen',
    enabled: true,
    feature_flags: { reference_image: true, seed: true },
    limits: { max_images: 1, max_input_images: 1, concurrency: 1 },
  });
  return { providerId, modelId };
}

function cleanupFake(providerId: string, modelId: string): void {
  col<ModelConfig>('model_configs').delete(modelId);
  col<ModelProvider>('model_providers').delete(providerId);
}

test('图生图：有参考图时走 /images/edits（multipart）并携带 image 文件', async () => {
  const { providerId, modelId } = registerFakeImageModel();
  const captured: Captured[] = [];
  stubFetch(captured);
  try {
    const result = await genImage({
      prompt: '同一机位的结束画面',
      width: 960,
      height: 540,
      seed: 11,
      provenanceModelId: modelId,
      referenceImageDataUrl: `data:image/png;base64,${Buffer.from('FIRST-FRAME').toString('base64')}`,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, 'https://fake-gateway.local/v1/images/edits');
    assert.equal(captured[0].method, 'POST');
    // multipart 请求体不应手工设置 Content-Type（由 fetch 自动加 boundary）
    assert.equal(captured[0].headers['content-type'], undefined);
    const form = captured[0].body as FormData;
    assert.ok(form instanceof FormData, '请求体应为 FormData');
    assert.equal(form.get('model'), 'fake-image-v1');
    assert.equal(form.get('prompt'), '同一机位的结束画面');
    assert.equal(form.get('size'), '960x540');
    assert.equal(form.get('seed'), '11');
    const file = form.get('image');
    assert.ok(file instanceof Blob, '应携带 image 文件字段');
    assert.ok(result.media_id);
  } finally {
    globalThis.fetch = realFetch;
    cleanupFake(providerId, modelId);
  }
});

test('图生图：/images/edits 不存在(404)时回退到 /images/generations + image data URL', async () => {
  const { providerId, modelId } = registerFakeImageModel();
  const captured: Captured[] = [];
  // 第一次调用 /images/edits 返回 404，第二次返回成功
  let call = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    captured.push({ url, method: init?.method ?? 'GET', body: init?.body, headers });
    call += 1;
    if (url.endsWith('/images/edits')) {
      return new Response('not found', { status: 404 });
    }
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('PNG-BYTES').toString('base64') }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const result = await genImage({
      prompt: '尾帧',
      width: 512,
      height: 512,
      provenanceModelId: modelId,
      referenceImageDataUrl: `data:image/png;base64,${Buffer.from('FIRST').toString('base64')}`,
    });
    assert.equal(captured.length, 2);
    assert.ok(captured[0].url.endsWith('/images/edits'));
    assert.ok(captured[1].url.endsWith('/images/generations'));
    const body = JSON.parse(String(captured[1].body)) as { image?: string; model?: string; size?: string };
    assert.ok(String(body.image).startsWith('data:image/png;base64,'), '回退请求应携带 image data URL');
    assert.equal(body.model, 'fake-image-v1');
    assert.equal(body.size, '512x512');
    assert.ok(result.media_id);
  } finally {
    globalThis.fetch = realFetch;
    cleanupFake(providerId, modelId);
  }
});

test('文生图：无参考图时仍走 /images/generations（JSON）', async () => {
  const { providerId, modelId } = registerFakeImageModel();
  const captured: Captured[] = [];
  stubFetch(captured);
  try {
    await genImage({ prompt: '纯文生图', width: 1024, height: 1024, provenanceModelId: modelId });
    assert.equal(captured.length, 1);
    assert.ok(captured[0].url.endsWith('/images/generations'));
    assert.equal(captured[0].headers['content-type'], 'application/json');
    const body = JSON.parse(String(captured[0].body)) as { model?: string; n?: number; size?: string; image?: string };
    assert.equal(body.model, 'fake-image-v1');
    assert.equal(body.n, 1);
    assert.equal(body.size, '1024x1024');
    assert.equal('image' in body, false, '文生图不应带 image 字段');
  } finally {
    globalThis.fetch = realFetch;
    cleanupFake(providerId, modelId);
  }
});
