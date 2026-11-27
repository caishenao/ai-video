/** 导演台路由：剧本 / 场次 / 镜头 / 分镜图候选（结构化 JSON，先确认后绑定） */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { submitTask, taskById } from '../services/tasks/taskEngine.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type { Script, Shot, StoryboardTake, StoryScene, Project } from '../domain/types.js';
import { ensureProfile, findProfile, profileStore } from '../services/director/productionProfile.js';

export const directorRouter = Router();

// ==================== 剧本 ====================

directorRouter.get('/scripts', h(async (req, res) => {
  const { items, total } = listQuery(col<Script>('scripts').all(), req, [{ key: 'project_id' }, { key: 'status' }]);
  ok(res, { items, total });
}));

directorRouter.post('/scripts', h(async (req, res) => {
  const body = req.body as Partial<Script>;
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  const script = col<Script>('scripts').insert({
    id: newId('script'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    title: body.title ?? '未命名剧本',
    logline: body.logline,
    status: 'draft',
    version: 1,
    structured_content: body.structured_content ?? { synopsis: '', characters: [], episodes: [] },
    source_brief: body.source_brief,
  } as Script);
  audit(actorOf(req), 'create', 'script', script.id);
  ok(res, script);
}));

directorRouter.get('/scripts/:id', h(async (req, res) => {
  const script = col<Script>('scripts').get(parseId(req));
  if (!script) throw new HttpError(404, '剧本不存在');
  ok(res, script);
}));

directorRouter.patch('/scripts/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<Script>) };
  delete patch.id;
  const cur = col<Script>('scripts').get(parseId(req));
  if (!cur) throw new HttpError(404, '剧本不存在');
  const updated = col<Script>('scripts').update(cur.id, { ...patch, version: (patch.version ?? cur.version) });
  audit(actorOf(req), 'update', 'script', cur.id);
  ok(res, updated);
}));

/** 删除剧本（级联场次，镜头存在时拒绝） */
directorRouter.delete('/scripts/:id', h(async (req, res) => {
  const id = parseId(req);
  const script = col<Script>('scripts').get(id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const shots = col('shots').all().filter((s: { story_scene_id: string }) => {
    const ss = col('story_scenes').get(s.story_scene_id);
    return ss?.script_id === id;
  });
  if (shots.length) throw new HttpError(409, `剧本下还有 ${shots.length} 个镜头，无法直接删除`);
  for (const ss of col('story_scenes').find((x: { script_id?: string }) => x.script_id === id)) {
    col('story_scenes').delete(ss.id);
  }
  col<Script>('scripts').delete(id);
  audit(actorOf(req), 'delete', 'script', id);
  ok(res, { deleted: true });
}));

/** LLM 生成/改写剧本（结构化 JSON 保存） */
directorRouter.post('/scripts/:id/generate', h(async (req, res) => {
  const id = parseId(req);
  const script = col<Script>('scripts').get(id);
  if (!script) throw new HttpError(404, '剧本不存在');
  if (req.body?.['source_brief']) col<Script>('scripts').update(id, { source_brief: req.body['source_brief'] as string });
  col<Script>('scripts').update(id, { status: 'generating' });
  const task = submitTask({ task_type: 'script.generate', queue: 'GPU-VISION', input: { script_id: id }, project_id: script.project_id });
  audit(actorOf(req), 'generate', 'script', id);
  ok(res, { task_id: task.id });
}));

/** 从剧本提取角色/场景/道具候选（需用户确认，不静默绑定） */
directorRouter.post('/scripts/:id/extract', h(async (req, res) => {
  const id = parseId(req);
  const script = col<Script>('scripts').get(id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const task = submitTask({ task_type: 'script.extract_elements', queue: 'GPU-VISION', input: { script_id: id }, project_id: script.project_id });
  ok(res, { task_id: task.id });
}));

/** 确认候选 -> 写入资产库（角色/场景/资产），返回创建结果 */
directorRouter.post('/scripts/:id/confirm_elements', h(async (req, res) => {
  const id = parseId(req);
  const script = col<Script>('scripts').get(id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const body = req.body as {
    characters?: Array<{ name: string; create: boolean }>;
    environments?: Array<{ name: string; create: boolean; template?: 'room' | 'office' | 'street' }>;
    props?: Array<{ name: string; create: boolean }>;
  };
  const ws = (col('workspaces').all()[0] as { id: string }).id;
  const created: { characters: string[]; scenes: string[]; assets: string[] } = { characters: [], scenes: [], assets: [] };
  for (const c of body.characters ?? []) {
    if (!c.create) continue;
    if (col('characters').all().some((x: { name: string; project_id?: string }) => x.name === c.name && (x.project_id === script.project_id || !x.project_id))) {
      continue; // 已存在同名角色不静默绑定，跳过
    }
    const ch = col('characters').insert({
      id: newId('char'), created_at: nowIso(), updated_at: nowIso(),
      workspace_id: ws, project_id: script.project_id, name: c.name,
      identity_profile: {}, status: 'draft',
    });
    created.characters.push(ch.id);
  }
  for (const e of body.environments ?? []) {
    if (!e.create) continue;
    const scene = col('scenes').insert({
      id: newId('scene'), created_at: nowIso(), updated_at: nowIso(),
      workspace_id: ws, project_id: script.project_id, name: e.name, scene_mode: 'whitebox',
      description: `从剧本提取的场景候选：${e.name}`,
    });
    created.scenes.push(scene.id);
  }
  for (const p of body.props ?? []) {
    if (!p.create) continue;
    const asset = col('assets').insert({
      id: newId('asset'), created_at: nowIso(), updated_at: nowIso(),
      workspace_id: ws, project_id: script.project_id, asset_type: 'prop',
      name: p.name, tags: ['剧本提取'],
    });
    col('asset_versions').insert({
      id: newId('aver'), created_at: nowIso(), updated_at: nowIso(),
      asset_id: asset.id, version: 1, media_ids: [], note: '从剧本提取',
    });
    created.assets.push(asset.id);
  }
  audit(actorOf(req), 'confirm_elements', 'script', id, created);
  ok(res, { created, note: '同名候选不会静默绑定，可手动关联' });
}));

// ==================== 场次 ====================

directorRouter.get('/story-scenes', h(async (req, res) => {
  const { items, total } = listQuery(col<StoryScene>('story_scenes').all(), req, [{ key: 'project_id' }, { key: 'script_id' }]);
  ok(res, { items, total });
}));

directorRouter.post('/story-scenes', h(async (req, res) => {
  const body = req.body as Partial<StoryScene>;
  if (!body.project_id || !body.script_id) throw new HttpError(400, '缺少 project_id / script_id');
  const siblings = col<StoryScene>('story_scenes').find((s) => s.script_id === body.script_id && s.episode_index === (body.episode_index ?? 1));
  const ss = col<StoryScene>('story_scenes').insert({
    id: newId('ss'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    script_id: body.script_id,
    episode_index: body.episode_index ?? 1,
    order_no: body.order_no ?? siblings.length + 1,
    title: body.title ?? '新场景',
    scene_id: body.scene_id ?? null,
    time_of_day: body.time_of_day ?? '白天',
    environment_state: body.environment_state,
    summary: body.summary,
  } as StoryScene);
  ok(res, ss);
}));

directorRouter.patch('/story-scenes/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<StoryScene>) };
  delete patch.id;
  const updated = col<StoryScene>('story_scenes').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '场次不存在');
  ok(res, updated);
}));

directorRouter.delete('/story-scenes/:id', h(async (req, res) => {
  const id = parseId(req);
  const shots = col('shots').find((s) => s.story_scene_id === id);
  if (shots.length) throw new HttpError(409, `场次下还有 ${shots.length} 个镜头`);
  ok(res, { deleted: col<StoryScene>('story_scenes').delete(id) });
}));

// ==================== 镜头 ====================

directorRouter.get('/shots', h(async (req, res) => {
  const { items, total } = listQuery(col<Shot>('shots').all(), req, [{ key: 'project_id' }, { key: 'story_scene_id' }, { key: 'status' }]);
  ok(res, { items, total });
}));

directorRouter.post('/shots', h(async (req, res) => {
  const body = req.body as Partial<Shot>;
  if (!body.project_id || !body.story_scene_id) throw new HttpError(400, '缺少 project_id / story_scene_id');
  const siblings = col<Shot>('shots').find((s) => s.story_scene_id === body.story_scene_id);
  const shot = col<Shot>('shots').insert({
    id: newId('shot'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    story_scene_id: body.story_scene_id,
    order_no: body.order_no ?? siblings.length + 1,
    title: body.title ?? `镜头 ${siblings.length + 1}`,
    duration: body.duration ?? 3,
    status: 'draft',
    shot_language_json: body.shot_language_json ?? {},
    first_frame_prompt: body.first_frame_prompt,
    last_frame_prompt: body.last_frame_prompt,
    motion_prompt: body.motion_prompt,
    negative_prompt: body.negative_prompt,
    character_refs: body.character_refs ?? [],
    asset_refs: body.asset_refs ?? [],
  } as Shot);
  ok(res, shot);
}));

directorRouter.get('/shots/:id', h(async (req, res) => {
  const id = parseId(req);
  const shot = col<Shot>('shots').get(id);
  if (!shot) throw new HttpError(404, '镜头不存在');
  const takes = col<StoryboardTake>('storyboard_takes').find((t) => t.shot_id === id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  ok(res, { shot, takes });
}));

directorRouter.patch('/shots/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<Shot>) };
  delete patch.id;
  const updated = col<Shot>('shots').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '镜头不存在');
  audit(actorOf(req), 'update', 'shot', parseId(req));
  ok(res, updated);
}));

directorRouter.delete('/shots/:id', h(async (req, res) => {
  const id = parseId(req);
  for (const t of col('storyboard_takes').find((t) => t.shot_id === id)) col('storyboard_takes').delete(t.id);
  ok(res, { deleted: col<Shot>('shots').delete(id) });
}));

/** LLM 生成本场次镜头清单（结构化） */
/** LLM 生成本场次镜头清单（按生产配置的时长预算推导镜头数与时长，异步任务） */
directorRouter.post('/story-scenes/:id/generate_shots', h(async (req, res) => {
  const id = parseId(req);
  const ss = col<StoryScene>('story_scenes').get(id);
  if (!ss) throw new HttpError(404, '场次不存在');
  const script = col<Script>('scripts').get(ss.script_id);
  if (!script) throw new HttpError(404, '剧本不存在');
  const body = req.body as { count?: number; profile_id?: string; mode?: 'replace' | 'append'; model_id?: string };
  const profile = body.profile_id
    ? profileStore().get(body.profile_id)
    : (findProfile(script.project_id, script.id) ?? ensureProfile(script.project_id, script.id));
  if (!profile) throw new HttpError(404, '生产配置不存在');

  const task = submitTask({
    task_type: 'director.generate_shots',
    queue: 'GPU-VISION',
    input: {
      script_id: script.id, scope: 'scene', scene_id: id,
      mode: body.mode ?? 'replace', profile_id: profile.id, count: body.count,
    },
    project_id: script.project_id,
  });
  audit(actorOf(req), 'generate_shots', 'story_scene', id, { profile: profile.id });
  ok(res, { task_id: task.id, profile_id: profile.id });
}));

// ==================== 分镜图（Storyboard Takes） ====================

/** 为镜头创建 N 张分镜候选（异步任务） */
directorRouter.post('/shots/:id/storyboards/generate', h(async (req, res) => {
  const shotId = parseId(req);
  const shot = col<Shot>('shots').get(shotId);
  if (!shot) throw new HttpError(404, '镜头不存在');
  const body = req.body as { count?: number; frame_type?: 'first' | 'last' | 'key'; prompt?: string; seed_base?: number };
  const count = Math.min(6, Math.max(1, body.count ?? 2));
  const frameType = body.frame_type ?? 'first';
  const takeIds: string[] = [];
  const tasks: string[] = [];
  for (let i = 0; i < count; i++) {
    const take = col<StoryboardTake>('storyboard_takes').insert({
      id: newId('take'),
      created_at: nowIso(),
      updated_at: nowIso(),
      shot_id: shotId,
      frame_type: frameType,
      prompt: body.prompt ?? (frameType === 'last' ? shot.last_frame_prompt ?? shot.first_frame_prompt ?? '' : shot.first_frame_prompt ?? ''),
      image_media_id: null,
      seed: body.seed_base != null ? body.seed_base + i : undefined,
      model_id: null,
      approval_status: 'candidate',
    } as StoryboardTake);
    takeIds.push(take.id);
    const task = submitTask({
      task_type: 'image.generate',
      queue: 'GPU-IMAGE',
      input: {
        shot_id: shotId,
        take_id: take.id,
        prompt: take.prompt,
        frame_type: frameType,
        seed: take.seed,
        task_id: undefined,
      },
      project_id: shot.project_id,
      idempotency_key: `take:${take.id}`,
    });
    tasks.push(task.id);
  }
  col<Shot>('shots').update(shotId, { status: shot.status === 'draft' ? 'storyboard' : shot.status });
  audit(actorOf(req), 'generate_storyboard', 'shot', shotId, { count });
  ok(res, { takes: takeIds, task_ids: tasks });
}));

/** 选定/锁定 take（锁定首尾帧） */
directorRouter.post('/takes/:id/select', h(async (req, res) => {
  const take = col<StoryboardTake>('storyboard_takes').get(parseId(req));
  if (!take) throw new HttpError(404, 'Take 不存在');
  const status = (req.body as { status?: StoryboardTake['approval_status'] }).status ?? 'selected';
  if (status === 'locked' && !take.image_media_id) throw new HttpError(400, 'Take 还没有生成结果，无法锁定');
  // 同 shot+frame_type 的其它 take 退回 candidate
  for (const t of col<StoryboardTake>('storyboard_takes').find((x) => x.shot_id === take.shot_id && x.frame_type === take.frame_type && x.id !== take.id && x.approval_status === status)) {
    col<StoryboardTake>('storyboard_takes').update(t.id, { approval_status: 'candidate' });
  }
  const updated = col<StoryboardTake>('storyboard_takes').update(take.id, { approval_status: status });
  // 锁定/选定后回写镜头的首/尾帧媒体（便于画布与批量流程直接引用）
  if (take.image_media_id && (status === 'locked' || status === 'selected')) {
    const patch = take.frame_type === 'last'
      ? { last_frame_media_id: take.image_media_id }
      : take.frame_type === 'first'
        ? { first_frame_media_id: take.image_media_id }
        : {};
    if (Object.keys(patch).length) col<Shot>('shots').update(take.shot_id, patch);
  }
  audit(actorOf(req), `take_${status}`, 'storyboard_take', take.id);
  ok(res, updated);
}));

directorRouter.delete('/takes/:id', h(async (req, res) => {
  const take = col<StoryboardTake>('storyboard_takes').get(parseId(req));
  if (!take) throw new HttpError(404, 'Take 不存在');
  if (take.approval_status === 'locked') throw new HttpError(409, '已锁定的 Take 不能删除，请先解锁');
  ok(res, { deleted: col<StoryboardTake>('storyboard_takes').delete(take.id) });
}));

/**
 * 镜头视频生成任务。
 * 提交前做能力校验（时长上限 / 首尾帧能力），超限显式拒绝而非静默截断
 * —— PRD《时长驱动的分镜生成》FR-H1 / FR-H2。
 */
directorRouter.post('/shots/:id/generate_video', h(async (req, res) => {
  const shotId = parseId(req);
  const shot = col<Shot>('shots').get(shotId);
  if (!shot) throw new HttpError(404, '镜头不存在');
  const body = req.body as {
    mode?: 't2v' | 'i2v' | 'first_last';
    motion?: string; duration?: number; fps?: number; seed?: number;
    first_frame_media_id?: string; last_frame_media_id?: string; model_id?: string;
  };
  const { resolveVideoModelForProject, alignDurationToModel, assertVideoCapability } = await import('../services/models/registry.js');
  const needLast = body.mode === 'first_last';
  let model;
  let aligned;
  try {
    // 模型路由：镜头显式指定 > 项目绑定 > 全局默认
    model = resolveVideoModelForProject(shot.project_id, body.model_id);
    aligned = alignDurationToModel(model, body.duration ?? shot.duration);
    assertVideoCapability(model, {
      durationSec: aligned.durationSec,
      needFirstFrame: body.mode === 'i2v' || needLast,
      needLastFrame: needLast,
    });
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  const task = submitTask({
    task_type: 'video.generate',
    queue: 'GPU-VIDEO',
    input: {
      shot_id: shotId,
      mode: body.mode,
      prompt: shot.first_frame_prompt,
      motion: body.motion ?? shot.motion_prompt,
      duration: aligned.durationSec,
      fps: body.fps ?? 12,
      seed: body.seed,
      first_frame_media_id: body.first_frame_media_id,
      last_frame_media_id: body.last_frame_media_id,
      model_id: model.id,
    },
    project_id: shot.project_id,
  });
  audit(actorOf(req), 'generate_video', 'shot', shotId, {
    mode: body.mode ?? 'i2v',
    duration: aligned.durationSec,
    model: model.display_name,
    duration_aligned: aligned.adjusted,
  });
  ok(res, {
    task_id: task.id,
    duration: aligned.durationSec,
    duration_aligned: aligned.adjusted,
    align_reason: aligned.reason,
    model: model.display_name,
  });
}));

/** 任务结果 → 镜头产出绑定：把完成的生成结果记录到镜头 */
directorRouter.get('/shots/:id/generations', h(async (req, res) => {
  const shotId = parseId(req);
  const tasks = col('generation_tasks')
    .find((t) => t.input_snapshot && (t.input_snapshot as Record<string, unknown>)['shot_id'] === shotId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  ok(res, tasks.map((t) => ({ id: t.id, task_type: t.task_type, status: t.status, progress: t.progress, result: t.result, created_at: t.created_at })));
}));

export { taskById };
