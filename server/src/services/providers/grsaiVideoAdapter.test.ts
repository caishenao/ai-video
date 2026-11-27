/**
 * grsai（minimax-h3）适配器单元测试 + 契约端到端测试（假网关）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  RESOLUTION_MAX_DURATION,
  buildGrsaiSubmitBody,
  buildStructuredPrompt,
  isGrsaiFailed,
  isGrsaiTerminal,
  mapAspectRatio,
  pickGrsaiArtifact,
  toIntegerDuration,
} from './grsaiVideoAdapter.js';
import { createGrsaiVideoAdapter } from './grsaiVideoAdapter.js';
import type { ModelConfig } from '../../domain/types.js';

const MODEL = {
  id: 'm1', provider_id: 'p1', name: 'minimax-h3', model_id: 'minimax-h3', display_name: 'MiniMax H3',
  capability: 'video_gen', enabled: true, created_at: '', updated_at: '',
  limits: { max_duration: 15, min_duration: 1, max_resolution: '480p' },
} as unknown as ModelConfig;

test('画幅映射：9:16/1:1 -> portrait，其余 -> landscape', () => {
  assert.equal(mapAspectRatio('9:16'), 'portrait');
  assert.equal(mapAspectRatio('1:1'), 'portrait');
  assert.equal(mapAspectRatio('16:9'), 'landscape');
  assert.equal(mapAspectRatio('2.35:1'), 'landscape');
  assert.equal(mapAspectRatio(undefined), 'landscape');
});

test('时长取整为整数秒且受分辨率上限约束', () => {
  assert.equal(toIntegerDuration(4.2, 15), 4);
  assert.equal(toIntegerDuration(4.6, 15), 5);
  assert.equal(toIntegerDuration(0.2, 15), 1);
  assert.equal(toIntegerDuration(30, 15), 15);
  // 1080p 最多 10 秒
  assert.equal(RESOLUTION_MAX_DURATION['1080p'], 10);
  assert.equal(RESOLUTION_MAX_DURATION['480p'], 15);
  assert.equal(RESOLUTION_MAX_DURATION['768p'], 15);
});

test('提交体：model/prompt/aspectRatio/resolution/duration/replyType=async/promptSkill', () => {
  const body = buildGrsaiSubmitBody({
    prompt: 'P', duration_sec: 4, fps: 24, width: 864, height: 480,
    seed: 42, model_id: 'm1', provider_id: 'p1',
  }, MODEL, {
    aspectRatio: 'landscape', resolution: '480p', durationSec: 4, promptSkill: true,
    images: ['data:image/png;base64,AAA'],
  });
  assert.equal(body.model, 'minimax-h3');
  assert.equal(body.prompt, 'P');
  assert.equal(body.aspectRatio, 'landscape');
  assert.equal(body.resolution, '480p');
  assert.equal(body.duration, 4);
  assert.equal(body.replyType, 'async', '生成耗时长，必须用异步模式');
  assert.equal(body.promptSkill, true);
  assert.equal(body.seed, 42);
  assert.deepEqual(body.images, ['data:image/png;base64,AAA']);
});

test('提交体：无参考图时不带 images 字段', () => {
  const body = buildGrsaiSubmitBody({
    prompt: 'P', duration_sec: 4, fps: 24, width: 864, height: 480,
    model_id: 'm1', provider_id: 'p1',
  }, MODEL, { aspectRatio: 'landscape', resolution: '480p', durationSec: 4, promptSkill: true });
  assert.equal('images' in body, false);
});

test('结构化提示词：含时长/景别/场景/动作/负面提示词', () => {
  const prompt = buildStructuredPrompt({
    prompt: '基础描述', duration_sec: 4, fps: 24, width: 864, height: 480,
    model_id: 'm1', provider_id: 'p1',
  }, {
    motion: '缓慢推近',
    negative: '变形、水印',
    shotLanguage: { shot_size: '中景', camera_angle: '平视', environment: '旧修理铺', lighting: '暖黄顶灯', subject_action: '两人对话' },
  });
  assert.ok(prompt.includes('视频时长：4秒'));
  assert.ok(prompt.includes('镜头运动：缓慢推近'));
  assert.ok(prompt.includes('景别：中景'));
  assert.ok(prompt.includes('场景：旧修理铺'));
  assert.ok(prompt.includes('画面内容：两人对话'));
  assert.ok(prompt.includes('负面提示词：变形、水印'));
});

test('状态判定与产物提取', () => {
  assert.equal(isGrsaiTerminal('succeeded'), true);
  assert.equal(isGrsaiTerminal('failed'), true);
  assert.equal(isGrsaiTerminal('running'), false);
  assert.equal(isGrsaiFailed('violation'), true);
  assert.equal(isGrsaiFailed('failed'), true);
  assert.equal(isGrsaiFailed('succeeded'), false);
  assert.equal(pickGrsaiArtifact({ results: [{ url: 'http://x/v.mp4' }] }), 'http://x/v.mp4');
  assert.equal(pickGrsaiArtifact({}), undefined);
});

// ---------- 端到端契约测试 ----------

interface Hit { method: string; path: string; body: string }

function startFakeGrsai(hits: Hit[]): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    let polls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const path = req.url ?? '';
        hits.push({ method: req.method ?? 'GET', path, body });
        if (path.startsWith('/v1/api/generate')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'task-grsai-1', status: 'running' }));
          return;
        }
        if (path.startsWith('/v1/api/result')) {
          polls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          if (polls < 2) {
            res.end(JSON.stringify({ id: 'task-grsai-1', status: 'running', progress: 40 }));
          } else {
            res.end(JSON.stringify({
              id: 'task-grsai-1', status: 'succeeded', progress: 100,
              results: [{ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v.mp4` }],
            }));
          }
          return;
        }
        if (path === '/v.mp4') {
          res.writeHead(200, { 'content-type': 'video/mp4' });
          res.end(Buffer.from('MP4'));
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

test('grsai 适配器端到端：提交(480p/async) -> 轮询 -> 下载', async () => {
  const hits: Hit[] = [];
  const gw = await startFakeGrsai(hits);
  try {
    const adapter = createGrsaiVideoAdapter({ baseUrl: gw.url, apiKey: 'k', resolution: '480p', pollIntervalMs: 10, timeoutMs: 5000 }, MODEL);
    assert.equal(adapter.kind, 'grsai');
    const result = await adapter.generate({
      prompt: '镜头提示词',
      motion: '缓推',
      duration_sec: 4,
      fps: 24,
      width: 864,
      height: 480,
      aspect_ratio: '16:9',
      seed: 7,
      model_id: 'm1',
      provider_id: 'p1',
    });
    assert.equal(result.provider_task_id, 'task-grsai-1');
    assert.equal(result.duration, 4);
    assert.ok(result.media_id);
    // 文件名用任务 id，避免同 seed 覆盖
    assert.ok(result.media_uri.length > 0);

    const submit = hits.find((h) => h.path === '/v1/api/generate');
    assert.ok(submit);
    const body = JSON.parse(submit.body) as Record<string, unknown>;
    assert.equal(body.model, 'minimax-h3');
    assert.equal(body.resolution, '480p');
    assert.equal(body.duration, 4);
    assert.equal(body.replyType, 'async');
    assert.equal(body.aspectRatio, 'landscape');
    assert.ok(hits.some((h) => h.path.startsWith('/v1/api/result')));
  } finally {
    await gw.close();
  }
});

test('grsai 适配器：480p 下超过 15 秒显式报错（不静默截断）', async () => {
  const gw = await startFakeGrsai([]);
  try {
    const adapter = createGrsaiVideoAdapter({ baseUrl: gw.url, resolution: '480p' }, MODEL);
    await assert.rejects(
      () => adapter.generate({
        prompt: 'P', duration_sec: 20, fps: 24, width: 864, height: 480,
        model_id: 'm1', provider_id: 'p1',
      }),
      /超过模型.*上限 15s/,
    );
  } finally {
    await gw.close();
  }
});
