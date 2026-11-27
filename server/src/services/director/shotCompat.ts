/**
 * 镜头数据兼容层 —— PRD《时长驱动的分镜生成》§4.3。
 *
 * 新镜头以 `duration_frames`（帧）为时长的唯一真源；存量数据只有秒制 `duration`。
 * 读取时统一回填，保证前端与下游拿到一致的帧级数据。
 */
import { col } from '../../core/store.js';
import type { Shot } from '../../domain/types.js';
import { secondsToFrames } from '../duration/budget.js';

export const DEFAULT_FPS = 24;

/** 单个镜头归一化（不改库，仅返回补齐后的视图） */
export function normalizeShot(shot: Shot, projectFps?: number): Shot {
  const fps = shot.fps || projectFps || DEFAULT_FPS;
  if (typeof shot.duration_frames === 'number' && shot.duration_frames > 0) {
    return { ...shot, fps };
  }
  const frames = secondsToFrames(Number(shot.duration ?? 3), fps);
  return {
    ...shot,
    fps,
    duration_frames: frames,
    duration: Math.round((frames / fps) * 100) / 100,
    continuity_type: shot.continuity_type ?? 'CUT',
    budget_source: shot.budget_source ?? 'manual',
  };
}

/** 批量归一化 */
export function normalizeShots(shots: Shot[], projectFps?: number): Shot[] {
  return shots.map((s) => normalizeShot(s, projectFps));
}

/**
 * 库内回填（幂等）：把存量镜头的帧级字段写入数据库。
 * 服务启动时调用一次，之后新增镜头一律带帧级字段。
 */
export function backfillShotFrames(): number {
  const shots = col<Shot>('shots').all();
  let patched = 0;
  for (const shot of shots) {
    if (typeof shot.duration_frames === 'number' && shot.duration_frames > 0 && shot.fps) continue;
    const fps = shot.fps || DEFAULT_FPS;
    const frames = secondsToFrames(Number(shot.duration ?? 3), fps);
    col<Shot>('shots').update(shot.id, {
      duration_frames: frames,
      fps,
      duration: Math.round((frames / fps) * 100) / 100,
      continuity_type: shot.continuity_type ?? 'CUT',
      budget_source: shot.budget_source ?? 'manual',
    });
    patched += 1;
  }
  return patched;
}
