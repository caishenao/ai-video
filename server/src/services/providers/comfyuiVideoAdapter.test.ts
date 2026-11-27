/**
 * ComfyUI 视频适配器端到端契约测试（假 ComfyUI server）。
 *
 * 验证完整三段式契约：
 *   POST /upload/image   上传首尾帧
 *   POST /prompt        提交工作流（校验时长→帧数、首尾帧路径已注入）
 *   GET  /history/{id}  轮询产出
 *   GET  /view          取回成品
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { encryptSecret } from '../models/registry.js';
import { createComfyUiVideoAdapter } from './comfyuiVideoAdapter.js';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';
import { defaultWorkspaceId, saveMediaBuffer } from '../media/mediaService.js';

/** 创建一张真实的首/尾帧图片，返回 media id */
async function makeFrameMedia(tag: string): Promise<string> {
  const media = await saveMediaBuffer(defaultWorkspaceId(), `frame-${tag}.png`, Buffer.from('PNGDATA-' + tag), {
    width: 960, height: 540, provenance: { prompt: `test frame ${tag}` },
  });
  return media.id;
}

interface Hit { method: string; path: string; body: string }

function startFakeComfy(hits: Hit[], videoBytes = Buffer.from('FAKE-MP4')): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const ct = String(req.headers['content-type'] ?? '');
        // multipart 为二进制安全用 latin1；JSON 用 utf8
        hits.push({ method: req.method ?? 'GET', path: req.url ?? '', body: body.toString(ct.includes('multipart') ? 'latin1' : 'utf8') });
        const path = req.url ?? '';

        if (path.startsWith('/upload/image')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ name: 'uploaded.png', subfolder: 'ai-video', type: 'input' }));
          return;
        }
        if (path === '/prompt') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: 'prompt-abc' }));
          return;
        }
        if (path.startsWith('/history/')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            'prompt-abc': {
              outputs: { n9: { videos: [{ filename: 'clip.mp4', subfolder: 'out', type: 'output' }] } },
            },
          }));
          return;
        }
        if (path.startsWith('/view')) {
          res.writeHead(200, { 'content-type': 'video/mp4' });
          res.end(videoBytes);
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

const WORKFLOW = {
  n1: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } },
  n2: { class_type: 'KSampler', inputs: { seed: '{{seed}}', width: '{{width}}', height: '{{height}}' } },
  n3: { class_type: 'VHS_VideoCombine', inputs: { frame_load_cap: '{{frames}}', fps: '{{fps}}', first: '{{first_frame}}', last: '{{last_frame}}' } },
};

test('ComfyUI 适配器：上传首尾帧 → 提交工作流 → 轮询 → 取回成品', async () => {
  const hits: Hit[] = [];
  const gw = await startFakeComfy(hits);
  const providerId = newId('prov');
  col<ModelProvider>('model_providers').insert({
    id: providerId, created_at: nowIso(), updated_at: nowIso(),
    name: '假 ComfyUI', provider_type: 'comfyui',
    base_url: gw.url, encrypted_credential: encryptSecret('k'), enabled: true,
  });
  const modelId = newId('mconf');
  col<ModelConfig>('model_configs').insert({
    id: modelId, created_at: nowIso(), updated_at: nowIso(),
    provider_id: providerId, name: 'wan', model_id: 'wan2.2', display_name: 'Wan2.2',
    capability: 'video_gen', enabled: true,
    feature_flags: { first_frame: true, last_frame: true },
    limits: { max_duration: 10, min_duration: 1 },
    input_schema: { workflow: WORKFLOW },
  });
  try {
    const model = col<ModelConfig>('model_configs').get(modelId)!;
    const firstMediaId = await makeFrameMedia('first');
    const lastMediaId = await makeFrameMedia('last');
    const adapter = createComfyUiVideoAdapter({ baseUrl: gw.url, apiKey: 'k', pollIntervalMs: 10, timeoutMs: 5000 }, model);
    assert.equal(adapter.kind, 'comfyui');

    const result = await adapter.generate({
      prompt: '镜头运动',
      motion: '缓推',
      duration_sec: 4,
      fps: 24,
      width: 960,
      height: 540,
      first_frame_media_id: firstMediaId,
      last_frame_media_id: lastMediaId,
      seed: 321,
      model_id: modelId,
      provider_id: providerId,
    });

    assert.equal(result.provider_task_id, 'prompt-abc');
    assert.equal(result.duration, 4);
    assert.equal(result.fps, 24);
    assert.equal(result.seed, 321);
    assert.ok(result.media_id);

    // 阶段 1：上传首尾帧
    const uploads = hits.filter((h) => h.path.startsWith('/upload/image'));
    assert.equal(uploads.length, 2, '首尾帧都应上传到 ComfyUI');

    // 阶段 2：提交工作流，且时长已换算为帧数、首尾帧为 ComfyUI 侧路径
    const submit = hits.find((h) => h.path === '/prompt');
    assert.ok(submit);
    const payload = JSON.parse(submit.body) as { prompt: Record<string, { inputs: Record<string, unknown> }> };
    assert.equal(payload.prompt.n1.inputs.text, '镜头运动');
    assert.equal(payload.prompt.n2.inputs.seed, 321);
    assert.equal(payload.prompt.n2.inputs.width, 960);
    assert.equal(payload.prompt.n3.inputs.frame_load_cap, 96, '4 秒 @24fps 应为 96 帧');
    assert.equal(payload.prompt.n3.inputs.fps, 24);
    assert.ok(String(payload.prompt.n3.inputs.first).includes('ai-video/'), '首帧应为 ComfyUI 侧路径');
    assert.ok(String(payload.prompt.n3.inputs.last).includes('ai-video/'), '尾帧应为 ComfyUI 侧路径');

    // 阶段 3：轮询与取回
    assert.ok(hits.some((h) => h.path.startsWith('/history/prompt-abc')));
    assert.ok(hits.some((h) => h.path.startsWith('/view')));
  } finally {
    col<ModelConfig>('model_configs').delete(modelId);
    col<ModelProvider>('model_providers').delete(providerId);
    await gw.close();
  }
});

test('ComfyUI 适配器：缺少工作流模板时明确报错', async () => {
  const gw = await startFakeComfy([]);
  const model = {
    id: 'm', provider_id: 'p', name: 'x', model_id: 'x', display_name: 'X',
    capability: 'video_gen', enabled: true, created_at: '', updated_at: '',
  } as unknown as ModelConfig;
  const adapter = createComfyUiVideoAdapter({ baseUrl: gw.url }, model);
  await assert.rejects(
    () => adapter.generate({
      prompt: 'p', duration_sec: 2, fps: 24, width: 512, height: 512,
      model_id: 'm', provider_id: 'p',
    }),
    /未登记 ComfyUI 工作流模板/,
  );
  await gw.close();
});
