/**
 * 导演台「时长驱动」相关路由 —— PRD《时长驱动的分镜生成》FR-B / FR-F / FR-J。
 *
 * - 生产配置（Production Profile）CRUD 与解析（模型硬上限）
 * - 全剧本分镜生成（按预算推导镜头数量与时长，超限自动拆分）
 * - 场次级分镜生成（预算版）
 * - 批量分镜图 / 批量视频
 * - 一键流水线编排
 */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { submitTask } from '../services/tasks/taskEngine.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type {
  DirectorPipeline,
  GenerationTask,
  ProductionProfile,
  Project,
  Script,
  Shot,
  StoryScene,
} from '../domain/types.js';
import {
  ensureProfile,
  findProfile,
  materializeShots,
  pipelineStore,
  profileStore,
  resolveProfile,
  resolveScriptBudget,
  type ResolvedProfile,
} from '../services/director/productionProfile.js';
import { resolveVideoModelForProject, routeModelForProject, validateModelBindings } from '../services/models/registry.js';
import { assembleScriptTimeline, listScriptShots, prepareTimelineAssembly, shotVideoCandidates } from '../services/director/timelineAssembly.js';
import { screenplayDurationLimits } from '../services/director/screenplay.js';
import { getMedia } from '../services/media/mediaService.js';

export const directorFlowRouter = Router();

// ==================== 生产配置 ====================

directorFlowRouter.get('/production-profiles', h(async (req, res) => {
  const { items, total } = listQuery(profileStore().all(), req, [{ key: 'project_id' }, { key: 'script_id' }]);
  ok(res, { items, total });
}));

directorFlowRouter.post('/production-profiles', h(async (req, res) => {
  const body = req.body as Partial<ProductionProfile>;
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  const created = profileStore().insert({
    id: newId('pprof'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    script_id: body.script_id ?? null,
    name: body.name ?? '生产配置',
    video_model_id: body.video_model_id ?? null,
    text_model_id: body.text_model_id ?? null,
    image_model_id: body.image_model_id ?? null,
    target_duration_sec: body.target_duration_sec ?? 60,
    avg_shot_duration_sec: body.avg_shot_duration_sec ?? 4,
    max_shot_duration_sec: body.max_shot_duration_sec ?? 10,
    min_shot_duration_sec: body.min_shot_duration_sec ?? 1,
    shot_count_mode: body.shot_count_mode ?? 'auto',
    fixed_shot_count: body.fixed_shot_count ?? null,
    frame_mode: body.frame_mode ?? 'first_last',
    video_mode: body.video_mode ?? 'first_last',
    strategy: body.strategy ?? 'FIRST_LAST',
    status: body.status ?? 'draft',
  } as ProductionProfile);
  audit(actorOf(req), 'create', 'production_profile', created.id);
  ok(res, created);
}));

directorFlowRouter.patch('/production-profiles/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<ProductionProfile>) };
  delete patch.id;
  const id = parseId(req);
  const cur = profileStore().get(id);
  if (!cur) throw new HttpError(404, '生产配置不存在');
  const updated = profileStore().update(id, patch);
  audit(actorOf(req), 'update', 'production_profile', id);
  ok(res, updated);
}));

/**
 * 解析生产配置：返回有效上限、预计镜头数、每场次镜头预算与能力告警。
 * 前端用它实时回显「目标 60s ÷ 平均 4s → 预计 15 个镜头」。
 */
directorFlowRouter.get('/production-profiles/resolve', h(async (req, res) => {
  const projectId = String(req.query['project_id'] ?? '');
  const scriptId = req.query['script_id'] ? String(req.query['script_id']) : null;
  if (!projectId) throw new HttpError(400, '缺少 project_id');
  const profile = findProfile(projectId, scriptId) ?? ensureProfile(projectId, scriptId);
  const scenes = scriptId
    ? col<StoryScene>('story_scenes').find((s) => s.script_id === scriptId).sort((a, b) => a.order_no - b.order_no)
    : [];
  const { budget, resolved } = resolveScriptBudget(profile, scenes);
  const { estimateProductionCost } = await import('../services/director/productionProfile.js');
  const cost = estimateProductionCost({ profile, resolved, shotCount: budget.totalShotCount });
  ok(res, {
    profile,
    model: resolved.model,
    default_video_model_id: routeModelForProject('video_gen', projectId)?.id,
    default_text_model_id: routeModelForProject('text', projectId)?.id,
    effective_max_shot_duration_sec: resolved.effectiveMaxShotDurationSec,
    effective_min_shot_duration_sec: resolved.effectiveMinShotDurationSec,
    avg_shot_duration_sec: resolved.avgShotDurationSec,
    total_shot_count: budget.totalShotCount,
    target_duration_sec: budget.targetDurationSec,
    gap_ratio: budget.gapRatio,
    per_scene: budget.perScene,
    cost_estimate: cost,
    warnings: [...resolved.warnings, ...budget.warnings],
  });
}));

// ==================== 分镜生成（按预算） ====================

/** 全剧本级：按场次预算循环生成分镜（异步任务，避免长请求阻塞） */
directorFlowRouter.post('/scripts/:id/generate_shots', h(async (req, res) => {
  const scriptId = parseId(req);
  const script = col<Script>('scripts').get(scriptId);
  if (!script) throw new HttpError(404, '剧本不存在');
  const body = req.body as { profile_id?: string; mode?: 'replace' | 'append'; count?: number; screenplay?: boolean; text_model_id?: string; video_model_id?: string };
  const profile = body.profile_id
    ? profileStore().get(body.profile_id)
    : (findProfile(script.project_id, scriptId) ?? ensureProfile(script.project_id, scriptId));
  if (!profile) throw new HttpError(404, '生产配置不存在');

  if (body.screenplay === true) {
    if (profile.project_id !== script.project_id || (profile.script_id && profile.script_id !== script.id)) {
      throw new HttpError(400, '生产配置不属于当前剧本');
    }
    if (!script.content_text?.trim()) throw new HttpError(400, '请先填写并保存剧本正文');
    let model;
    try {
      validateModelBindings({ text: body.text_model_id, video_gen: body.video_model_id });
      model = resolveVideoModelForProject(script.project_id, body.video_model_id || profile.video_model_id || undefined);
      screenplayDurationLimits(model, profile.max_shot_duration_sec);
    } catch (err) { throw new HttpError(400, (err as Error).message); }
    const task = submitTask({
      task_type: 'director.generate_shots', queue: 'GPU-VISION', project_id: script.project_id,
      input: {
        script_id: script.id, screenplay_version: script.version, profile,
        video_model_id: model.id, text_model_id: body.text_model_id || profile.text_model_id,
      },
      idempotency_key: `screenplay-shots:${script.id}`, max_retries: 0,
    });
    audit(actorOf(req), 'generate_shots', 'script', script.id, { profile: profile.id });
    ok(res, { task_id: task.id, profile_id: profile.id });
    return;
  }

  const scenes = col<StoryScene>('story_scenes').find((s) => s.script_id === scriptId);
  if (!scenes.length) throw new HttpError(400, '剧本还没有场次，无法生成分镜');

  const task = submitTask({
    task_type: 'director.generate_shots',
    queue: 'GPU-VISION',
    input: { script_id: scriptId, scope: 'script', mode: body.mode ?? 'replace', profile_id: profile.id },
    project_id: script.project_id,
  });
  audit(actorOf(req), 'generate_shots', 'script', scriptId, { profile: profile.id });
  ok(res, { task_id: task.id, profile_id: profile.id });
}));

/** 场次级：按预算生成单个场次的分镜（异步任务） */
directorFlowRouter.post('/story-scenes/:id/generate_shots_by_budget', h(async (req, res) => {
  const sceneId = parseId(req);
  const scene = col<StoryScene>('story_scenes').get(sceneId);
  if (!scene) throw new HttpError(404, '场次不存在');
  const script = col<Script>('scripts').get(scene.script_id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const body = req.body as { profile_id?: string; mode?: 'replace' | 'append'; count?: number };
  const profile = body.profile_id
    ? profileStore().get(body.profile_id)
    : (findProfile(script.project_id, script.id) ?? ensureProfile(script.project_id, script.id));
  if (!profile) throw new HttpError(404, '生产配置不存在');

  const task = submitTask({
    task_type: 'director.generate_shots',
    queue: 'GPU-VISION',
    input: {
      script_id: script.id, scope: 'scene', scene_id: sceneId,
      mode: body.mode ?? 'replace', profile_id: profile.id, count: body.count,
    },
    project_id: script.project_id,
  });
  ok(res, { task_id: task.id, profile_id: profile.id });
}));

// ==================== 批量分镜图 / 批量视频 ====================

/** 批量为首尾帧生成候选图（异步任务） */
directorFlowRouter.post('/shots/batch-storyboards', h(async (req, res) => {
  const body = req.body as {
    shot_ids?: string[];
    frame_mode?: 'first_last' | 'first_only' | 'key';
    first_count?: number;
    last_count?: number;
    profile_id?: string;
  };
  const shotIds = (body.shot_ids ?? []).filter(Boolean);
  if (!shotIds.length) throw new HttpError(400, '缺少 shot_ids');
  const frameMode = body.frame_mode ?? 'first_last';
  const firstCount = Math.min(6, Math.max(1, body.first_count ?? 2));
  const lastCount = Math.min(6, Math.max(1, body.last_count ?? 1));
  const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
  if (!shots.length) throw new HttpError(404, '镜头不存在');

  const task = submitTask({
    task_type: 'director.batch_storyboard',
    queue: 'GPU-IMAGE',
    input: {
      shot_ids: shots.map((s) => s.id),
      frame_mode: frameMode,
      first_count: firstCount,
      last_count: lastCount,
      profile_id: body.profile_id,
    },
    project_id: shots[0].project_id,
  });
  audit(actorOf(req), 'batch_storyboard', 'shot', undefined, { count: shots.length, frame_mode: frameMode });
  ok(res, { task_id: task.id, shot_count: shots.length });
}));

/** 批量生成镜头视频（异步任务） */
directorFlowRouter.post('/shots/batch-video', h(async (req, res) => {
  const body = req.body as {
    shot_ids?: string[];
    profile_id?: string;
    mode?: 't2v' | 'i2v' | 'first_last';
    model_id?: string;
  };
  const shotIds = (body.shot_ids ?? []).filter(Boolean);
  if (!shotIds.length) throw new HttpError(400, '缺少 shot_ids');
  const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
  if (!shots.length) throw new HttpError(404, '镜头不存在');

  // 提交前做能力校验（超限直接拒绝，不静默截断）；模型路由：显式指定 > 项目绑定 > 全局默认
  const { resolveVideoModelForProject, alignDurationToModel, assertVideoCapability } = await import('../services/models/registry.js');
  const model = resolveVideoModelForProject(shots[0].project_id, body.model_id);
  for (const s of shots) {
    const sec = s.duration_frames / (s.fps || 24);
    try {
      const aligned = alignDurationToModel(model, sec);
      assertVideoCapability(model, { durationSec: aligned.durationSec });
    } catch (err) {
      throw new HttpError(400, `镜头「${s.title ?? s.id}」：${(err as Error).message}`);
    }
  }

  const task = submitTask({
    task_type: 'director.batch_video',
    queue: 'GPU-VIDEO',
    input: {
      shot_ids: shots.map((s) => s.id),
      profile_id: body.profile_id,
      mode: body.mode ?? 'first_last',
      model_id: model.id,
    },
    project_id: shots[0].project_id,
  });
  audit(actorOf(req), 'batch_video', 'shot', undefined, { count: shots.length, model: model.display_name });
  ok(res, { task_id: task.id, shot_count: shots.length, model: model.display_name });
}));

// ==================== 剧本装配 ====================

function getAssemblyContext(scriptId: string) {
  const script = col<Script>('scripts').get(scriptId);
  if (!script) throw new HttpError(404, '剧本不存在');
  const project = col<Project>('projects').get(script.project_id);
  if (!project) throw new HttpError(404, '项目不存在');
  return { script, project };
}

directorFlowRouter.get('/scripts/:id/shot-list', h(async (req, res) => {
  const { script, project } = getAssemblyContext(parseId(req));
  const { scenes, shots } = listScriptShots(script);
  const ids = new Set(shots.map((shot) => shot.id));
  const candidates = shotVideoCandidates(project.id, [...ids]);
  const tasks = col<GenerationTask>('generation_tasks').find((task) => task.task_type === 'video.generate'
    && ids.has(String(task.input_snapshot.shot_id))).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const latest = new Map<string, GenerationTask>();
  for (const task of tasks) {
    const id = String(task.input_snapshot.shot_id);
    if (!latest.has(id)) latest.set(id, task);
  }
  const split = col<GenerationTask>('generation_tasks').find((task) => task.idempotency_key === `screenplay-shots:${script.id}`
    && ['Queued', 'Running'].includes(task.status))[0];
  ok(res, {
    scenes,
    split_task_id: split?.id,
    shots: shots.map((shot) => {
      const task = latest.get(shot.id);
      const videos = (candidates.get(shot.id) ?? []).flatMap((candidate) => {
        const media = getMedia(candidate.media_id);
        if (!media || media.media_type !== 'video' || media.workspace_id !== project.workspace_id) return [];
        return [{ ...candidate, duration: media.duration ?? candidate.duration, storage_uri: media.storage_uri, created_at: media.created_at }];
      });
      return { ...shot, videos, video_task: task && { id: task.id, status: task.status, progress: task.progress, stage: task.stage, error: task.error } };
    }),
  });
}));

directorFlowRouter.get('/scripts/:id/timeline-assembly', h(async (req, res) => {
  const { script, project } = getAssemblyContext(parseId(req));
  ok(res, await prepareTimelineAssembly(script, project));
}));

directorFlowRouter.post('/scripts/:id/timeline-assembly', h(async (req, res) => {
  const { script, project } = getAssemblyContext(parseId(req));
  const body = (req.body ?? {}) as { preview_id?: string; allow_partial?: boolean };
  if (typeof body.preview_id !== 'string' || !body.preview_id) throw new HttpError(400, '请先查看装配预览');
  const preview = await prepareTimelineAssembly(script, project);
  const { timeline, reused } = assembleScriptTimeline(preview, { previewId: body.preview_id, allowPartial: body.allow_partial === true });
  if (!reused) audit(actorOf(req), 'assemble_timeline', 'timeline', timeline.id, { script_id: script.id, clips: preview.ready_count });
  ok(res, { timeline_id: timeline.id, reused });
}));

// ==================== 一键流水线 ====================

directorFlowRouter.post('/scripts/:id/pipeline', h(async (req, res) => {
  const scriptId = parseId(req);
  const script = col<Script>('scripts').get(scriptId);
  if (!script) throw new HttpError(404, '剧本不存在');
  const body = req.body as {
    profile_id?: string;
    stage?: 'script' | 'shots' | 'storyboard' | 'video' | 'assemble';
    shot_ids?: string[];
  };
  const stage = body.stage ?? 'shots';
  if (body.shot_ids !== undefined && !Array.isArray(body.shot_ids)) throw new HttpError(400, 'shot_ids 应为镜头 ID 列表');
  const profile = body.profile_id
    ? profileStore().get(body.profile_id)
    : (findProfile(script.project_id, scriptId) ?? ensureProfile(script.project_id, scriptId));
  if (!profile) throw new HttpError(404, '生产配置不存在');

  const scriptShotIds = listScriptShots(script).shots.map((s) => s.id);
  const requested = new Set(body.shot_ids);
  const shotIds = requested.size ? scriptShotIds.filter((id) => requested.has(id)) : scriptShotIds;
  if (requested.size && shotIds.length !== requested.size) throw new HttpError(400, '选中的镜头不属于当前剧本');

  const pipeline = pipelineStore().insert({
    id: newId('dpipe'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: script.project_id,
    script_id: scriptId,
    profile_id: profile.id,
    stage,
    status: 'QUEUED',
    shot_ids: shotIds,
    task_ids: [],
    progress_json: { total: shotIds.length, succeeded: 0, failed: 0, running: 0, pending: shotIds.length },
    errors: [],
  } as DirectorPipeline);

  const task = submitTask({
    task_type: 'director.pipeline',
    queue: 'GPU-VIDEO',
    input: { pipeline_id: pipeline.id, stage },
    project_id: script.project_id,
  });
  pipelineStore().update(pipeline.id, { task_ids: [task.id], status: 'RUNNING' });
  audit(actorOf(req), 'pipeline_start', 'script', scriptId, { stage, shots: shotIds.length });
  ok(res, { pipeline_id: pipeline.id, task_id: task.id, stage, shot_count: shotIds.length });
}));

directorFlowRouter.get('/scripts/:id/pipeline', h(async (req, res) => {
  const scriptId = parseId(req);
  const list = pipelineStore().all()
    .filter((p) => p.script_id === scriptId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  ok(res, { items: list, total: list.length });
}));

directorFlowRouter.get('/director-pipelines/:id', h(async (req, res) => {
  const p = pipelineStore().get(parseId(req));
  if (!p) throw new HttpError(404, '流水线不存在');
  ok(res, p);
}));

directorFlowRouter.post('/director-pipelines/:id/cancel', h(async (req, res) => {
  const id = parseId(req);
  const p = pipelineStore().get(id);
  if (!p) throw new HttpError(404, '流水线不存在');
  const { cancelTask } = await import('../services/tasks/taskEngine.js');
  for (const t of p.task_ids) {
    try { cancelTask(t); } catch { /* ignore */ }
  }
  pipelineStore().update(id, { status: 'CANCELLED' });
  ok(res, pipelineStore().get(id));
}));

/**
 * 暂停流水线（PRD FR-J3）。
 * 协作式：处理器在镜头边界检测到 PAUSED 后挂起，进度不丢失。
 */
directorFlowRouter.post('/director-pipelines/:id/pause', h(async (req, res) => {
  const id = parseId(req);
  const p = pipelineStore().get(id);
  if (!p) throw new HttpError(404, '流水线不存在');
  if (['COMPLETED', 'CANCELLED'].includes(p.status)) throw new HttpError(409, `流水线已${p.status === 'COMPLETED' ? '完成' : '取消'}，无法暂停`);
  pipelineStore().update(id, { status: 'PAUSED' });
  audit(actorOf(req), 'pipeline_pause', 'director_pipeline', id);
  ok(res, pipelineStore().get(id));
}));

/**
 * 恢复流水线（PRD FR-J3）。
 * - 原任务仍在运行（协作式挂起）→ 原地恢复，不重复提交任务
 * - 原任务已结束/失败（服务重启等）→ 重新提交任务继续该阶段
 */
directorFlowRouter.post('/director-pipelines/:id/resume', h(async (req, res) => {
  const id = parseId(req);
  const p = pipelineStore().get(id);
  if (!p) throw new HttpError(404, '流水线不存在');
  if (!['PAUSED', 'FAILED', 'PARTIAL'].includes(p.status)) {
    throw new HttpError(409, `流水线状态为 ${p.status}，无需恢复`);
  }
  const { taskById } = await import('../services/tasks/taskEngine.js');
  const alive = (p.task_ids ?? []).some((tid) => {
    const t = taskById(tid);
    return t && (t.status === 'Running' || t.status === 'Queued');
  });

  if (alive) {
    // 原地恢复：处理器在下一个镜头边界检测到非 PAUSED 即继续
    pipelineStore().update(id, { status: 'RUNNING' });
    audit(actorOf(req), 'pipeline_resume', 'director_pipeline', id, { stage: p.stage, mode: 'in_place' });
    ok(res, { ...pipelineStore().get(id), task_id: p.task_ids[p.task_ids.length - 1], resumed_in_place: true });
    return;
  }

  const task = submitTask({
    task_type: 'director.pipeline',
    queue: 'GPU-VIDEO',
    input: { pipeline_id: id, stage: p.stage },
    project_id: p.project_id,
  });
  pipelineStore().update(id, {
    status: 'RUNNING',
    task_ids: [...(p.task_ids ?? []), task.id],
  });
  audit(actorOf(req), 'pipeline_resume', 'director_pipeline', id, { stage: p.stage, mode: 'restart' });
  ok(res, { ...pipelineStore().get(id), task_id: task.id, resumed_in_place: false });
}));

/** 重跑流水线（可指定阶段；默认重跑当前阶段） */
directorFlowRouter.post('/director-pipelines/:id/retry', h(async (req, res) => {
  const id = parseId(req);
  const p = pipelineStore().get(id);
  if (!p) throw new HttpError(404, '流水线不存在');
  const stage = (req.body as { stage?: DirectorPipeline['stage'] })?.stage ?? p.stage;
  const task = submitTask({
    task_type: 'director.pipeline',
    queue: 'GPU-VIDEO',
    input: { pipeline_id: id, stage },
    project_id: p.project_id,
  });
  pipelineStore().update(id, {
    stage,
    status: 'RUNNING',
    task_ids: [...(p.task_ids ?? []), task.id],
    errors: [],
  });
  audit(actorOf(req), 'pipeline_retry', 'director_pipeline', id, { stage });
  ok(res, { ...pipelineStore().get(id), task_id: task.id });
}));

// ==================== 小说 / 剧本导入 ====================

/** 导入小说/剧本为结构化剧本（需人工确认后才进入分镜设计） */
directorFlowRouter.post('/scripts/import', h(async (req, res) => {
  const body = req.body as {
    project_id?: string;
    title?: string;
    content?: string;
    format?: 'plain' | 'markdown' | 'fountain';
    text_model_id?: string | null;
  };
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  if (!body.content || !body.content.trim()) throw new HttpError(400, '缺少 content');
  const { importScript } = await import('../services/director/importParser.js');
  const result = await importScript({
    projectId: body.project_id,
    title: body.title,
    content: body.content,
    format: body.format ?? 'plain',
    textModelId: body.text_model_id,
  });
  audit(actorOf(req), 'import', 'script', result.scriptId, { chunks: result.chunkCount });
  ok(res, {
    script_id: result.scriptId,
    title: result.title,
    synopsis: result.synopsis,
    characters: result.characters,
    episodes: result.episodes,
    warnings: result.warnings,
    chunk_count: result.chunkCount,
  });
}));

// ==================== 无限画布：从剧本生成分镜画布 ====================

/**
 * 按剧本分镜数生成画布（方案 B 为主路径）—— FR-I1。
 */
directorFlowRouter.post('/workflow-graphs/from-script', h(async (req, res) => {
  const body = req.body as {
    project_id?: string;
    script_id?: string;
    profile_id?: string;
    shot_ids?: string[];
    layout?: 'column' | 'grid';
    with_review?: boolean;
    name?: string;
  };
  if (!body.script_id) throw new HttpError(400, '缺少 script_id');
  const script = col<Script>('scripts').get(body.script_id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const projectId = body.project_id ?? script.project_id;
  const profile = body.profile_id
    ? profileStore().get(body.profile_id)
    : (findProfile(projectId, body.script_id) ?? ensureProfile(projectId, body.script_id));
  if (!profile) throw new HttpError(404, '生产配置不存在');

  const { createGraphFromScript } = await import('../services/director/graphFromScript.js');
  const result = createGraphFromScript({
    projectId,
    scriptId: body.script_id,
    profile,
    shotIds: body.shot_ids,
    layout: body.layout ?? 'column',
    withReview: body.with_review ?? true,
    name: body.name,
  });
  audit(actorOf(req), 'create', 'workflow_graph', result.graph.id, { source: 'script', shots: result.shotCount });
  ok(res, {
    graph_id: result.graph.id,
    shot_count: result.shotCount,
    node_count: result.nodeCount,
    warnings: result.warnings,
  });
}));
