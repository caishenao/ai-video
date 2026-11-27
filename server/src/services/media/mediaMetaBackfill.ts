/**
 * 媒体元数据回填 —— 存量媒体补记宽高/时长/帧率。
 *
 * 背景：早期上传与生成路径未记录图片尺寸，导致：
 * - 前端预览缺少宽高信息
 * - 视频生成无法沿用首帧图分辨率
 */
import { col } from '../../core/store.js';
import { readFile } from 'node:fs/promises';
import type { MediaAsset } from '../../domain/types.js';
import { readPngSize } from '../media/generators.js';
import { withMediaFile, probeVideo } from '../media/mediaService.js';

export async function backfillMediaMeta(limit = 300): Promise<number> {
  const assets = col<MediaAsset>('media_assets').all();
  let patched = 0;
  for (const asset of assets) {
    if (patched >= limit) break;
    if (asset.media_type === 'image' && asset.width && asset.height) continue;
    if (asset.media_type === 'video' && asset.duration) continue;
    try {
      if (asset.media_type === 'image') {
        const buf = await withMediaFile(asset.storage_uri, (p) => readFile(p));
        const size = readPngSize(buf);
        if (!size) continue;
        col<MediaAsset>('media_assets').update(asset.id, { width: size.width, height: size.height });
        patched += 1;
      } else if (asset.media_type === 'video') {
        const meta = await withMediaFile(asset.storage_uri, async (p) => probeVideo(p));
        col<MediaAsset>('media_assets').update(asset.id, {
          width: meta.width, height: meta.height,
          duration: Math.round(meta.duration * 100) / 100,
          fps: meta.fps,
        });
        patched += 1;
      }
    } catch {
      // 读取失败（文件缺失等）跳过
    }
  }
  return patched;
}
