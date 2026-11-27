import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 服务器根目录（server/） */
export const SERVER_ROOT = path.resolve(__dirname, '..');
/** 运行时数据目录：数据库 JSON、媒体文件 */
export const DATA_DIR = path.join(SERVER_ROOT, 'data');
export const DB_DIR = path.join(DATA_DIR, 'db');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');

export const PORT = Number(process.env.PORT ?? 8090);

const mediaStorageMode = process.env.MEDIA_STORAGE ?? 'local';
if (mediaStorageMode !== 'local' && mediaStorageMode !== 's3') {
  throw new Error('MEDIA_STORAGE 仅支持 local 或 s3');
}

export const MEDIA_STORAGE_MODE = mediaStorageMode;
export const S3_STORAGE_CONFIG = {
  endpoint: process.env.S3_ENDPOINT ?? 'http://127.0.0.1:19000',
  publicEndpoint: process.env.S3_PUBLIC_ENDPOINT,
  region: process.env.S3_REGION ?? 'us-east-1',
  bucket: process.env.S3_BUCKET ?? 'ai-video-media',
  accessKeyId: process.env.S3_ACCESS_KEY ?? '',
  secretAccessKey: process.env.S3_SECRET_KEY ?? '',
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  signedUrlTtlSeconds: Number(process.env.S3_PRESIGNED_URL_TTL_SECONDS ?? 900),
};

/** 上传限制（演示环境） */
export const UPLOAD_LIMITS = {
  maxImageMB: 20,
  maxVideoMB: 200,
  maxAudioMB: 30,
  maxModelMB: 100,
};

/** 任务队列并发配置（模拟 GPU/CPU 资源池） */
export const QUEUE_CONCURRENCY: Record<string, number> = {
  'CPU-MEDIA': 2,
  'GPU-VISION': 1,
  'GPU-IMAGE': 2,
  'GPU-VIDEO': 1,
  'GPU-AUDIO': 1,
  'GPU-3D': 1,
};

export function ensureDirs(): void {
  for (const dir of [DATA_DIR, DB_DIR, MEDIA_DIR, TMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
