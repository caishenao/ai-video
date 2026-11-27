/**
 * OpenAI 兼容视频端点适配器端到端契约测试（假视频网关）。
 *
 * 覆盖两种形态：
 * 1. 异步：POST /videos → GET /videos/{id}（轮询）→ GET /videos/{id}/content
 * 2. 同步：POST /videos 直接返回 data[].url
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createOpenAiVideoAdapter } from './openaiCompatibleVideoAdapter.js';
import type { ModelConfig } from '../../domain/types.js';

interface Hit { method: string; path: string; body: string }

function startFakeVideoApi(hits: Hit[], mode: 'async' | 'sync'): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const ct = String(req.headers['content-type'] ?? '');
        hits.push({ method: req.method ?? 'GET', path: req.url ?? '', body: body.toString(ct.includes('multipart') ? 'latin1' : 'utf8') });
        const path = req.url ?? '';

        if (path === '/videos' && req.method === 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' });
          if (mode === 'sync') {
            res.end(JSON.stringify({ id: 'v-sync', status: 'succeeded', data: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/file.mp4` }] }));
          } else {
            res.end(JSON.stringify({ id: 'v-async', status: 'queued' }));
          }
          return;
        }
        if (path === '/videos/v-async') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'v-async', status: 'succeeded', data: [{ url: `http://127.0.01:${(server.address() as { port: number }).port}/file.mp4` }] }));
          return;
        }
        if (path === '/file.mp4') {
          res.writeHead(200, { 'content-type': 'video/mp4' });
          res.end(Buffer.from('MP4-BYTES'));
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

const MODEL = {
  id: 'm1', provider_id: 'p1', name: 'v', model_id: 'video-x', display_name: 'VideoX',
  capability: 'video_gen', enabled: true, created_at: '', updated_at: '',
} as unknown as ModelConfig;

test('OpenAI 兼容视频端点：异步形态（提交→轮询→下载）', async () => {
  const hits: Hit[] = [];
  const gw = await startFakeVideoApi(hits, 'async');
  try {
    const adapter = createOpenAiVideoAdapter({ baseUrl: gw.url, apiKey: 'k', pollIntervalMs: 10, timeoutMs: 5000 }, MODEL);
    const result = await adapter.generate({
      prompt: '镜头提示词',
      motion: '缓推',
      duration_sec: 4,
      fps: 24,
      width: 960,
      height: 540,
      first_frame_media_id: 'media_first',
      last_frame_media_id: 'media_last',
      seed: 77,
      model_id: 'm1',
      provider_id: 'p1',
    });
    assert.equal(result.provider_task_id, 'v-async');
    assert.equal(result.duration, 4);
    assert.equal(result.fps, 24);
    assert.equal(result.seed, 77);
    assert.ok(result.media_id);

    const submit = hits.find((h) => h.method === 'POST' && h.path === '/videos');
    assert.ok(submit);
    const body = JSON.parse(submit.body) as Record<string, unknown>;
    assert.equal(body.model, 'video-x');
    assert.equal(body.seconds, 4);
    assert.equal(body.size, '960x540');
    assert.equal(body.fps, 24);
    assert.equal(body.image, 'media_first');
    assert.equal(body.last_frame, 'media_last');
    assert.equal(body.seed, 77);

    assert.ok(hits.some((h) => h.path === '/videos/v-async'), '应轮询状态');
    assert.ok(hits.some((h) => h.path === '/file.mp4'), '应下载成品');
  } finally {
    await gw.close();
  }
});

test('OpenAI 兼容视频端点：同步形态（POST 直接返回成品）', async () => {
  const hits: Hit[] = [];
  const gw = await startFakeVideoApi(hits, 'sync');
  try {
    const adapter = createOpenAiVideoAdapter({ baseUrl: gw.url, pollIntervalMs: 10, timeoutMs: 5000 }, MODEL);
    const result = await adapter.generate({
      prompt: 'P', duration_sec: 2, fps: 24, width: 512, height: 512,
      model_id: 'm1', provider_id: 'p1',
    });
    assert.equal(result.provider_task_id, 'v-sync');
    assert.equal(result.duration, 2);
    assert.ok(result.media_id);
    assert.equal(hits.filter((h) => h.path === '/videos').length, 1, '同步形态不应轮询');
  } finally {
    await gw.close();
  }
});
