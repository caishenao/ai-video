import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { MEDIA_DIR, MEDIA_STORAGE_MODE, S3_STORAGE_CONFIG, TMP_DIR } from '../../config.js';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type { MediaAsset, Workspace } from '../../domain/types.js';
import { createMediaStorage, normalizeMediaKey, type MediaStorage } from './mediaStorage.js';

export const mediaStorage: MediaStorage = createMediaStorage({
  mode: MEDIA_STORAGE_MODE,
  mediaDir: MEDIA_DIR,
  ...S3_STORAGE_CONFIG,
});

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.srt': 'text/plain',
};

export function mimeFor(filename: string): string {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

function localPathForKey(key: string): string {
  const root = path.resolve(MEDIA_DIR);
  const target = path.resolve(root, normalizeMediaKey(key).slice('media/'.length));
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error('非法媒体路径');
  return target;
}

export function mediaUrl(storageUri: string): string {
  return `/media/${normalizeMediaKey(storageUri).slice('media/'.length)}`;
}

export async function mediaDownloadUrl(
  storageUri: string,
  method: 'GET' | 'HEAD' = 'GET',
  download = false,
): Promise<string> {
  const key = normalizeMediaKey(storageUri);
  const disposition = download ? `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(key))}` : undefined;
  return mediaStorage.signRead(key, S3_STORAGE_CONFIG.signedUrlTtlSeconds, method, disposition);
}

export async function mediaStorageExists(storageUri: string): Promise<boolean> {
  return mediaStorage.exists(normalizeMediaKey(storageUri));
}

export async function initializeMediaStorage(): Promise<void> {
  await mediaStorage.ensureReady();
  if (mediaStorage.mode !== 's3') return;

  const existingMedia = col<MediaAsset>('media_assets').all();
  let migrated = 0;
  for (const media of existingMedia) {
    const key = normalizeMediaKey(media.storage_uri);
    if (await mediaStorage.exists(key)) continue;
    const sourcePath = localPathForKey(key);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(sourcePath);
    } catch {
      throw new Error(`MinIO 中缺少对象，且本地文件不存在：${media.storage_uri}`);
    }
    await mediaStorage.put(key, fs.createReadStream(sourcePath), media.mime, stat.size);
    migrated += 1;
  }
  if (migrated > 0) console.log(`[media] 已迁移 ${migrated} 个本地媒体对象到 S3`);
}

export interface MediaFileLease {
  path: string;
  cleanup(): Promise<void>;
}

async function materializeMediaFile(storageUri: string): Promise<MediaFileLease> {
  const key = normalizeMediaKey(storageUri);
  const localPath = mediaStorage.localPath(key);
  if (localPath) return { path: localPath, cleanup: async () => {} };

  const filePath = path.join(TMP_DIR, `media_${crypto.randomUUID()}${path.extname(key)}`);
  await fs.promises.mkdir(TMP_DIR, { recursive: true });
  try {
    await pipeline(await mediaStorage.read(key), fs.createWriteStream(filePath));
  } catch (error) {
    await fs.promises.rm(filePath, { force: true });
    throw error;
  }
  return { path: filePath, cleanup: async () => { await fs.promises.rm(filePath, { force: true }); } };
}

export async function withMediaFiles<T>(
  storageUris: Array<string | null | undefined>,
  callback: (paths: Array<string | undefined>) => Promise<T>,
): Promise<T> {
  const leases: MediaFileLease[] = [];
  const paths: Array<string | undefined> = [];
  try {
    for (const storageUri of storageUris) {
      if (!storageUri) {
        paths.push(undefined);
        continue;
      }
      const lease = await materializeMediaFile(storageUri);
      leases.push(lease);
      paths.push(lease.path);
    }
    return await callback(paths);
  } finally {
    await Promise.all(leases.map((lease) => lease.cleanup()));
  }
}

export async function withMediaFile<T>(storageUri: string, callback: (filePath: string) => Promise<T>): Promise<T> {
  return withMediaFiles([storageUri], (paths) => callback(paths[0]!));
}

export function detectMediaType(mime: string): MediaAsset['media_type'] {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('model/') || /\.(glb|gltf|obj|usdz)$/i.test(mime)) return 'model';
  return 'document';
}

function createMediaRecord(
  workspaceId: string,
  filename: string,
  storageUri: string,
  mime: string,
  size: number,
  checksum: string,
  opts: { provenance?: MediaAsset['provenance']; width?: number; height?: number; duration?: number; fps?: number },
): MediaAsset {
  return col<MediaAsset>('media_assets').insert({
    id: newId('media'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: workspaceId,
    media_type: detectMediaType(mime),
    storage_uri: storageUri,
    mime,
    filename,
    size,
    checksum,
    provenance: opts.provenance,
    width: opts.width,
    height: opts.height,
    duration: opts.duration,
    fps: opts.fps,
  });
}

async function persistMediaObject(
  workspaceId: string,
  filename: string,
  storageUri: string,
  mime: string,
  size: number,
  checksum: string,
  body: Buffer | import('node:stream').Readable,
  opts: { provenance?: MediaAsset['provenance']; width?: number; height?: number; duration?: number; fps?: number },
): Promise<MediaAsset> {
  await mediaStorage.put(storageUri, body, mime, size);
  try {
    return createMediaRecord(workspaceId, filename, storageUri, mime, size, checksum, opts);
  } catch (error) {
    try { await mediaStorage.delete(storageUri); } catch { /* preserve the metadata error */ }
    throw error;
  }
}

/** 保存字节流为媒体资产记录 */
export async function saveMediaBuffer(
  workspaceId: string,
  filename: string,
  data: Buffer,
  opts: { provenance?: MediaAsset['provenance']; width?: number; height?: number; duration?: number; fps?: number } = {},
): Promise<MediaAsset> {
  const safeName = filename.replace(/[^\w.\-\u4e00-\u9fff]/g, '_');
  const month = new Date().toISOString().slice(0, 7).replace('-', '');
  const storageUri = `media/${month}/${newId('m').slice(2)}_${safeName}`;
  const mime = mimeFor(safeName);
  const checksum = crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
  return persistMediaObject(workspaceId, safeName, storageUri, mime, data.length, checksum, data, opts);
}

export async function saveMediaFile(
  workspaceId: string,
  filename: string,
  filePath: string,
  opts: { provenance?: MediaAsset['provenance']; width?: number; height?: number; duration?: number; fps?: number } = {},
): Promise<MediaAsset> {
  const safeName = filename.replace(/[^\w.\-一-鿿]/g, '_');
  const stat = await fs.promises.stat(filePath);
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  const checksum = hash.digest('hex').slice(0, 16);
  const month = new Date().toISOString().slice(0, 7).replace('-', '');
  const storageUri = `media/${month}/${newId('m').slice(2)}_${safeName}`;
  const mime = mimeFor(safeName);
  return persistMediaObject(workspaceId, safeName, storageUri, mime, stat.size, checksum, fs.createReadStream(filePath), opts);
}

export function getMedia(mediaId: string): MediaAsset | undefined {
  return col<MediaAsset>('media_assets').get(mediaId);
}

export function defaultWorkspaceId(): string {
  const ws = col<Workspace>('workspaces').all()[0];
  if (!ws) throw new Error('工作空间未初始化');
  return ws.id;
}

// ---------- ffmpeg / ffprobe 封装 ----------

function run(cmd: string, args: string[], timeoutMs = 300000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} 超时`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export async function ffmpegAvailable(): Promise<boolean> {
  try {
    const r = await run('ffmpeg', ['-version'], 10000);
    return r.code === 0;
  } catch {
    return false;
  }
}

export interface VideoMeta {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

export async function probeVideo(file: string): Promise<VideoMeta> {
  const r = await run('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) throw new Error(`ffprobe 失败: ${r.stderr.slice(0, 200)}`);
  const json = JSON.parse(r.stdout) as {
    streams: Array<{ codec_type: string; width?: number; height?: number; avg_frame_rate?: string; duration?: string }>;
    format: { duration?: string };
  };
  const v = json.streams.find((s) => s.codec_type === 'video');
  const a = json.streams.find((s) => s.codec_type === 'audio');
  let fps = 24;
  if (v?.avg_frame_rate && /^\d+\/\d+$/.test(v.avg_frame_rate)) {
    const [n, d] = v.avg_frame_rate.split('/').map(Number);
    if (d > 0) fps = n / d;
  }
  return {
    duration: Number(json.format.duration ?? v?.duration ?? 0),
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    fps,
    hasAudio: Boolean(a),
  };
}

/** 帧序列 -> MP4（Mock 文生视频/图生视频） */
export async function framesToVideo(
  framesDir: string,
  framePattern: string,
  fps: number,
  outPath: string,
  opts: { audioWav?: string } = {},
): Promise<void> {
  const args = [
    '-y',
    '-framerate', String(fps),
    '-i', path.join(framesDir, framePattern),
  ];
  if (opts.audioWav) {
    args.push('-i', opts.audioWav, '-c:a', 'aac', '-shortest');
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-movflags', '+faststart', outPath);
  const r = await run('ffmpeg', args, 300000);
  if (r.code !== 0) throw new Error(`ffmpeg 帧合成失败: ${r.stderr.slice(-400)}`);
}

/** 视频转绘（模拟风格化变换）：滤镜处理视频，按音频策略处理音轨 */
export async function stylizeVideo(
  srcPath: string,
  outPath: string,
  opts: {
    strength: number; // 0-1 风格强度
    audioStrategy: 'keep_original' | 'silent' | 'character_voice' | 'custom_track';
    voiceWavPath?: string;
    customAudioPath?: string;
  },
): Promise<void> {
  const args = ['-y', '-i', srcPath];
  const hueShift = Math.round(opts.strength * 90) - 30;
  const sat = 1 + opts.strength * 0.6;
  args.push('-vf', `hue=h=${hueShift}:s=${sat.toFixed(2)},eq=brightness=${(opts.strength * 0.04).toFixed(3)}`);
  switch (opts.audioStrategy) {
    case 'keep_original':
      args.push('-c:a', 'copy'); // 不重编码音频，优先保证同步
      break;
    case 'silent':
      args.push('-an');
      break;
    case 'character_voice':
      if (opts.voiceWavPath) args.push('-i', opts.voiceWavPath, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-shortest');
      else args.push('-an');
      break;
    case 'custom_track':
      if (opts.customAudioPath) args.push('-i', opts.customAudioPath, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-shortest');
      else args.push('-an');
      break;
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-movflags', '+faststart', outPath);
  const r = await run('ffmpeg', args, 600000);
  if (r.code !== 0) throw new Error(`ffmpeg 转绘失败: ${r.stderr.slice(-400)}`);
}

/** 时间线导出：多片段 trim + 拼接 + 音轨/字幕 */
export async function renderTimeline(
  clips: Array<{ storageUri: string; sourceIn: number; sourceOut: number; volume?: number }>,
  outPath: string,
  opts: { srtPath?: string; burnSubtitle?: boolean; videoFormat?: { width: number; height: number; fps: number } } = {},
): Promise<void> {
  if (clips.length === 0) throw new Error('时间线没有任何片段');
  const segFiles: string[] = [];
  const listFile = path.join(TMP_DIR, `concat_${crypto.randomUUID()}.txt`);
  const format = opts.videoFormat;
  if (format && (!Number.isInteger(format.width) || format.width <= 0 || !Number.isInteger(format.height) || format.height <= 0
    || format.width % 2 || format.height % 2 || !Number.isFinite(format.fps) || format.fps <= 0)) {
    throw new Error('导出尺寸需要为正偶数，帧率需要大于 0');
  }
  const videoFilter = format
    ? `scale=${format.width}:${format.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${format.width}:${format.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${format.fps}`
    : undefined;
  try {
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      const segPath = path.join(TMP_DIR, `seg_${crypto.randomUUID()}_${i}.mp4`);
      segFiles.push(segPath);
      const dur = Math.max(0.1, c.sourceOut - c.sourceIn);
      await withMediaFile(c.storageUri, async (mediaPath) => {
        const args = ['-y', '-ss', c.sourceIn.toFixed(3), '-i', mediaPath];
        const audioFilters = c.volume == null ? [] : [`volume=${c.volume}`];
        if (videoFilter) {
          const { hasAudio } = await probeVideo(mediaPath);
          if (!hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          args.push('-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0', '-vf', videoFilter);
          audioFilters.push('apad');
        }
        args.push('-t', dur.toFixed(3));
        if (audioFilters.length) args.push('-af', audioFilters.join(','));
        args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-c:a', 'aac', '-ar', '48000', '-ac', '2', segPath);
        const r = await run('ffmpeg', args, 600000);
        if (r.code !== 0) throw new Error(`片段 ${i} 处理失败: ${r.stderr.slice(-300)}`);
      });
    }
    fs.writeFileSync(listFile, segFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf-8');
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];
    if (opts.srtPath && opts.burnSubtitle) {
      const srtEscaped = opts.srtPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
      args.push('-vf', `subtitles='${srtEscaped}'`);
    }
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', outPath);
    const r2 = await run('ffmpeg', args, 600000);
    if (r2.code !== 0) throw new Error(`拼接失败: ${r2.stderr.slice(-300)}`);
  } finally {
    for (const file of [...segFiles, listFile]) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
}

/** 从视频抽帧 */
export async function extractFrames(videoPath: string, outDir: string, everyNSeconds = 1, limit = 12): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const r = await run(
    'ffmpeg',
    ['-y', '-i', videoPath, '-vf', `fps=1/${everyNSeconds}`, '-frames:v', String(limit), path.join(outDir, 'frame_%03d.png')],
    120000,
  );
  if (r.code !== 0) throw new Error(`抽帧失败: ${r.stderr.slice(-300)}`);
  return fs.readdirSync(outDir).filter((f) => f.endsWith('.png')).map((f) => path.join(outDir, f));
}

/** 写 SRT 字幕文件 */
export function writeSrtFile(subtitles: Array<{ index: number; start: number; end: number; text: string }>, outPath: string): void {
  const fmt = (s: number) => {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  const content = subtitles
    .map((s) => `${s.index}\n${fmt(s.start)} --> ${fmt(s.end)}\n${s.text}\n`)
    .join('\n');
  fs.writeFileSync(outPath, content, 'utf-8');
}
