/**
 * 端到端验证：尾帧生成是否以首帧为参考图（图生图）。
 *
 * 用本地假 provider（HTTP server）接收请求，校验：
 * - 尾帧请求走 /images/edits 且携带 image 文件（首帧）
 * - 首帧请求走 /images/generations 且不带 image
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { encryptSecret } from '../models/registry.js';
import { genImage } from '../gen/genRuntime.js';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';

interface Hit {
  path: string;
  contentType: string;
  hasImage: boolean;
  imageBytes: number;
  model: string;
}

function startFakeGateway(hits: Hit[]): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const contentType = String(req.headers['content-type'] ?? '');
        const isMultipart = contentType.includes('multipart/form-data');
        let hasImage = false;
        let imageBytes = 0;
        let model = '';
        if (isMultipart) {
          const text = body.toString('latin1');
          hasImage = /name="image"/.test(text);
          const m = /name="image"; filename="([^"]+)"/.exec(text);
          imageBytes = m ? m[1].length : 0;
          const mm = /name="model"\r\n\r\n([^\r]+)/.exec(text);
          model = mm ? mm[1] : '';
        } else {
          try {
            const json = JSON.parse(body.toString('utf8')) as { image?: string; model?: string };
            hasImage = typeof json.image === 'string' && json.image.startsWith('data:');
            imageBytes = json.image ? json.image.length : 0;
            model = json.model ?? '';
          } catch { /* ignore */ }
        }
        hits.push({ path: req.url ?? '', contentType, hasImage, imageBytes, model });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('OUT').toString('base64') }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('尾帧以首帧为参考图派生（图生图），首帧为文生图', async () => {
  const hits: Hit[] = [];
  const gw = await startFakeGateway(hits);
  const providerId = newId('prov');
  col<ModelProvider>('model_providers').insert({
    id: providerId, created_at: nowIso(), updated_at: nowIso(),
    name: '本地假网关', provider_type: 'openai_compatible',
    base_url: gw.url, encrypted_credential: encryptSecret('k'), enabled: true,
  });
  const modelId = newId('mconf');
  col<ModelConfig>('model_configs').insert({
    id: modelId, created_at: nowIso(), updated_at: nowIso(),
    provider_id: providerId, name: 'fake-img', model_id: 'fake-img', display_name: 'FakeImg',
    capability: 'image_gen', enabled: true,
    feature_flags: { reference_image: true }, limits: { max_images: 1 },
  });
  try {
    // 首帧（无参考图）
    const first = await genImage({ prompt: '首帧', width: 512, height: 512, provenanceModelId: modelId, seed: 1 });
    // 尾帧（以首帧为参考图）
    const last = await genImage({
      prompt: '尾帧', width: 512, height: 512, provenanceModelId: modelId, seed: 2,
      referenceImageMediaId: first.media_id,
    });
    assert.ok(last.media_id);

    assert.equal(hits.length, 2);
    // 首帧：文生图
    assert.ok(hits[0].path.endsWith('/images/generations'));
    assert.equal(hits[0].hasImage, false);
    // 尾帧：图生图
    assert.ok(hits[1].path.endsWith('/images/edits'));
    assert.equal(hits[1].hasImage, true, '尾帧请求必须携带首帧图片文件');
    assert.ok(hits[1].imageBytes > 0);
    assert.equal(hits[1].model, 'fake-img');
  } finally {
    col<ModelConfig>('model_configs').delete(modelId);
    col<ModelProvider>('model_providers').delete(providerId);
    await gw.close();
  }
});
