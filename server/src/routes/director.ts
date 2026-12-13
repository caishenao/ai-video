/** 导演台路由：剧本 / 场次 / 镜头 / 分镜图候选（结构化 JSON，先确认后绑定） */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { submitTask, taskById } from '../services/tasks/taskEngine.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type { MediaAsset, Project, Script, Shot, StoryboardTake, StoryScene } from '../domain/types.js';
import { ensureProfile, findProfile, profileStore } from '../services/director/productionProfile.js';
import { DEFAULT_FPS } from '../services/director/shotCompat.js';
import { secondsToFrames, framesToSeconds } from '../services/duration/budget.js';
import { screenplayInput } from '../services/director/screenplay.js';
import { alignDurationToModel, assertVideoCapability, resolveVideoModelForProject, validateModelBindings, videoLimits } from '../services/models/registry.js';
import { findUsableShotVideo, shotVideoCandidates } from '../services/director/timelineAssembly.js';

export const directorRouter = Router();

// ==================== 剧本 ====================

directorRouter.get('/scripts', h(async (req, res) => {
  const { items, total } = listQuery(col<Script>('scripts').all(), req, [{ key: 'project_id' }, { key: 'status' }]);
  ok(res, { items, total });
}));

directorRouter.post('/scripts', h(async (req, res) => {
  const body = req.body as Partial<Script>;
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  if (body.description !== undefined && typeof body.description !== 'string') throw new HttpError(400, '剧本描述应为文本');
  let screenplay = {};
  if (body.content_text !== undefined) {
    if (!col<Project>('projects').get(body.project_id)) throw new HttpError(404, '项目不存在');
    try { screenplay = screenplayInput(body.project_id, body.content_text, body.references); }
    catch (err) { throw new HttpError(400, (err as Error).message); }
  }
  const script = col<Script>('scripts').insert({
    id: newId('script'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    title: body.title ?? '未命名剧本',
    description: body.description,
    logline: body.logline,
    status: 'draft',
    version: 1,
    structured_content: body.structured_content ?? { synopsis: '', characters: [], episodes: [] },
    source_brief: body.source_brief,
    ...screenplay,
  } as Script);
  audit(actorOf(req), 'create', 'script', script.id);
  ok(res, script);
}));

directorRouter.post('/scripts/draft', h(async (req, res) => {
  const body = req.body as {
    project_id?: string; target?: 'description' | 'body'; title?: string; description?: string;
    brief?: string; content_text?: string; references?: unknown; text_model_id?: string;
  };
  const project = col<Project>('projects').get(body.project_id ?? '');
  if (!project) throw new HttpError(404, '项目不存在');
  const target = body.target === undefined ? 'body' : body.target;
  if (target !== 'description' && target !== 'body') throw new HttpError(400, '请选择生成剧本描述或正文');
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const brief = typeof body.brief === 'string' ? body.brief.trim() : '';
  const content = body.content_text ?? '';
  if (typeof content !== 'string') throw new HttpError(400, '请提供剧本正文');
  if (!title && !description && !brief && !content.trim()) throw new HttpError(400, '请填写创作要求、标题、描述或正文');
  let source;
  try {
    source = target === 'description' ? { content_text: content } : screenplayInput(project.id, content, body.references);
    validateModelBindings({ text: body.text_model_id });
  } catch (err) { throw new HttpError(400, (err as Error).message); }
  const task = submitTask({
    task_type: 'script.write', queue: 'GPU-VISION', project_id: project.id,
    input: { target, title, description, brief, ...source, text_model_id: body.text_model_id },
    max_retries: 0,
  });
  ok(res, { task_id: task.id });
}));

directorRouter.get('/scripts/:id', h(async (req, res) => {
  const script = col<Script>('scripts').get(parseId(req));
  if (!script) throw new HttpError(404, '剧本不存在');
  ok(res, script);
}));

directorRouter.patch('/scripts/:id', h(async (req, res) => {
  const { expected_version, ...patch } = req.body as Partial<Script> & { expected_version?: number };
  delete patch.id;
  delete patch.project_id;
  delete patch.shot_plan_version;
  const cur = col<Script>('scripts').get(parseId(req));
  if (!cur) throw new HttpError(404, '剧本不存在');
  if (expected_version !== undefined && expected_version !== cur.version) throw new HttpError(409, '剧本已在其他窗口更新，请重新打开剧本');
  if (patch.description !== undefined && typeof patch.description !== 'string') throw new HttpError(400, '剧本描述应为文本');
  if (patch.content_text !== undefined || patch.references !== undefined) {
    let updated;
    try { updated = screenplayInput(cur.project_id, patch.content_text ?? cur.content_text, patch.references ?? cur.references); }
    catch (err) { throw new HttpError(400, (err as Error).message); }
    const changed = updated.content_text !== cur.content_text || JSON.stringify(updated.references) !== JSON.stringify(cur.references ?? []);
    Object.assign(patch, updated, { version: cur.version + Number(changed) });
  }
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
  const fps = col<Project>('projects').get(body.project_id)?.fps || DEFAULT_FPS;
  const duration = body.duration ?? 3;
  if (!Number.isFinite(duration) || duration <= 0) throw new HttpError(400, '镜头时长需要大于 0');
  const frames = secondsToFrames(duration, fps);
  const shot = col<Shot>('shots').insert({
    id: newId('shot'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    story_scene_id: body.story_scene_id,
    order_no: body.order_no ?? siblings.length + 1,
    title: body.title ?? `镜头 ${siblings.length + 1}`,
    duration: framesToSeconds(frames, fps),
    duration_frames: frames,
    fps,
    continuity_type: 'CUT',
    budget_source: 'manual',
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
  delete patch.selected_video_media_id;
  delete patch.generation_duration_sec;
  const id = parseId(req);
  const current = col<Shot>('shots').get(id);
  if (!current) throw new HttpError(404, '镜头不存在');
  if (patch.code_animation_json !== undefined) {
    const animation = patch.code_animation_json;
    if (animation !== null && (!animation || animation.engine !== 'canvas2d' || typeof animation.code !== 'string'
      || animation.code.length > 50_000 || !Number.isFinite(animation.duration_sec) || animation.duration_sec <= 0
      || !Number.isInteger(animation.width) || animation.width < 160 || animation.width > 1920
      || !Number.isInteger(animation.height) || animation.height < 90 || animation.height > 1080
      || !Array.isArray(animation.exports ?? []) || (animation.exports ?? []).some((item) => typeof item?.media_id !== 'string'))) {
      throw new HttpError(400, '代码动画数据格式无效');
    }
  }
  if (patch.duration !== undefined || patch.duration_frames !== undefined || patch.fps !== undefined) {
    const fps = patch.fps ?? (current.fps || DEFAULT_FPS);
    if (!Number.isFinite(fps) || fps <= 0) throw new HttpError(400, '镜头帧率需要大于 0');
    if (patch.duration !== undefined && (!Number.isFinite(patch.duration) || patch.duration <= 0)) throw new HttpError(400, '镜头时长需要大于 0');
    const frames = patch.duration_frames ?? (patch.duration !== undefined
      ? secondsToFrames(patch.duration, fps)
      : current.duration_frames ?? secondsToFrames(current.duration, fps));
    if (!Number.isInteger(frames) || frames <= 0) throw new HttpError(400, '镜头帧数需要为正整数');
    Object.assign(patch, { fps, duration_frames: frames, duration: framesToSeconds(frames, fps) });
    if (frames !== current.duration_frames || fps !== current.fps) patch.generation_duration_sec = null;
  }
  const updated = col<Shot>('shots').update(id, patch)!;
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
        reference_image_media_id: frameType === 'last' ? shot.first_frame_media_id ?? undefined : undefined,
        reference_video_media_ids: shot.character_refs.map((ref) => {
          const action = ref.state_json?.action_id ? col('character_actions').get(ref.state_json.action_id) : undefined;
          return action?.media_id;
        }).filter((mediaId): mediaId is string => typeof mediaId === 'string'),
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
  if (!['candidate', 'selected', 'locked', 'rejected'].includes(status)) throw new HttpError(400, '无效的参考帧状态');
  if (status === 'locked' && !take.image_media_id) throw new HttpError(400, 'Take 还没有生成结果，无法锁定');
  // 同一类型只保留一个采用的候选，避免镜头字段与候选状态不一致。
  if (status === 'locked' || status === 'selected') {
    for (const t of col<StoryboardTake>('storyboard_takes').find((x) => x.shot_id === take.shot_id && x.frame_type === take.frame_type
      && x.id !== take.id && (x.approval_status === 'locked' || x.approval_status === 'selected'))) {
      col<StoryboardTake>('storyboard_takes').update(t.id, { approval_status: 'candidate' });
    }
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
  } else if (status === 'candidate' || status === 'rejected') {
    const shot = col<Shot>('shots').get(take.shot_id);
    const field = take.frame_type === 'first' ? 'first_frame_media_id' : take.frame_type === 'last' ? 'last_frame_media_id' : undefined;
    if (field && shot?.[field] === take.image_media_id) {
      const replacement = col<StoryboardTake>('storyboard_takes').find((item) => item.shot_id === take.shot_id && item.frame_type === take.frame_type
        && item.id !== take.id && (item.approval_status === 'locked' || item.approval_status === 'selected') && Boolean(item.image_media_id));
      col<Shot>('shots').update(take.shot_id, { [field]: replacement[0]?.image_media_id ?? null });
    }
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

directorRouter.post('/shots/:id/animation-script/generate', h(async (req, res) => {
  const id = parseId(req);
  const shot = col<Shot>('shots').get(id);
  if (!shot) throw new HttpError(404, '镜头不存在');
  const body = req.body as { mode?: 'shot' | 'scene'; text_model_id?: string };
  const scene = col<StoryScene>('story_scenes').get(shot.story_scene_id);
  if (body.mode === 'scene' && !scene?.scene_id) throw new HttpError(400, '请先为该镜头关联场景');
  const project = col<Project>('projects').get(shot.project_id);
  if (!project) throw new HttpError(404, '项目不存在');
  const task = submitTask({
    task_type: 'director.animation_script.generate',
    queue: 'GPU-VISION',
    project_id: project.id,
    model_id: body.text_model_id ?? undefined,
    input: { shot_id: shot.id, mode: body.mode === 'scene' ? 'scene' : 'shot', text_model_id: body.text_model_id },
    max_retries: 0,
  });
  audit(actorOf(req), 'generate_animation_script', 'shot', shot.id, { mode: body.mode ?? 'shot' });
  ok(res, { task_id: task.id });
}));

directorRouter.post('/shots/:id/animation-export', h(async (req, res) => {
  const id = parseId(req);
  const shot = col<Shot>('shots').get(id);
  if (!shot) throw new HttpError(404, '镜头不存在');
  const mediaId = (req.body as { media_id?: unknown }).media_id;
  const media = typeof mediaId === 'string' ? col('media_assets').get(mediaId) : undefined;
  const project = col<Project>('projects').get(shot.project_id);
  if (!media || media.media_type !== 'video' || media.workspace_id !== project?.workspace_id) {
    throw new HttpError(400, '导出文件必须是当前工作区的视频');
  }
  const animation = shot.code_animation_json;
  if (!animation) throw new HttpError(409, '请先保存代码动画');
  const exports = [...(animation.exports ?? []).filter((item) => item.media_id !== media.id), { media_id: media.id, created_at: nowIso() }];
  const updated = col<Shot>('shots').update(id, { code_animation_json: { ...animation, exports } });
  audit(actorOf(req), 'attach_animation_export', 'shot', shot.id, { media_id: media.id });
  ok(res, updated);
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
    mode?: 't2v' | 'i2v' | 'first_last' | 'v2v' | 'auto';
    motion?: string; duration?: number; fps?: number; seed?: number;
    first_frame_media_id?: string; last_frame_media_id?: string; model_id?: string;
    modification_prompt?: string; reference_image_media_ids?: string[];
    source_video_media_id?: string; uploaded_video_media_id?: string;
  };
  if (body.mode !== undefined && !['t2v', 'i2v', 'first_last', 'v2v', 'auto'].includes(body.mode)) {
    throw new HttpError(400, '视频生成模式无效');
  }
  if ((body.source_video_media_id !== undefined && typeof body.source_video_media_id !== 'string')
    || (body.uploaded_video_media_id !== undefined && typeof body.uploaded_video_media_id !== 'string')) {
    throw new HttpError(400, '源视频媒体 ID 格式无效');
  }
  if (body.modification_prompt !== undefined && (typeof body.modification_prompt !== 'string' || body.modification_prompt.length > 1200)) {
    throw new HttpError(400, '视频修改说明最多 1200 字');
  }
  const modificationPrompt = body.modification_prompt?.trim();
  if (body.modification_prompt !== undefined && !modificationPrompt) throw new HttpError(400, '请填写视频修改说明');
  const referenceIds = body.reference_image_media_ids ?? [];
  if (!Array.isArray(referenceIds) || referenceIds.some((id) => typeof id !== 'string')) throw new HttpError(400, '参考图片媒体 ID 格式无效');
  if (body.source_video_media_id && body.uploaded_video_media_id) throw new HttpError(400, '请只选择一个源视频');
  const auto = body.mode === 'auto';
  const project = col<Project>('projects').get(shot.project_id);
  if (!project) throw new HttpError(404, '项目不存在');
  const scene = col<StoryScene>('story_scenes').get(shot.story_scene_id);
  const profile = findProfile(shot.project_id, scene?.script_id);
  const preferred = body.model_id || (auto ? shot.model_id ?? profile?.video_model_id ?? undefined : undefined);
  let mode: 't2v' | 'i2v' | 'first_last' | 'v2v' | undefined;
  let model;
  let aligned;
  try {
    model = resolveVideoModelForProject(shot.project_id, preferred);
    if (auto && preferred && model.id !== preferred) throw new Error('镜头绑定的视频模型已停用，请重新选择模型并拆镜');
    const modes = model.video_config?.supported_modes;
    if (referenceIds.length) {
      const supportsMultipleImages = modes?.length ? modes.includes('multi_ref') : model.feature_flags?.multi_reference === true;
      if (!supportsMultipleImages) throw new Error(`模型「${model.display_name}」未启用多参考图能力`);
      if (referenceIds.length > (videoLimits(model).max_input_images ?? 2)) {
        throw new Error(`当前模型最多接收 ${videoLimits(model).max_input_images ?? 2} 张参考图`);
      }
    }
    const sourceVideoId = body.uploaded_video_media_id ?? body.source_video_media_id;
    if (sourceVideoId) {
      const provider = col('model_providers').get(model.provider_id) as { provider_type?: string } | undefined;
      const providerSupportsV2V = ['openai_compatible', 'volcengine', 'kling', 'minimax', 'custom'].includes(provider?.provider_type ?? '')
        || ['openai_video', 'volcengine_seedance', 'kling_video', 'custom_video'].includes(model.api_protocol ?? '');
      const modelSupportsV2V = modes?.length ? modes.includes('v2v') : model.feature_flags?.video_to_video === true;
      if (!providerSupportsV2V || !modelSupportsV2V) throw new Error(`模型「${model.display_name}」不支持视频生视频`);
      if (body.uploaded_video_media_id) {
        const media = col<MediaAsset>('media_assets').get(sourceVideoId);
        if (!media || media.media_type !== 'video' || media.workspace_id !== project.workspace_id) {
          throw new Error('上传的视频必须属于当前项目工作区');
        }
      } else {
        const candidates = shotVideoCandidates(shot.project_id, [shot.id]).get(shot.id) ?? [];
        const source = await findUsableShotVideo(project.workspace_id, candidates.filter((item) => item.media_id === sourceVideoId));
        if (!source) throw new Error('源视频不是此镜头的可用视频版本');
      }
      mode = 'v2v';
    } else if (body.mode === 'v2v') {
      throw new Error('视频生视频需要先选择一个源视频版本');
    } else if (auto) {
      const flags = model.feature_flags;
      const supports = modes?.length ? modes : [
        ...(flags?.text_to_video !== false ? ['t2v'] : []),
        ...(flags?.first_frame !== false && flags?.image_to_video !== false ? ['i2v'] : []),
        ...(flags?.last_frame ? ['first_last_frame'] : []),
      ];
      if (shot.first_frame_media_id && shot.last_frame_media_id && supports.includes('first_last_frame')) mode = 'first_last';
      else if (shot.first_frame_media_id && supports.includes('i2v')) mode = 'i2v';
      else if (supports.includes('t2v') || supports.includes('multi_ref')) mode = 't2v';
      else if (supports.includes('i2v')) mode = 'i2v';
      else if (supports.includes('first_last_frame')) mode = 'first_last';
      else throw new Error('所选模型需要视频输入，请选择支持文生视频或图生视频的模型');
    } else if (body.mode !== 'auto') mode = body.mode;
    for (const mediaId of referenceIds) {
      const media = col<MediaAsset>('media_assets').get(mediaId);
      if (!media || media.media_type !== 'image' || media.workspace_id !== project.workspace_id) {
        throw new Error('参考图片必须属于当前项目工作区');
      }
    }
    aligned = alignDurationToModel(model, body.duration ?? shot.generation_duration_sec ?? shot.duration);
    assertVideoCapability(model, {
      durationSec: aligned.durationSec,
      needFirstFrame: mode === 'i2v' || mode === 'first_last',
      needLastFrame: mode === 'first_last',
    });
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  const task = submitTask({
    task_type: 'video.generate',
    queue: 'GPU-VIDEO',
    input: {
      shot_id: shotId,
      mode,
      prompt: auto ? undefined : shot.first_frame_prompt,
      motion: body.motion ?? shot.motion_prompt,
      duration: aligned.durationSec,
      fps: body.fps ?? (auto ? shot.fps : 12),
      seed: body.seed,
      first_frame_media_id: body.first_frame_media_id,
      last_frame_media_id: body.last_frame_media_id,
      model_id: model.id,
      auto_frames: auto,
      image_model_id: auto ? profile?.image_model_id || project?.model_bindings?.image_gen : undefined,
      modification_prompt: modificationPrompt,
      reference_image_media_ids: referenceIds,
      source_video_media_id: body.source_video_media_id,
      uploaded_video_media_id: body.uploaded_video_media_id,
    },
    project_id: shot.project_id,
    model_id: model.id,
    idempotency_key: auto ? `shot-video:${shot.id}` : undefined,
  });
  audit(actorOf(req), 'generate_video', 'shot', shotId, {
    mode: mode ?? body.mode ?? 'i2v',
    duration: aligned.durationSec,
    model: model.display_name,
    duration_aligned: aligned.adjusted,
    modification_prompt: Boolean(modificationPrompt),
    reference_images: referenceIds.length,
  });
  ok(res, {
    task_id: task.id,
    duration: aligned.durationSec,
    duration_aligned: aligned.adjusted,
    align_reason: aligned.reason,
    model: model.display_name,
  });
}));

directorRouter.post('/shots/:id/video-selection', h(async (req, res) => {
  const shot = col<Shot>('shots').get(parseId(req));
  if (!shot) throw new HttpError(404, '镜头不存在');
  const project = col<Project>('projects').get(shot.project_id);
  if (!project) throw new HttpError(404, '项目不存在');
  const mediaId = req.body.media_id as string | null | undefined;
  if (mediaId !== null) {
    const candidates = shotVideoCandidates(project.id, [shot.id]).get(shot.id) ?? [];
    const video = await findUsableShotVideo(project.workspace_id, candidates.filter((candidate) => candidate.media_id === mediaId));
    if (!video) throw new HttpError(400, '该视频不是此镜头的可用候选');
  }
  const updated = col<Shot>('shots').update(shot.id, { selected_video_media_id: mediaId });
  if (!updated) throw new HttpError(404, '镜头不存在');
  ok(res, updated);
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
