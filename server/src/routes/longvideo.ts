/** 长视频制作中心路由 —— 对齐 PRD §8（/api/v1/long-video/*，异步返回 taskId，进度走任务 SSE） */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { emit } from '../core/events.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import { defaultWorkspaceId } from '../services/media/mediaService.js';
import {
  generatePlan, validatePlan, confirmPlan, getProject, shotsOfPlan, updateShot, splitShot, deleteShot, addShot,
  aggregateShotProgress, plannedDurationOf, getActivePlan, generationOfShot,
} from '../services/lvp/plan.js';
import {
  availableStrategies, createGeneration, retryGeneration, reviewGeneration, registerLvpHandlers,
  latestAttemptOf,
} from '../services/lvp/shoot.js';
import {
  startOrchestration, pauseOrchestration, resumeOrchestration, cancelOrchestration, latestOrchestration, syncOrchestration,
} from '../services/lvp/orchestrator.js';
import {
  getOrCreateTimeline, assembleTimeline, updateTimelineClips, addDialogueSegment, generateDialogueTts,
  preflightTimeline, createRenderJob, registerLvpRenderHandler, renderHistory, timelineClips,
} from '../services/lvp/render.js';
import type {
  LongVideoProject, VideoAudioSegment, VideoGeneration, VideoPlanVersion, VideoShot, VideoTimelineClip,
} from '../domain/lvp.js';

export const longVideoRouter = Router();

// ==================== 项目 ====================

longVideoRouter.get('/projects', h(async (req, res) => {
  const { items, total } = listQuery(col<LongVideoProject>('long_video_projects').all(), req, [{ key: 'status' }, { key: 'workspace_id' }]);
  ok(res, { items: items.map(withProgress), total });
}));

longVideoRouter.post('/projects', h(async (req, res) => {
  const b = req.body as Partial<LongVideoProject> & { target_duration_seconds?: number };
  if (!b.name?.trim()) throw new HttpError(400, '项目名称必填');
  const fps = b.fps ?? 24;
  const targetSeconds = b['target_duration_seconds'] as number | undefined;
  if (!targetSeconds || targetSeconds <= 0) throw new HttpError(400, '目标时长（秒）必填');
  const project = col<LongVideoProject>('long_video_projects').insert({
    id: newId('lvp'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: defaultWorkspaceId(),
    name: b.name,
    description: b.description,
    target_duration_frames: Math.round(targetSeconds * fps),
    fps,
    fps_num: fps,
    fps_den: 1,
    aspect_ratio: b.aspect_ratio ?? '16:9',
    resolution: b.resolution ?? '1080p',
    mode: b.mode ?? 'hybrid',
    status: 'DRAFT',
    budget_limit_cny: b.budget_limit_cny,
    review_policy: b.review_policy ?? 'manual',
    style_guide: b.style_guide,
    brief: b.brief,
    active_plan_version_id: null,
  } satisfies LongVideoProject);
  audit(actorOf(req), 'create', 'long_video_project', project.id, { name: project.name, target: targetSeconds });
  ok(res, withProgress(project));
}));

longVideoRouter.get('/projects/:id', h(async (req, res) => {
  ok(res, withProgress(getProject(parseId(req))));
}));

longVideoRouter.patch('/projects/:id', h(async (req, res) => {
  const id = parseId(req);
  const cur = getProject(id);
  const b = req.body as Partial<LongVideoProject> & { target_duration_seconds?: number };
  const patch: Partial<LongVideoProject> = {};
  if (b.name != null) patch.name = b.name;
  if (b.description != null) patch.description = b.description;
  if (b.style_guide != null) patch.style_guide = b.style_guide;
  if (b.brief != null) patch.brief = b.brief;
  if (b.aspect_ratio != null) patch.aspect_ratio = b.aspect_ratio;
  if (b.resolution != null) patch.resolution = b.resolution;
  if (b.mode != null) patch.mode = b.mode;
  if (b.review_policy != null) patch.review_policy = b.review_policy;
  if (b.budget_limit_cny != null) patch.budget_limit_cny = b.budget_limit_cny;
  if (b.target_duration_seconds != null) patch.target_duration_frames = Math.round(b.target_duration_seconds * cur.fps);
  if (b.status != null) {
    if (b.status === 'ARCHIVED') patch.status = 'ARCHIVED';
    else if (b.status === 'DRAFT' && cur.status === 'ARCHIVED') patch.status = 'DRAFT';
  }
  const updated = col<LongVideoProject>('long_video_projects').update(id, patch);
  audit(actorOf(req), 'update', 'long_video_project', id, { keys: Object.keys(patch) });
  ok(res, withProgress(updated!));
}));

longVideoRouter.delete('/projects/:id', h(async (req, res) => {
  const id = parseId(req);
  const gens = col('video_generations').all().filter((g: { project_id?: string }) => g.project_id === id);
  if (gens.length) throw new HttpError(409, `项目已有 ${gens.length} 个 Generation 记录，请使用归档而非删除（保留可追溯性）`);
  ok(res, { deleted: col<LongVideoProject>('long_video_projects').delete(id) });
}));

/** 项目总览聚合（总览页一次取全） */
longVideoRouter.get('/projects/:id/overview', h(async (req, res) => {
  const id = parseId(req);
  const project = getProject(id);
  const plan = project.active_plan_version_id ? col<VideoPlanVersion>('video_plan_versions').get(project.active_plan_version_id) : null;
  const shots = plan ? shotsOfPlan(plan.id) : [];
  const { timeline, tracks } = getOrCreateTimeline(id);
  const progress = aggregateShotProgress(id);
  const genSeconds = shots
    .filter((s) => ['APPROVED', 'NEEDS_REVIEW'].includes(s.status))
    .reduce((sum, s) => sum + s.planned_duration_frames, 0);
  const approvedSeconds = shots.filter((s) => s.status === 'APPROVED').reduce((sum, s) => sum + s.planned_duration_frames, 0);
  ok(res, {
    project: withProgress(project),
    plan,
    episodes: plan ? col('video_episodes').find((e: { plan_version_id: string }) => e.plan_version_id === plan.id) : [],
    scene_units: plan ? col('video_scene_units').find((u: { plan_version_id: string }) => u.plan_version_id === plan.id) : [],
    shots,
    progress,
    durations: {
      target_seconds: Math.round((project.target_duration_frames / project.fps) * 10) / 10,
      planned_seconds: plan ? Math.round((plannedDurationOf(plan.id) / project.fps) * 10) / 10 : 0,
      generated_seconds: Math.round((genSeconds / project.fps) * 10) / 10,
      approved_seconds: Math.round((approvedSeconds / project.fps) * 10) / 10,
      timeline_seconds: Math.round((timeline.duration_frames / project.fps) * 10) / 10,
    },
    timeline: { ...timeline, tracks },
    orchestration: latestOrchestration(id),
    strategies: availableStrategies(),
    renders: renderHistory(id).slice(0, 8),
  });
}));

// ==================== 计划 ====================

longVideoRouter.post('/projects/:id/plans/generate', h(async (req, res) => {
  const id = parseId(req);
  const project = getProject(id);
  const b = (req.body ?? {}) as { brief?: string; character_ids?: string[]; scene_ids?: string[]; asset_ids?: string[] };
  const plan = await generatePlan(project, b.brief ?? project.brief ?? project.description ?? project.name, {
    character_ids: b.character_ids ?? [],
    scene_ids: b.scene_ids ?? [],
    asset_ids: b.asset_ids ?? [],
  });
  audit(actorOf(req), 'generate_plan', 'long_video_project', id, { version: plan.version_no });
  ok(res, plan);
}));

longVideoRouter.get('/projects/:id/plans', h(async (req, res) => {
  const id = parseId(req);
  getProject(id);
  const versions = col<VideoPlanVersion>('video_plan_versions')
    .find((v) => v.project_id === id)
    .sort((a, b) => b.version_no - a.version_no);
  ok(res, versions.map((v) => ({ ...v, planned_duration_frames: plannedDurationOf(v.id) })));
}));

longVideoRouter.post('/projects/:id/plans/:versionId/validate', h(async (req, res) => {
  ok(res, validatePlan(parseId(req), parseId(req, 'versionId')));
}));

longVideoRouter.post('/projects/:id/plans/:versionId/confirm', h(async (req, res) => {
  let plan;
  try {
    plan = confirmPlan(parseId(req), parseId(req, 'versionId'), actorOf(req));
  } catch (e) {
    throw new HttpError(422, (e as Error).message);
  }
  audit(actorOf(req), 'confirm_plan', 'video_plan_version', plan.id);
  emit('lvp:plan_confirmed', { project_id: parseId(req), version: plan.version_no }, `project:${parseId(req)}`);
  ok(res, plan);
}));

// ==================== 镜头编辑 ====================

longVideoRouter.get('/shots/:id', h(async (req, res) => {
  const shot = col<VideoShot>('video_shots').get(parseId(req));
  if (!shot) throw new HttpError(404, '镜头不存在');
  ok(res, {
    shot,
    asset_refs: col('video_shot_asset_refs').find((r: { shot_id: string }) => r.shot_id === shot.id),
    state_snapshots: col('video_shot_state_snapshots').find((s: { shot_id: string }) => s.shot_id === shot.id),
    generations: generationOfShot(shot.id).map((g) => ({ ...g, attempt: latestAttemptOf(g.id) })),
  });
}));

longVideoRouter.patch('/shots/:id', h(async (req, res) => {
  ok(res, updateShot(parseId(req), req.body as Partial<VideoShot>));
}));

longVideoRouter.post('/shots/:id/split', h(async (req, res) => {
  ok(res, splitShot(parseId(req)));
}));

longVideoRouter.delete('/shots/:id', h(async (req, res) => {
  deleteShot(parseId(req));
  ok(res, { deleted: true });
}));

longVideoRouter.post('/plans/:planVersionId/shots', h(async (req, res) => {
  ok(res, addShot(parseId(req, 'planVersionId'), (req.body as { after_order_no?: number })?.after_order_no));
}));

// ==================== 生成版本 ====================

longVideoRouter.get('/shots/:id/generations', h(async (req, res) => {
  const shotId = parseId(req);
  const items = generationOfShot(shotId).map((g) => ({
    ...g,
    attempt: latestAttemptOf(g.id),
    qc: col('video_qc_results').find((q: { generation_id: string }) => q.generation_id === g.id).at(-1) ?? null,
  }));
  ok(res, { items, total: items.length });
}));

longVideoRouter.post('/shots/:id/generations', h(async (req, res) => {
  const shotId = parseId(req);
  const b = (req.body ?? {}) as { strategy?: string };
  const strategy = (b.strategy ?? 'T2V') as Parameters<typeof createGeneration>[1];
  const generation = createGeneration(shotId, strategy, { submit: true, actor: actorOf(req) });
  audit(actorOf(req), 'create_generation', 'video_generation', generation.id, { strategy });
  ok(res, { generation, task_id: generation.task_id });
}));

longVideoRouter.post('/generations/:id/retry', h(async (req, res) => {
  ok(res, retryGeneration(parseId(req)));
}));

longVideoRouter.post('/generations/:id/review', h(async (req, res) => {
  const b = req.body as { action: 'approve' | 'reject' | 'exempt'; reason?: string };
  if (!b.action) throw new HttpError(400, '缺少审核动作');
  if (b.action === 'reject' && !b.reason?.trim()) throw new HttpError(400, '驳回必须填写原因（PRD §5.7）');
  const shot = reviewGeneration(parseId(req), b.action, b.reason ?? '', actorOf(req));
  audit(actorOf(req), `review_${b.action}`, 'video_generation', parseId(req), { reason: b.reason });
  ok(res, shot);
}));

// ==================== 编排 ====================

longVideoRouter.post('/projects/:id/orchestration/start', h(async (req, res) => {
  const job = startOrchestration(parseId(req));
  audit(actorOf(req), 'orchestration_start', 'long_video_project', parseId(req));
  ok(res, { orchestrationJobId: job.id, status: job.status, submittedShots: job.submitted_shots, blockedShots: job.blocked_shots, eventUrl: `/api/v1/tasks/events` });
}));

longVideoRouter.post('/orchestration/:jobId/pause', h(async (req, res) => {
  ok(res, pauseOrchestration(parseId(req, 'jobId')));
}));
longVideoRouter.post('/orchestration/:jobId/resume', h(async (req, res) => {
  ok(res, resumeOrchestration(parseId(req, 'jobId')));
}));
longVideoRouter.post('/orchestration/:jobId/cancel', h(async (req, res) => {
  ok(res, cancelOrchestration(parseId(req, 'jobId')));
}));
longVideoRouter.get('/orchestration/:jobId', h(async (req, res) => {
  ok(res, syncOrchestration(parseId(req, 'jobId')));
}));

// ==================== 时间线 / 音频 ====================

longVideoRouter.get('/projects/:id/timeline', h(async (req, res) => {
  const id = parseId(req);
  const { timeline, tracks } = getOrCreateTimeline(id);
  ok(res, { timeline, tracks, clips: timelineClips(timeline.id), audio_segments: col<VideoAudioSegment>('video_audio_segments').find((a) => a.project_id === id) });
}));

longVideoRouter.post('/projects/:id/timeline/assemble', h(async (req, res) => {
  const r = assembleTimeline(parseId(req));
  audit(actorOf(req), 'assemble_timeline', 'long_video_project', parseId(req), { clips: r.clips.length, missing: r.missing.length });
  ok(res, r);
}));

longVideoRouter.delete('/clips/:id', h(async (req, res) => {
  const clip = col('video_timeline_clips').get(parseId(req));
  if (!clip) throw new HttpError(404, '片段不存在');
  // 只删除剪辑决策，不动源 Generation/媒体
  ok(res, { deleted: col('video_timeline_clips').delete(parseId(req)) });
}));

longVideoRouter.patch('/timelines/:id', h(async (req, res) => {
  const b = req.body as { clips?: Array<Partial<VideoTimelineClip> & { id: string }> };
  const r = updateTimelineClips(parseId(req), b.clips ?? []);
  ok(res, r);
}));

longVideoRouter.post('/projects/:id/audio-segments', h(async (req, res) => {
  const b = req.body as { audio_type?: VideoAudioSegment['audio_type']; text?: string; character_id?: string; start_frame: number; duration_frames: number };
  const type = b.audio_type ?? 'dialogue';
  if (type === 'dialogue' && !b.text?.trim()) throw new HttpError(400, '对白文本必填');
  ok(res, addDialogueSegment(parseId(req), { audio_type: type, text: b.text, character_id: b.character_id, start_frame: b.start_frame, duration_frames: b.duration_frames }));
}));

longVideoRouter.post('/audio-segments/:id/generate_tts', h(async (req, res) => {
  ok(res, generateDialogueTts(parseId(req)));
}));

// ==================== 预检 / 渲染 / 导出历史 ====================

longVideoRouter.post('/timelines/:id/preflight', h(async (req, res) => {
  const timeline = col('video_timelines').get(parseId(req));
  if (!timeline) throw new HttpError(404, '时间线不存在');
  ok(res, await preflightTimeline(timeline.project_id));
}));

longVideoRouter.post('/timelines/:id/renders', h(async (req, res) => {
  const timeline = col('video_timelines').get(parseId(req));
  if (!timeline) throw new HttpError(404, '时间线不存在');
  const r = await createRenderJob(timeline.project_id);
  audit(actorOf(req), 'render', 'video_timeline', timeline.id, { job: r.job.id });
  ok(res, { renderJobId: r.job.id, task_id: r.task_id, status: r.job.status, preflight: r.job.preflight_report });
}));

longVideoRouter.get('/renders/:renderJobId', h(async (req, res) => {
  const job = col('video_render_jobs').get(parseId(req, 'renderJobId'));
  if (!job) throw new HttpError(404, '渲染任务不存在');
  ok(res, job);
}));

longVideoRouter.get('/renders', h(async (req, res) => {
  const { items, total } = listQuery(renderHistory(''), req, []);
  void items; void total;
  const projectId = req.query['project_id'];
  ok(res, { items: projectId ? renderHistory(String(projectId)) : renderHistory(''), total: 0 });
}));

// ==================== 能力查询 ====================

longVideoRouter.get('/capabilities/strategies', h(async (_req, res) => {
  ok(res, availableStrategies());
}));

function withProgress(project: LongVideoProject): LongVideoProject & { progress?: ReturnType<typeof aggregateShotProgress> } {
  try {
    return { ...project, progress: aggregateShotProgress(project.id) };
  } catch {
    return project;
  }
}

// 注册 LVP 任务处理器（模块加载即注册）
registerLvpHandlers();
registerLvpRenderHandler();
void getActivePlan;
