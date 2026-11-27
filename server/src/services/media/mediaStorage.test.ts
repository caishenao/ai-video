import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMediaStorage, type MediaStorageConfig } from './mediaStorage.js';

const localConfig: MediaStorageConfig = {
  mode: 'local',
  mediaDir: '',
  endpoint: '',
  region: '',
  bucket: '',
  accessKeyId: '',
  secretAccessKey: '',
  forcePathStyle: true,
};

test('local media storage writes, reads, checks, and deletes objects', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-video-media-test-'));
  const storage = createMediaStorage({ ...localConfig, mediaDir: dir });
  const key = `media/test/${randomUUID()}.txt`;
  const content = Buffer.from('local storage contract');
  try {
    await storage.put(key, content, 'text/plain', content.length);
    assert.equal(await storage.exists(key), true);
    const chunks: Buffer[] = [];
    for await (const chunk of await storage.read(key)) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), content);
    await storage.delete(key);
    assert.equal(await storage.exists(key), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const s3Configured = Boolean(process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY && process.env.S3_TEST_ENABLED === 'true');
test('S3-compatible storage writes, reads, signs, and deletes objects', { skip: !s3Configured }, async (t) => {
  const config: MediaStorageConfig = {
    mode: 's3',
    mediaDir: '',
    endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:19000',
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT,
    region: process.env.S3_REGION ?? 'us-east-1',
    bucket: process.env.S3_BUCKET ?? 'ai-video-media',
    accessKeyId: process.env.S3_ACCESS_KEY!,
    secretAccessKey: process.env.S3_SECRET_KEY!,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  };
  // MinIO 未启动时跳过（本地开发可离线跑通其余测试）
  try {
    const probe = await fetch(`${config.endpoint.replace(/\/$/, '')}/`, { signal: AbortSignal.timeout(3000) });
    if (!probe.ok && probe.status >= 500) throw new Error(`S3 端点异常 ${probe.status}`);
  } catch (err) {
    t.skip(`S3 端点不可达（${config.endpoint}）：${(err as Error).message}`);
    return;
  }
  const storage = createMediaStorage(config);
  const key = `media/integration/${randomUUID()}.txt`;
  const content = Buffer.from('S3-compatible media storage contract');
  try {
    await storage.put(key, content, 'text/plain', content.length);
    assert.equal(await storage.exists(key), true);
    const chunks: Buffer[] = [];
    for await (const chunk of await storage.read(key)) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), content);

    const getUrl = await storage.signRead(key, 60);
    const getResponse = await fetch(getUrl);
    assert.equal(getResponse.status, 200);
    assert.deepEqual(Buffer.from(await getResponse.arrayBuffer()), content);
    assert.equal(getResponse.headers.get('content-type'), 'text/plain');

    const downloadUrl = await storage.signRead(key, 60, 'GET', 'attachment; filename="storage-contract.txt"');
    const downloadResponse = await fetch(downloadUrl);
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get('content-disposition') ?? '', /attachment/);

    const headUrl = await storage.signRead(key, 60, 'HEAD');
    const headResponse = await fetch(headUrl, { method: 'HEAD' });
    assert.equal(headResponse.status, 200);
    assert.equal(Number(headResponse.headers.get('content-length')), content.length);
  } finally {
    await storage.delete(key);
  }
  assert.equal(await storage.exists(key), false);
});
