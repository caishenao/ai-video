/**
 * LVP 时间线与成片渲染 —— PRD §5.8/5.9/5.10。
 * - 帧级时间码（fps 固定），时间线/片段以帧保存
 * - 时间线片段引用具体 Generation 的输出媒体；删除片段不删源；替换不覆盖历史
 * - 渲染前预检（缺失媒体/空洞/规格兼容）；渲染时逐片段归一化（缩放/补边/统一帧率）后拼接，
 *   对白 TTS 按帧位置混音，字幕可烧录；完成后二次检查并记录导出历史
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { TMP_DIR } from '../../config.js';
import { registerHandler, type TaskContext } from '../tasks/taskEngine.js';
import { submitTask } from '../tasks/taskEngine.js';
import { getProject, resolutionSize } from './plan.js';
import { shotsOfPlan } from './plan.js';
import { approvedGenerationMedia, latestAttemptOf } from './shoot.js';
import { genTts } from '../gen/genRuntime.js';
import { getMedia, mediaStorageExists, withMediaFile, withMediaFiles, saveMediaFile, defaultWorkspaceId, writeSrtFile, probeVideo } from '../media/mediaService.js';
import type {
  LongVideoProject, VideoAudioSegment, VideoRenderJob, VideoTimeline, VideoTimelineClip, VideoTrack,
} from '../../domain/lvp.js';

// ==================== 时间线 ====================

export function getOrCreateTimeline(projectId: string): { timeline: VideoTimeline; tracks: VideoTrack[] } {
  const project = getProject(projectId);
  let timeline = col<VideoTimeline>('video_timelines')
    .find((t) => t.project_id === projectId)
    .sort((a, b) => b.version_no - a.version_no)[0];
  if (!timeline) {
    timeline = col<VideoTimeline>('video_timelines').insert({
      id: newId('vtl'),
      created_at: nowIso(),
      updated_at: nowIso(),
      project_id: projectId,
      version_no: 1,
      fps: project.fps,
      duration_frames: 0,
      status: 'draft',
    } satisfies VideoTimeline);
    col<VideoTrack>('video_tracks').insert({ id: newId('vtrk'), created_at: nowIso(), updated_at: nowIso(), timeline_id: timeline.id, track_type: 'video', name: '视频轨', order_no: 1 } as VideoTrack);
    col<VideoTrack>('video_tracks').insert({ id: newId('vtrk'), created_at: nowIso(), updated_at: nowIso(), timeline_id: timeline.id, track_type: 'dialogue', name: '对白/旁白轨', order_no: 2, volume: 1 } as VideoTrack);
    col<VideoTrack>('video_tracks').insert({ id: newId('vtrk'), created_at: nowIso(), updated_at: nowIso(), timeline_id: timeline.id, track_type: 'subtitle', name: '字幕轨', order_no: 3 } as VideoTrack);
  }
  const tracks = col<VideoTrack>('video_tracks').find((t) => t.timeline_id === timeline.id).sort((a, b) => a.order_no - b.order_no);
  return { timeline, tracks };
}

export function timelineClips(timelineId: string): VideoTimelineClip[] {
  const tracks = col<VideoTrack>('video_tracks').find((t) => t.timeline_id === timelineId);
  const trackIds = new Set(tracks.map((t) => t.id));
  return col<VideoTimelineClip>('video_timeline_clips')
    .find((c) => trackIds.has(c.track_id))
    .sort((a, b) => a.timeline_start_frame - b.timeline_start_frame);
}

/** 自动装配：按镜头顺序把已批准（APPROVED+selected）Generation 加入视频轨 */
export function assembleTimeline(projectId: string): { timeline: VideoTimeline; clips: VideoTimelineClip[]; missing: string[] } {
  const project = getProject(projectId);
  if (!project.active_plan_version_id) throw new Error('没有已确认计划');
  const { timeline, tracks } = getOrCreateTimeline(projectId);
  const videoTrack = tracks.find((t) => t.track_type === 'video')!;
  // 清空旧的视频轨片段（片段引用不删源）
  for (const c of timelineClips(timeline.id).filter((c) => c.track_id === videoTrack.id)) {
    col('video_timeline_clips').delete(c.id);
  }
  const shots = shotsOfPlan(project.active_plan_version_id).filter((s) => s.status !== 'CANCELLED');
  const missing: string[] = [];
  let cursor = 0;
  const clips: VideoTimelineClip[] = [];
  for (const shot of shots) {
    const approved = approvedGenerationMedia(shot.id);
    if (!approved) {
      missing.push(shot.shot_code);
      continue;
    }
    const clip = col<VideoTimelineClip>('video_timeline_clips').insert({
      id: newId('vclip'),
      created_at: nowIso(),
      updated_at: nowIso(),
      track_id: videoTrack.id,
      timeline_id: timeline.id,
      source_generation_id: approved.generation.id,
      media_id: approved.mediaId,
      timeline_start_frame: cursor,
      source_in_frame: 0,
      source_out_frame: shot.planned_duration_frames,
      transition: null,
      clip_props_json: { volume: 1, label: shot.shot_code },
    } satisfies VideoTimelineClip);
    clips.push(clip);
    cursor += shot.planned_duration_frames;
  }
  col<VideoTimeline>('video_timelines').update(timeline.id, { duration_frames: cursor });
  if (project.status === 'REVIEWING' || project.status === 'PARTIAL' || project.status === 'GENERATING') {
    col<LongVideoProject>('long_video_projects').update(projectId, { status: 'EDITING' });
  }
  return { timeline: col<VideoTimeline>('video_timelines').get(timeline.id)!, clips, missing };
}

/** 更新时间线剪辑决策（排序/修剪/删除）——只写决策，不动源媒体 */
export function updateTimelineClips(timelineId: string, clipsInput: Array<Partial<VideoTimelineClip> & { id: string }>): { timeline: VideoTimeline; clips: VideoTimelineClip[] } {
  const timeline = col<VideoTimeline>('video_timelines').get(timelineId);
  if (!timeline) throw new Error('时间线不存在');
  for (const input of clipsInput) {
    const clip = col<VideoTimelineClip>('video_timeline_clips').get(input.id);
    if (!clip || clip.timeline_id !== timelineId) continue;
    const patch: Partial<VideoTimelineClip> = {};
    if (input.timeline_start_frame != null && input.timeline_start_frame >= 0) patch.timeline_start_frame = Math.round(input.timeline_start_frame);
    if (input.source_in_frame != null && input.source_in_frame >= 0) patch.source_in_frame = Math.round(input.source_in_frame);
    if (input.source_out_frame != null && input.source_out_frame > (patch.source_in_frame ?? clip.source_in_frame)) patch.source_out_frame = Math.round(input.source_out_frame);
    if (input.transition !== undefined) patch.transition = input.transition;
    if (input.clip_props_json !== undefined) patch.clip_props_json = input.clip_props_json;
    col<VideoTimelineClip>('video_timeline_clips').update(clip.id, patch);
  }
  const clips = timelineClips(timelineId);
  const duration = clips.filter((c) => c.track_id === col<VideoTrack>('video_tracks').find((t) => t.timeline_id === timelineId && t.track_type === 'video')[0]?.id)
    .reduce((mx, c) => Math.max(mx, c.timeline_start_frame + (c.source_out_frame - c.source_in_frame)), 0);
  col<VideoTimeline>('video_timelines').update(timelineId, { duration_frames: duration, version_no: timeline.version_no + 1 });
  return { timeline: col<VideoTimeline>('video_timelines').get(timelineId)!, clips };
}

// ==================== 对白音频 ====================

export function addDialogueSegment(projectId: string, input: { audio_type: VideoAudioSegment['audio_type']; text?: string; character_id?: string; start_frame: number; duration_frames: number }): VideoAudioSegment {
  const project = getProject(projectId);
  const { timeline } = getOrCreateTimeline(projectId);
  const segment = col<VideoAudioSegment>('video_audio_segments').insert({
    id: newId('vaud'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: projectId,
    timeline_id: timeline.id,
    character_id: input.character_id ?? null,
    audio_type: input.audio_type,
    text: input.text,
    start_frame: Math.max(0, Math.round(input.start_frame)),
    duration_frames: Math.max(1, Math.round(input.duration_frames)),
    media_id: null,
    status: 'draft',
  } satisfies VideoAudioSegment);
  void project;
  return segment;
}

export function generateDialogueTts(segmentId: string): { task_id: string } {
  const segment = col<VideoAudioSegment>('video_audio_segments').get(segmentId);
  if (!segment) throw new Error('音频段不存在');
  if (!segment.text?.trim()) throw new Error('对白文本为空');
  const task = submitTask({
    task_type: 'lvp.dialogue_tts',
    queue: 'GPU-AUDIO',
    input: { segment_id: segmentId },
    project_id: segment.project_id,
    idempotency_key: `lvpaud:${segmentId}:${segment.updated_at}`,
  });
  return { task_id: task.id };
}

// ==================== 预检 ====================

export interface PreflightReport {
  ok: boolean;
  items: Array<{ level: 'error' | 'warn'; message: string }>;
  stats: { duration_seconds: number; clips: number; missing_media: number; dialogue_segments: number; ready_audio: number };
}

export async function preflightTimeline(projectId: string): Promise<PreflightReport> {
  const project = getProject(projectId);
  const { timeline, tracks } = getOrCreateTimeline(projectId);
  const videoTrack = tracks.find((t) => t.track_type === 'video')!;
  const clips = timelineClips(timeline.id).filter((c) => c.track_id === videoTrack.id);
  const items: PreflightReport['items'] = [];
  if (clips.length === 0) items.push({ level: 'error', message: '时间线视频轨没有任何片段，请先装配已审核镜头' });
  let missingMedia = 0;
  let prevEnd = 0;
  for (const clip of clips.sort((a, b) => a.timeline_start_frame - b.timeline_start_frame)) {
    const media = getMedia(clip.media_id);
    if (!media || !(await mediaStorageExists(media.storage_uri))) {
      missingMedia += 1;
      items.push({ level: 'error', message: `片段 ${clip.clip_props_json?.label ?? clip.id} 的媒体缺失（Generation ${clip.source_generation_id?.slice(0, 10)}）` });
      continue;
    }
    if (clip.timeline_start_frame > prevEnd + 1) {
      items.push({ level: 'warn', message: `时间线在 ${(prevEnd / project.fps).toFixed(1)}s 处存在空洞（${((clip.timeline_start_frame - prevEnd) / project.fps).toFixed(1)}s）` });
    }
    prevEnd = Math.max(prevEnd, clip.timeline_start_frame + (clip.source_out_frame - clip.source_in_frame));
  }
  const audioSegs = col<VideoAudioSegment>('video_audio_segments').find((a) => a.project_id === projectId);
  const readyAudio = audioSegs.filter((a) => a.media_id).length;
  for (const seg of audioSegs.filter((a) => a.audio_type === 'dialogue' && !a.media_id)) {
    items.push({ level: 'warn', message: `对白段 @${(seg.start_frame / project.fps).toFixed(1)}s 尚未生成 TTS 音频` });
  }
  for (const seg of audioSegs) {
    if (seg.start_frame + seg.duration_frames > timeline.duration_frames) {
      items.push({ level: 'warn', message: `音频段超出时间线时长（@${(seg.start_frame / project.fps).toFixed(1)}s）` });
    }
  }
  return {
    ok: items.every((i) => i.level !== 'error'),
    items,
    stats: {
      duration_seconds: Math.round((timeline.duration_frames / project.fps) * 10) / 10,
      clips: clips.length,
      missing_media: missingMedia,
      dialogue_segments: audioSegs.length,
      ready_audio: readyAudio,
    },
  };
}

// ==================== 渲染 ====================

function run(cmd: string, args: string[], timeoutMs = 900000): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} 超时`));
    }, timeoutMs);
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr });
    });
  });
}

export async function createRenderJob(projectId: string): Promise<{ job: VideoRenderJob; task_id: string }> {
  const project = getProject(projectId);
  const pre = await preflightTimeline(projectId);
  const { timeline } = getOrCreateTimeline(projectId);
  const size = resolutionSize(project.resolution, project.aspect_ratio);
  const job = col<VideoRenderJob>('video_render_jobs').insert({
    id: newId('vrender'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: projectId,
    timeline_id: timeline.id,
    timeline_version_no: timeline.version_no,
    render_profile_json: { resolution: project.resolution, fps: project.fps, width: size.width, height: size.height, format: 'mp4/h264/aac', burn_subtitle: true },
    status: 'Queued',
    progress: 0,
    preflight_report: pre.items,
  } satisfies VideoRenderJob);
  if (!pre.ok) {
    col<VideoRenderJob>('video_render_jobs').update(job.id, { status: 'Failed', error_message: `预检未通过：${pre.items.find((i) => i.level === 'error')?.message}`, ended_at: nowIso() });
    throw new Error(`渲染预检未通过：${pre.items.filter((i) => i.level === 'error').map((i) => i.message).join('；')}`);
  }
  const task = submitTask({
    task_type: 'lvp.render',
    queue: 'CPU-MEDIA',
    input: { render_job_id: job.id },
    project_id: projectId,
    idempotency_key: `lvprender:${job.id}`,
    max_retries: 0,
  });
  col<LongVideoProject>('long_video_projects').update(projectId, { status: 'RENDERING' });
  return { job, task_id: task.id };
}

export function registerLvpRenderHandler(): void {
  registerHandler('lvp.render', 'CPU-MEDIA', async (ctx: TaskContext, input: Record<string, unknown>) => {
    const jobId = String(input['render_job_id']);
    const job = col<VideoRenderJob>('video_render_jobs').get(jobId);
    if (!job) throw new Error('渲染任务不存在');
    const project = getProject(job.project_id);
    const { timeline, tracks } = getOrCreateTimeline(job.project_id);
    const videoTrack = tracks.find((t) => t.track_type === 'video')!;
    const clips = timelineClips(timeline.id).filter((c) => c.track_id === videoTrack.id).sort((a, b) => a.timeline_start_frame - b.timeline_start_frame);
    if (clips.length === 0) throw new Error('时间线为空');
    const size = job.render_profile_json;
    const fps = job.render_profile_json.fps;

    ctx.setProgress(5, '预处理：逐片段归一化（缩放/补边/统一帧率）');
    // 时间线起点可能与片段顺序不完全连续：按 timeline_start 生成黑场填充？MVP：按排序紧密拼接并按 timeline_start 对齐插入黑场
    const segDir = path.join(TMP_DIR, `lvp_render_${jobId.slice(-8)}`);
    fs.mkdirSync(segDir, { recursive: true });
    const segFiles: string[] = [];
    let cursor = 0;
    try {
      for (const [i, clip] of clips.entries()) {
        ctx.throwIfCancelled();
        const media = getMedia(clip.media_id);
        if (!media) throw new Error(`片段媒体缺失：${clip.clip_props_json?.label ?? clip.id}`);
        const gapFrames = clip.timeline_start_frame - cursor;
        if (gapFrames > 0) {
          const gapSec = gapFrames / fps;
          const gapFile = path.join(segDir, `gap_${i}.mp4`);
          const gr = await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=black:s=${size.width}x${size.height}:d=${gapSec.toFixed(3)}:r=${fps}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', gapFile]);
          if (gr.code !== 0) throw new Error(`黑场生成失败: ${gr.stderr.slice(-200)}`);
          segFiles.push(gapFile);
        }
        const inSec = clip.source_in_frame / fps;
        const outSec = clip.source_out_frame / fps;
        const durSec = Math.max(0.2, outSec - inSec);
        const segFile = path.join(segDir, `seg_${String(i).padStart(3, '0')}.mp4`);
        ctx.log(`归一化片段 ${clip.clip_props_json?.label ?? i}：${durSec.toFixed(1)}s -> ${size.width}x${size.height}@${fps}`);
        await withMediaFile(media.storage_uri, async (mediaPath) => {
          const r = await run('ffmpeg', [
            '-y', '-ss', inSec.toFixed(3), '-i', mediaPath, '-t', durSec.toFixed(3),
            '-vf', `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease,pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setpts=PTS-STARTPTS`,
            '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', segFile,
          ], 600000);
          if (r.code !== 0) throw new Error(`片段 ${i} 归一化失败: ${r.stderr.slice(-260)}`);
        });
        segFiles.push(segFile);
        cursor = clip.timeline_start_frame + (clip.source_out_frame - clip.source_in_frame);
        ctx.setProgress(5 + Math.round(((i + 1) / clips.length) * 55), `预处理：${i + 1}/${clips.length} 片段完成`);
      }

      // 对白/旁白 TTS 混音
      ctx.setProgress(66, '音频：对白 TTS 混音');
      const segments = col<VideoAudioSegment>('video_audio_segments').find((a) => a.project_id === job.project_id && a.media_id != null).sort((a, b) => a.start_frame - b.start_frame);
      let mixedAudio: string | null = null;
      if (segments.length > 0) {
        const mixMedia = segments.map((segment) => segment.media_id ? getMedia(segment.media_id) : null).filter((media) => media != null);
        await withMediaFiles(mixMedia.map((media) => media!.storage_uri), async (audioPaths) => {
          const mixInputs: string[] = [];
          const mixFilters: string[] = [];
          let idx = 0;
          for (const [i, seg] of segments.entries()) {
            if (!seg.media_id) continue;
            const media = getMedia(seg.media_id);
            if (!media) continue;
            mixInputs.push('-i', audioPaths[idx]!);
            const delayMs = Math.round((seg.start_frame / fps) * 1000);
            mixFilters.push(`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${delayMs}|${delayMs}[a${idx}]`);
            idx += 1;
          }
          if (idx > 0) {
            const filterComplex = `${mixFilters.join(';')};${Array.from({ length: idx }, (_, k) => `[a${k}]`).join('')}amix=inputs=${idx}:duration=longest:dropout_transition=0[aout]`;
            const mixFile = path.join(segDir, 'audio_mix.m4a');
            const ar = await run('ffmpeg', ['-y', ...mixInputs, '-filter_complex', filterComplex, '-map', '[aout]', '-c:a', 'aac', mixFile], 300000);
            if (ar.code === 0) mixedAudio = mixFile;
            else ctx.log(`对白混音降级（无音频轨输出）：${ar.stderr.slice(-160)}`, 'warn');
          }
        });
      }

      // 字幕
      ctx.setProgress(74, '字幕：SRT 生成');
      let srtPath: string | undefined;
      const dialogueForSub = segments.filter((s) => s.audio_type === 'dialogue' && Boolean(s.text));
      if (dialogueForSub.length > 0 && job.render_profile_json.burn_subtitle) {
        srtPath = path.join(segDir, 'subs.srt');
        writeSrtFile(dialogueForSub.map((s, i) => ({
          index: i + 1,
          start: s.start_frame / fps,
          end: (s.start_frame + Math.max(s.duration_frames, Math.round((s.text!.length * 0.18) * fps))) / fps,
          text: s.text!,
        })), srtPath);
      }

      // 拼接
      ctx.setProgress(80, '合成：FFmpeg 拼接与编码');
      const listFile = path.join(segDir, 'concat.txt');
      fs.writeFileSync(listFile, segFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf-8');
      const outName = `lvp_export_${job.project_id.slice(-6)}_v${job.timeline_version_no}_${Date.now()}.mp4`;
      const outPath = path.join(segDir, outName);
      const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];
      // 注意：不加 -shortest——音频短于视频时保持视频完整时长（音频流提前结束=静音尾巴）
      if (mixedAudio) args.push('-i', mixedAudio, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac');
      else args.push('-an');
      if (srtPath) {
        const srtEsc = srtPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
        args.push('-vf', `subtitles='${srtEsc}'`);
      }
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-movflags', '+faststart', outPath);
      const rr = await run('ffmpeg', args, 900000);
      if (rr.code !== 0) throw new Error(`成片合成失败: ${rr.stderr.slice(-300)}`);

      // 二次检查
      ctx.setProgress(92, '成片二次检查（可解码/时长/规格/音轨）');
      const meta = await probeVideo(outPath);
      const expectedSec = timeline.duration_frames / fps;
      const checks: string[] = [];
      if (Math.abs(meta.duration - expectedSec) > Math.max(1.5, expectedSec * 0.08)) checks.push(`时长偏差 ${meta.duration.toFixed(1)}s vs ${expectedSec.toFixed(1)}s`);
      if (meta.width !== size.width || meta.height !== size.height) checks.push(`分辨率 ${meta.width}x${meta.height} ≠ ${size.width}x${size.height}`);
      if (checks.length) ctx.log(`二次检查提示：${checks.join('；')}`, 'warn');

      // 登记 + 清理
      ctx.setProgress(97, '交付：登记导出产物');
      const media = await saveMediaFile(defaultWorkspaceId(), outName, outPath, {
        width: meta.width, height: meta.height, duration: meta.duration, fps: meta.fps,
        provenance: { prompt: `长视频成片导出（时间线 v${job.timeline_version_no}）`, params: { clips: clips.length, profile: job.render_profile_json } },
      });
      col<VideoRenderJob>('video_render_jobs').update(jobId, {
        status: 'Succeeded', progress: 100, stage: '完成', output_media_id: media.id, ended_at: nowIso(),
      });
      col<LongVideoProject>('long_video_projects').update(job.project_id, { status: 'COMPLETED' });
      return { output_media_ids: [media.id], media_id: media.id, duration: Math.round(meta.duration * 10) / 10, checks };
    } catch (err) {
      col<VideoRenderJob>('video_render_jobs').update(jobId, {
        status: 'Failed', error_message: (err as Error).message.slice(0, 500), ended_at: nowIso(),
      });
      col<LongVideoProject>('long_video_projects').update(job.project_id, { status: 'EDITING' });
      throw err;
    } finally {
      try { fs.rmSync(segDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
}

export function renderHistory(projectId: string): VideoRenderJob[] {
  return col<VideoRenderJob>('video_render_jobs')
    .find((j) => j.project_id === projectId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
