/** 实体路由：项目 / 角色（含 Look/Voice/版本/导入解析）/ 场景（白模）/ 资产 */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { emit } from '../core/events.js';
import { submitTask } from '../services/tasks/taskEngine.js';
import { previewOperations, applyOperations, createSceneVersion, roomTemplate, streetTemplate, officeTemplate } from '../services/scene/sceneOps.js';
import { saveMediaBuffer, defaultWorkspaceId, getMedia, mediaStorage } from '../services/media/mediaService.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type {
  Asset, AssetVersion, Character, CharacterAction, CharacterExpression, CharacterIngestion, CharacterLook,
  CharacterVersion, CharacterView, CharacterViewType, Project, ProjectType, Scene, SceneGraph, SceneOperation,
  SceneVersion, VoiceProfile, Workspace,
} from '../domain/types.js';
import { validateModelBindings } from '../services/models/registry.js';
import { characterKit, identityReferenceHint, listViews, primaryView, readyViews, referenceMediaIds, scheduleViewCompletion, VIEW_TYPES, viewPromptOf } from '../services/character/characterKit.js';

export const entityRouter = Router();

// ==================== 项目 ====================

entityRouter.get('/projects', h(async (req, res) => {
  const { items, total } = listQuery(col<Project>('projects').all(), req, [{ key: 'status' }, { key: 'workspace_id' }, { key: 'type' }]);
  ok(res, { items, total });
}));

const PROJECT_TYPES: ProjectType[] = ['ai_video', 'repaint'];

/** 创建/更新项目时的业务校验：类型合法 + 模型绑定有效 */
function assertProjectPayload(body: Partial<Project>): void {
  if (body.type != null && !PROJECT_TYPES.includes(body.type)) {
    throw new HttpError(400, `项目类型必须是 ${PROJECT_TYPES.join(' / ')} 之一`);
  }
  try {
    validateModelBindings(body.model_bindings);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
}

entityRouter.post('/projects', h(async (req, res) => {
  const ws = col<Workspace>('workspaces').all()[0];
  const body = req.body as Partial<Project>;
  if (!body.name?.trim()) throw new HttpError(400, '项目名称必填');
  assertProjectPayload(body);
  const project = col<Project>('projects').insert({
    id: newId('proj'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: ws.id,
    name: body.name,
    type: body.type ?? 'ai_video',
    description: body.description,
    aspect_ratio: body.aspect_ratio ?? '16:9',
    fps: body.fps ?? 24,
    style_guide: body.style_guide,
    quality_target: body.quality_target ?? '1080p',
    model_bindings: body.model_bindings ?? {},
    status: 'active',
  } as Project);
  // 默认时间线
  col('timelines').insert({
    id: newId('tl'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: project.id,
    name: '主线时间线',
    fps: project.fps,
    width: project.aspect_ratio === '9:16' ? 1080 : 1920,
    height: project.aspect_ratio === '9:16' ? 1920 : 1080,
    tracks: [
      { id: newId('trk'), kind: 'video', name: '视频轨 1', clips: [] },
      { id: newId('trk'), kind: 'subtitle', name: '字幕轨', clips: [] },
    ],
  });
  audit(actorOf(req), 'create', 'project', project.id, { name: project.name });
  ok(res, project);
}));

entityRouter.get('/projects/:id', h(async (req, res) => {
  const p = col<Project>('projects').get(parseId(req));
  if (!p) throw new HttpError(404, '项目不存在');
  ok(res, p);
}));

entityRouter.patch('/projects/:id', h(async (req, res) => {
  const id = parseId(req);
  const patch = req.body as Partial<Project>;
  delete patch.id;
  assertProjectPayload(patch);
  const updated = col<Project>('projects').update(id, patch);
  if (!updated) throw new HttpError(404, '项目不存在');
  audit(actorOf(req), 'update', 'project', id);
  ok(res, updated);
}));

entityRouter.post('/projects/:id/archive', h(async (req, res) => {
  const updated = col<Project>('projects').update(parseId(req), { status: 'archived' });
  if (!updated) throw new HttpError(404, '项目不存在');
  ok(res, updated);
}));

entityRouter.post('/projects/:id/duplicate', h(async (req, res) => {
  const src = col<Project>('projects').get(parseId(req));
  if (!src) throw new HttpError(404, '项目不存在');
  const copy = col<Project>('projects').insert({
    ...structuredClone(src),
    id: newId('proj'),
    name: `${src.name}（副本）`,
    created_at: nowIso(),
    updated_at: nowIso(),
  });
  ok(res, copy);
}));

entityRouter.delete('/projects/:id', h(async (req, res) => {
  const id = parseId(req);
  // 引用保护：任一业务对象仍挂在项目下时拒绝删除（显式提示数量，先清理再删）
  const timelines = col('timelines').find((t: { project_id: string; name?: string }) => t.project_id === id);
  // 建项目时自动生成的「主线时间线」不算业务数据，随项目一并清理
  const autoTimelines = timelines.filter((t) => t.name === '主线时间线');
  const customTimelines = timelines.filter((t) => t.name !== '主线时间线');
  const checks: Array<[string, number]> = [
    ['镜头', col('shots').find((s: { project_id: string }) => s.project_id === id).length],
    ['剧本', col('scripts').find((s: { project_id: string }) => s.project_id === id).length],
    ['角色', col('characters').find((c: { project_id?: string }) => c.project_id === id).length],
    ['场景', col('scenes').find((s: { project_id?: string }) => s.project_id === id).length],
    ['资产', col('assets').find((a: { project_id?: string }) => a.project_id === id).length],
    ['画布', col('workflow_graphs').find((g: { project_id: string }) => g.project_id === id).length],
    ['时间线', customTimelines.length],
  ];
  const used = checks.filter(([, n]) => n > 0).map(([label, n]) => `${label} ${n}`);
  if (used.length) throw new HttpError(409, `项目下还有 ${used.join('、')}，无法直接删除`);
  const okDel = col<Project>('projects').delete(id);
  if (!okDel) throw new HttpError(404, '项目不存在');
  for (const t of autoTimelines) col('timelines').delete(t.id);
  audit(actorOf(req), 'delete', 'project', id);
  ok(res, { deleted: true });
}));

// 项目详情聚合（一次拿全项目数据）
entityRouter.get('/projects/:id/overview', h(async (req, res) => {
  const id = parseId(req);
  const project = col<Project>('projects').get(id);
  if (!project) throw new HttpError(404, '项目不存在');
  ok(res, {
    project,
    scripts: col('scripts').find((s: { project_id: string }) => s.project_id === id),
    shots: col('shots').find((s: { project_id: string }) => s.project_id === id).sort((a, b) => a.order_no - b.order_no),
    timelines: col('timelines').find((t: { project_id: string }) => t.project_id === id),
    graphs: col('workflow_graphs').find((g: { project_id: string }) => g.project_id === id),
    characters: col('characters').find((c: { project_id?: string }) => c.project_id === id),
    scenes: col('scenes').find((s: { project_id?: string }) => s.project_id === id),
    assets: col('assets').find((a: { project_id?: string }) => a.project_id === id),
    tasks: col('generation_tasks').find((t: { project_id?: string }) => t.project_id === id).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 20),
  });
}));

// ==================== 角色 ====================

entityRouter.get('/characters', h(async (req, res) => {
  const { items, total } = listQuery(col<Character>('characters').all(), req, [{ key: 'workspace_id' }, { key: 'project_id' }]);
  ok(res, { items, total });
}));

entityRouter.post('/characters', h(async (req, res) => {
  const body = req.body as Partial<Character>;
  if (!body.name) throw new HttpError(400, '角色名称必填');
  const ws = col<Workspace>('workspaces').all()[0];
  const character = col<Character>('characters').insert({
    id: newId('char'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: ws.id,
    project_id: body.project_id ?? null,
    name: body.name,
    handle: body.handle,
    identity_profile: body.identity_profile ?? {},
    status: 'draft',
  } as Character);
  // 默认身份版本
  const ver = col<CharacterVersion>('character_versions').insert({
    id: newId('cver'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: character.id,
    version: 1,
    identity_refs: [],
    description: '初始身份版本',
    model_refs: [],
    status: 'active',
  } as CharacterVersion);
  col<Character>('characters').update(character.id, { active_version_id: ver.id });
  audit(actorOf(req), 'create', 'character', character.id);
  ok(res, character);
}));

entityRouter.get('/characters/:id', h(async (req, res) => {
  const id = parseId(req);
  const character = col<Character>('characters').get(id);
  if (!character) throw new HttpError(404, '角色不存在');
  ok(res, {
    character,
    versions: col<CharacterVersion>('character_versions').find((v) => v.character_id === id),
    looks: col<CharacterLook>('character_looks').find((v) => v.character_id === id),
    voices: col<VoiceProfile>('voice_profiles').find((v) => v.character_id === id),
    ingestions: col<CharacterIngestion>('character_ingestions').find((v) => v.character_id === id),
    ...characterKit(id),
    // 参考素材不足时给出生成前置提醒（前端提示 + 生成日志）
    reference_hint: identityReferenceHint(character),
    shot_refs: col('shots').all().filter((s: { character_refs: Array<{ character_id: string }> }) => s.character_refs?.some((r) => r.character_id === id)).length,
  });
}));

entityRouter.patch('/characters/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<Character>) };
  delete patch.id;
  const updated = col<Character>('characters').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '角色不存在');
  audit(actorOf(req), 'update', 'character', parseId(req));
  ok(res, updated);
}));

entityRouter.delete('/characters/:id', h(async (req, res) => {
  const id = parseId(req);
  const usedInShots = col('shots').all().filter((s: { character_refs: Array<{ character_id: string }> }) => s.character_refs?.some((r) => r.character_id === id));
  const usedInCanvas = col('workflow_graphs').all().filter((g: { graph_json: { nodes: Array<{ config: Record<string, unknown> }> } }) =>
    g.graph_json?.nodes?.some((n) => n.config?.['character_id'] === id));
  if (usedInShots.length || usedInCanvas.length) {
    throw new HttpError(409, `角色被 ${usedInShots.length} 个镜头和 ${usedInCanvas.length} 个画布引用；请先移除引用（或使用"仅归档"）`);
  }
  for (const l of col('character_looks').find((v) => v.character_id === id)) col('character_looks').delete(l.id);
  for (const v of col('character_versions').find((v) => v.character_id === id)) col('character_versions').delete(v.id);
  for (const v of col('voice_profiles').find((v) => v.character_id === id)) col('voice_profiles').delete(v.id);
  for (const v of col('character_views').find((v) => v.character_id === id)) col('character_views').delete(v.id);
  for (const v of col('character_expressions').find((v) => v.character_id === id)) col('character_expressions').delete(v.id);
  for (const v of col('character_actions').find((v) => v.character_id === id)) col('character_actions').delete(v.id);
  col<Character>('characters').delete(id);
  audit(actorOf(req), 'delete', 'character', id);
  ok(res, { deleted: true });
}));

// ---- 角色版本 ----
entityRouter.post('/characters/:id/versions', h(async (req, res) => {
  const characterId = parseId(req);
  const prev = col<CharacterVersion>('character_versions').find((v) => v.character_id === characterId);
  const maxV = prev.reduce((m, v) => Math.max(m, v.version), 0);
  const src = prev.find((v) => v.id === col<Character>('characters').get(characterId)?.active_version_id);
  const ver = col<CharacterVersion>('character_versions').insert({
    id: newId('cver'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    version: maxV + 1,
    identity_refs: src?.identity_refs ?? [],
    description: (req.body as { description?: string }).description ?? `基于 v${maxV} 的快照`,
    model_refs: src?.model_refs ?? [],
    status: 'draft',
  } as CharacterVersion);
  ok(res, ver);
}));

entityRouter.post('/characters/:id/looks', h(async (req, res) => {
  const characterId = parseId(req);
  const body = req.body as Partial<CharacterLook>;
  if (!body.name) throw new HttpError(400, '造型名称必填');
  const look = col<CharacterLook>('character_looks').insert({
    id: newId('look'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    name: body.name,
    hair: body.hair,
    makeup: body.makeup,
    accessories: body.accessories,
    season_time: body.season_time,
    valid_story_range: body.valid_story_range,
    reference_media_ids: body.reference_media_ids ?? [],
  } as CharacterLook);
  audit(actorOf(req), 'create', 'character_look', look.id);
  ok(res, look);
}));

entityRouter.patch('/looks/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<CharacterLook>) };
  delete patch.id;
  delete patch.character_id;
  const updated = col<CharacterLook>('character_looks').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '造型不存在');
  ok(res, updated);
}));

entityRouter.delete('/looks/:id', h(async (req, res) => {
  const id = parseId(req);
  const used = col('shots').all().filter((s: { character_refs: Array<{ look_id?: string }> }) => s.character_refs?.some((r) => r.look_id === id));
  if (used.length) throw new HttpError(409, `造型被 ${used.length} 个镜头引用`);
  ok(res, { deleted: col<CharacterLook>('character_looks').delete(id) });
}));

entityRouter.post('/characters/:id/voices', h(async (req, res) => {
  const characterId = parseId(req);
  const body = req.body as Partial<VoiceProfile>;
  const voice = col<VoiceProfile>('voice_profiles').insert({
    id: newId('voice'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    provider_model_id: body.provider_model_id ?? null,
    voice_asset_id: body.voice_asset_id ?? null,
    clone_model: body.clone_model,
    language: body.language ?? 'zh-CN',
    style_notes: body.style_notes,
    consent_id: body.consent_id ?? null,
  } as VoiceProfile);
  ok(res, voice);
}));

entityRouter.delete('/voices/:id', h(async (req, res) => {
  ok(res, { deleted: col<VoiceProfile>('voice_profiles').delete(parseId(req)) });
}));

// ---- 角色参考素材库（多视角标准图 / 表情 / 动作） ----

/** 角色身份描述（用于 AI 生成参考素材时的提示词锚点） */
function identityPromptOf(c: Character): string {
  const id = c.identity_profile ?? {};
  return [c.name, id.stable_appearance, id.body_features, id.age_band ? `年龄段:${id.age_band}` : '']
    .filter(Boolean)
    .join('，');
}

entityRouter.post('/characters/:id/views', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as Partial<CharacterView>;
  if (!body.media_id) throw new HttpError(400, '缺少参考图 media_id');
  if (!body.view_type) throw new HttpError(400, '请选择视角类型');
  const media = getMedia(body.media_id);
  if (!media || media.media_type !== 'image') throw new HttpError(400, '参考图必须是图片媒体');
  // 同一视角位只保留一张：新增即替换
  for (const v of listViews(characterId)) {
    if (v.view_type === body.view_type && v.look_id === (body.look_id ?? null)) col<CharacterView>('character_views').delete(v.id);
  }
  const view = col<CharacterView>('character_views').insert({
    id: newId('cview'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    view_type: body.view_type,
    media_id: body.media_id,
    label: body.label,
    note: body.note,
    look_id: body.look_id ?? null,
    style: body.style,
    is_primary: body.is_primary ?? false,
    source: body.source ?? 'upload',
    model_id: body.model_id ?? null,
    status: 'ready',
  } as CharacterView);
  // 主参考图唯一
  if (view.is_primary) {
    for (const v of listViews(characterId)) {
      if (v.id !== view.id && v.is_primary) col<CharacterView>('character_views').update(v.id, { is_primary: false });
    }
  }
  audit(actorOf(req), 'create', 'character_view', view.id, { view_type: view.view_type });
  ok(res, view);
}));

/**
 * 一键补齐缺失视角：所有视角统一以正面头像为锚点 AI 派生，保证人物/服装/画风一致。
 * 已有视角跳过；生成中的视角不重复提交。
 */
entityRouter.post('/characters/:id/views/auto-complete', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as { view_types?: CharacterViewType[]; prompt_suffix?: string };
  const types = body.view_types?.length ? body.view_types : undefined;
  for (const t of types ?? []) {
    if (!VIEW_TYPES.some((v) => v.key === t)) throw new HttpError(400, `视角类型不合法：${t}`);
  }
  // 锚点：正面头像优先，否则任意已就绪视角（正面头像是最佳基准）
  const ready = readyViews(characterId);
  const anchor = ready.find((v) => v.view_type === 'front_portrait')?.media_id ?? ready[0]?.media_id;
  if (!anchor) throw new HttpError(400, '请先上传一张角色参考图（正面头像最佳），AI 生图需要以人物为基准');
  const submitted = scheduleViewCompletion(characterId, { viewTypes: types, promptSuffix: body.prompt_suffix, anchorMediaId: anchor });
  if (!submitted.length) {
    const pending = listViews(characterId).filter((v) => v.status === 'generating').length;
    throw new HttpError(409, pending ? `已有 ${pending} 个视角正在生成中，请稍候` : '所有视角均已存在，无需补齐');
  }
  audit(actorOf(req), 'auto_complete_views', 'character', characterId, { count: submitted.length });
  ok(res, { submitted, count: submitted.length });
}));

entityRouter.patch('/views/:id', h(async (req, res) => {
  const id = parseId(req);
  const patch = { ...(req.body as Partial<CharacterView>) };
  delete patch.id;
  delete patch.character_id;
  const updated = col<CharacterView>('character_views').update(id, patch);
  if (!updated) throw new HttpError(404, '视角素材不存在');
  if (updated.is_primary) {
    for (const v of listViews(updated.character_id)) {
      if (v.id !== id && v.is_primary) col<CharacterView>('character_views').update(v.id, { is_primary: false });
    }
  }
  ok(res, updated);
}));

entityRouter.delete('/views/:id', h(async (req, res) => {
  ok(res, { deleted: col<CharacterView>('character_views').delete(parseId(req)) });
}));

entityRouter.post('/characters/:id/expressions', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as Partial<CharacterExpression>;
  if (!body.label?.trim()) throw new HttpError(400, '表情标签必填');
  if (!body.media_id) throw new HttpError(400, '缺少表情图 media_id');
  const media = getMedia(body.media_id);
  if (!media || media.media_type !== 'image') throw new HttpError(400, '表情素材必须是图片媒体');
  const expr = col<CharacterExpression>('character_expressions').insert({
    id: newId('cexpr'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    label: body.label.trim(),
    media_id: body.media_id,
    prompt: body.prompt,
    note: body.note,
    source: body.source ?? 'upload',
    model_id: body.model_id ?? null,
  } as CharacterExpression);
  audit(actorOf(req), 'create', 'character_expression', expr.id, { label: expr.label });
  ok(res, expr);
}));

entityRouter.patch('/expressions/:id', h(async (req, res) => {
  const id = parseId(req);
  const patch = { ...(req.body as Partial<CharacterExpression>) };
  delete patch.id;
  delete patch.character_id;
  const updated = col<CharacterExpression>('character_expressions').update(id, patch);
  if (!updated) throw new HttpError(404, '表情素材不存在');
  ok(res, updated);
}));

entityRouter.delete('/expressions/:id', h(async (req, res) => {
  ok(res, { deleted: col<CharacterExpression>('character_expressions').delete(parseId(req)) });
}));

entityRouter.post('/characters/:id/actions', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as Partial<CharacterAction>;
  if (!body.label?.trim()) throw new HttpError(400, '动作标签必填');
  if (!body.media_id) throw new HttpError(400, '缺少动作视频 media_id');
  const media = getMedia(body.media_id);
  if (!media || media.media_type !== 'video') throw new HttpError(400, '动作素材必须是视频媒体');
  const action = col<CharacterAction>('character_actions').insert({
    id: newId('cact'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    label: body.label.trim(),
    media_id: body.media_id,
    prompt: body.prompt,
    note: body.note,
    duration: body.duration ?? media.duration,
    source: body.source ?? 'upload',
    model_id: body.model_id ?? null,
  } as CharacterAction);
  audit(actorOf(req), 'create', 'character_action', action.id, { label: action.label });
  ok(res, action);
}));

entityRouter.patch('/actions/:id', h(async (req, res) => {
  const id = parseId(req);
  const patch = { ...(req.body as Partial<CharacterAction>) };
  delete patch.id;
  delete patch.character_id;
  const updated = col<CharacterAction>('character_actions').update(id, patch);
  if (!updated) throw new HttpError(404, '动作素材不存在');
  ok(res, updated);
}));

entityRouter.delete('/actions/:id', h(async (req, res) => {
  ok(res, { deleted: col<CharacterAction>('character_actions').delete(parseId(req)) });
}));

/**
 * AI 生成多视角标准图：以已有参考图为人物锚点，补齐缺失的视角位。
 * 一致性优先级：正面头像 > 全身 > 45° > 侧面。
 */
entityRouter.post('/characters/:id/views/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as { view_type?: CharacterViewType; label?: string; prompt?: string };
  const viewType = body.view_type ?? 'custom';
  if (!VIEW_TYPES.some((v) => v.key === viewType)) throw new HttpError(400, '视角类型不合法');
  const { routeModelForProject } = await import('../services/models/registry.js');
  const model = routeModelForProject('image_gen', character.project_id ?? null);
  if (!model) throw new HttpError(400, '没有可用的图像生成模型，请在模型管理中启用 image_gen 能力');
  // 已有参考图作为人物锚点（排除同视角位）
  const existing = referenceMediaIds(characterId);
  if (!existing.length) {
    throw new HttpError(400, '请先上传至少一张角色参考图（正面头像最佳），AI 生成其它视角需要以人物为锚点');
  }
  const prompt = body.prompt?.trim() || viewPromptOf(viewType, identityPromptOf(character));
  const task = submitTask({
    task_type: 'character.view.generate',
    queue: 'GPU-IMAGE',
    input: {
      character_id: characterId,
      view_type: viewType,
      label: body.label,
      prompt,
      model_id: model.id,
      reference_media_ids: existing.slice(0, 3),
    },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });
  audit(actorOf(req), 'generate_view', 'character', characterId, { view_type: viewType, model: model.display_name });
  ok(res, { task_id: task.id, model: model.display_name, reference_count: Math.min(existing.length, 3) });
}));

/**
 * AI 生成表情图：同一人物的脸部表情特写。
 * 参考图取角色主参考图（正面头像优先），保证人物一致性；模型走项目绑定。
 */
entityRouter.post('/characters/:id/expressions/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as { label?: string; prompt?: string; view_type?: CharacterViewType };
  const label = body.label?.trim();
  if (!label) throw new HttpError(400, '表情标签必填');
  const { routeModelForProject } = await import('../services/models/registry.js');
  const model = routeModelForProject('image_gen', character.project_id ?? null);
  if (!model) throw new HttpError(400, '没有可用的图像生成模型，请在模型管理中启用 image_gen 能力');
  const refs = referenceMediaIds(characterId);
  if (!refs.length) throw new HttpError(400, '请先上传至少一张角色参考图（正面头像最佳），AI 生成表情需要以人物为锚点');
  const prompt = body.prompt?.trim()
    || `同一人物（${identityPromptOf(character)}），面部特写表情：${label}。保持完全一致的脸型、五官、发型、服装、年龄与画风，正面视角，纯净背景，均匀柔光，高细节。`;
  const task = submitTask({
    task_type: 'character.expression.generate',
    queue: 'GPU-IMAGE',
    input: { character_id: characterId, label, prompt, model_id: model.id, reference_media_ids: refs.slice(0, 3) },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });
  audit(actorOf(req), 'generate_expression', 'character', characterId, { label, model: model.display_name });
  ok(res, { task_id: task.id, model: model.display_name, reference_count: Math.min(refs.length, 3) });
}));

/**
 * AI 生成动作视频：以角色的多视角参考图为主体，图生图产出动作姿态首帧，再以该帧生成视频。
 * 图像是输入主体，动作文本只描述运动语义（不靠纯文本生成）。
 * 模型走项目绑定，时长受模型上限约束。
 */
entityRouter.post('/characters/:id/actions/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = req.body as { label?: string; prompt?: string; duration?: number };
  const label = body.label?.trim();
  if (!label) throw new HttpError(400, '动作标签必填');
  const { resolveVideoModelForProject, alignDurationToModel } = await import('../services/models/registry.js');
  const model = resolveVideoModelForProject(character.project_id ?? null);
  // 全部就绪视角图都作为生成输入（多视角一致性），全身图优先作为首帧候选
  const ready = readyViews(characterId);
  const referenceIds = referenceMediaIds(characterId);
  const fullBody = ready.find((v) => v.view_type === 'full_body');
  const anchor = fullBody?.media_id ?? primaryView(characterId)?.media_id ?? referenceIds[0];
  if (!anchor) throw new HttpError(400, '请先上传角色参考图（正面头像 / 全身图最佳），AI 生成动作视频需要以角色视角图为输入');
  let duration = body.duration ?? 4;
  try {
    duration = alignDurationToModel(model, duration).durationSec;
  } catch {
    duration = Math.min(4, model.limits?.max_duration ?? 4);
  }
  const prompt = body.prompt?.trim()
    || `同一人物（${identityPromptOf(character)}）完成动作：${label}。严格保持各参考图中的脸型、五官、发型、服装、年龄与画风一致，固定机位，人物完整入镜。`;
  const task = submitTask({
    task_type: 'character.action.generate',
    queue: 'GPU-VIDEO',
    input: {
      character_id: characterId,
      label,
      prompt,
      duration,
      fps: 12,
      // 降级首帧（当无法生成动作姿态图时直接使用）
      base_image_media_id: anchor,
      // 多视角参考图：动作姿态首帧与视频都以此为输入主体
      reference_media_ids: referenceIds,
      identity_reference_media_ids: referenceIds,
      model_id: model.id,
    },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });
  audit(actorOf(req), 'generate_action', 'character', characterId, { label, model: model.display_name });
  ok(res, { task_id: task.id, model: model.display_name, duration });
}));

// ---- 角色导入解析（图片/视频抽取人物候选） ----
entityRouter.post('/characters/:id/ingestions', h(async (req, res) => {
  const characterId = parseId(req);
  const body = req.body as { source_media_ids: string[]; source_type?: 'image' | 'image_set' | 'video' | 'text' };
  if (!body.source_media_ids?.length) throw new HttpError(400, '请上传至少一个源素材');
  const ingestion = col<CharacterIngestion>('character_ingestions').insert({
    id: newId('ing'),
    created_at: nowIso(),
    updated_at: nowIso(),
    character_id: characterId,
    source_type: body.source_type ?? 'image',
    source_media_ids: body.source_media_ids,
    status: 'queued',
    candidates: [],
  } as CharacterIngestion);
  const task = submitTask({ task_type: 'character.ingest', input: { ingestion_id: ingestion.id } });
  audit(actorOf(req), 'create', 'character_ingestion', ingestion.id);
  ok(res, { ingestion, task_id: task.id });
}));

entityRouter.get('/ingestions/:id', h(async (req, res) => {
  const ing = col<CharacterIngestion>('character_ingestions').get(parseId(req));
  if (!ing) throw new HttpError(404, '解析任务不存在');
  ok(res, ing);
}));

/**
 * 确认候选：将轨迹合并为角色版本参考图，并把识别出的身份档案回填到角色。
 * 同时建立正面头像（多视角参考图的第一块基石），并连带触发其余视角的 AI 生图。
 */
entityRouter.post('/ingestions/:id/confirm', h(async (req, res) => {
  const ing = col<CharacterIngestion>('character_ingestions').get(parseId(req));
  if (!ing) throw new HttpError(404, '解析任务不存在');
  const body = req.body as { confirmed_tracks: string[]; set_as_identity?: boolean; apply_profile?: boolean; auto_views?: boolean };
  const confirmed = ing.candidates.filter((c) => body.confirmed_tracks.includes(c.track_id));
  if (!confirmed.length) throw new HttpError(400, '请至少确认一个候选');
  col<CharacterIngestion>('character_ingestions').update(ing.id, {
    status: 'done',
    candidates: ing.candidates.map((c) => ({ ...c, confirmed: body.confirmed_tracks.includes(c.track_id) })),
  });
  let anchoredMediaId: string | undefined;
  if (body.set_as_identity !== false) {
    const mediaIds = confirmed.flatMap((c) => c.ref_media_ids);
    const character = col<Character>('characters').get(ing.character_id);
    const activeVersion = character?.active_version_id
      ? col<CharacterVersion>('character_versions').get(character.active_version_id)
      : undefined;
    if (activeVersion) {
      col<CharacterVersion>('character_versions').update(activeVersion.id, {
        identity_refs: [...new Set([...activeVersion.identity_refs, ...mediaIds])],
        description: `${activeVersion.description}；导入确认（${confirmed.length} 条轨迹）`,
      });
    }
    // 回填 LLM 识别出的结构化身份档案（仅填充空字段，不覆盖人工已填内容）
    if (character && body.apply_profile !== false && ing.identity_profile) {
      const cur = character.identity_profile ?? {};
      const merged = { ...ing.identity_profile, ...cur };
      col<Character>('characters').update(character.id, {
        identity_profile: merged,
        status: character.status === 'draft' ? 'ready' : character.status,
      });
    } else if (character && character.status === 'draft') {
      col<Character>('characters').update(character.id, { status: 'ready' });
    }
    // 第一张确认的参考图作为正面头像（多视角的锚点）；已存在正面头像则不覆盖
    if (character && mediaIds.length && !readyViews(character.id).some((v) => v.view_type === 'front_portrait')) {
      const anchorMedia = getMedia(mediaIds[0]);
      if (anchorMedia?.media_type === 'image') {
        col<CharacterView>('character_views').insert({
          id: newId('cview'),
          created_at: nowIso(),
          updated_at: nowIso(),
          character_id: character.id,
          view_type: 'front_portrait',
          media_id: mediaIds[0],
          label: '正面头像',
          is_primary: true,
          source: 'upload',
          status: 'ready',
        } as CharacterView);
        anchoredMediaId = mediaIds[0];
      }
    }
  }
  // 连带 AI 生图：补齐其余缺失视角（以正面头像为锚点，保证人物/服装/画风一致）
  let autoSubmitted: Array<{ task_id: string; view_id: string; view_type: string }> = [];
  if (body.auto_views !== false && anchoredMediaId) {
    autoSubmitted = scheduleViewCompletion(ing.character_id, { anchorMediaId: anchoredMediaId });
  }
  audit(actorOf(req), 'confirm', 'character_ingestion', ing.id, {
    tracks: body.confirmed_tracks,
    auto_views: autoSubmitted.length,
  });
  ok(res, {
    confirmed: body.confirmed_tracks.length,
    identity_profile: ing.identity_profile,
    anchor_media_id: anchoredMediaId ?? null,
    auto_views: autoSubmitted,
  });
}));

// ==================== 场景 ====================

entityRouter.get('/scenes', h(async (req, res) => {
  const { items, total } = listQuery(col<Scene>('scenes').all(), req, [{ key: 'project_id' }, { key: 'workspace_id' }, { key: 'scene_mode' }]);
  ok(res, { items, total });
}));

entityRouter.post('/scenes', h(async (req, res) => {
  const body = req.body as Partial<Scene> & { template?: 'room' | 'office' | 'street' };
  if (!body.name) throw new HttpError(400, '场景名称必填');
  const ws = col<Workspace>('workspaces').all()[0];
  const scene = col<Scene>('scenes').insert({
    id: newId('scene'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: ws.id,
    project_id: body.project_id ?? null,
    name: body.name,
    scene_mode: body.scene_mode ?? 'whitebox',
    description: body.description,
  } as unknown as Scene);
  let graph: SceneGraph;
  switch (body.template) {
    case 'street': graph = streetTemplate(); break;
    case 'room': graph = roomTemplate(); break;
    default: graph = officeTemplate();
  }
  const version = createSceneVersion(scene.id, graph, '初始模板');
  col<Scene>('scenes').update(scene.id, { active_version_id: version.id });
  audit(actorOf(req), 'create', 'scene', scene.id);
  ok(res, scene);
}));

entityRouter.get('/scenes/:id', h(async (req, res) => {
  const id = parseId(req);
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const versions = col<SceneVersion>('scene_versions').find((v) => v.scene_id === id).sort((a, b) => a.version - b.version);
  ok(res, { scene, versions, active_version: versions.find((v) => v.id === scene.active_version_id) ?? versions.at(-1) });
}));

entityRouter.patch('/scenes/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<Scene>) };
  delete patch.id;
  const updated = col<Scene>('scenes').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '场景不存在');
  ok(res, updated);
}));

entityRouter.delete('/scenes/:id', h(async (req, res) => {
  const id = parseId(req);
  const used = col('story_scenes').all().filter((s: { scene_id?: string }) => s.scene_id === id);
  const usedCanvas = col('workflow_graphs').all().filter((g: { graph_json: { nodes: Array<{ config: Record<string, unknown> }> } }) =>
    g.graph_json?.nodes?.some((n) => n.config?.['scene_id'] === id));
  if (used.length || usedCanvas.length) throw new HttpError(409, `场景被 ${used.length} 个场次和 ${usedCanvas.length} 个画布节点引用`);
  for (const v of col('scene_versions').find((v) => v.scene_id === id)) col('scene_versions').delete(v.id);
  col<Scene>('scenes').delete(id);
  audit(actorOf(req), 'delete', 'scene', id);
  ok(res, { deleted: true });
}));

entityRouter.get('/scenes/:id/versions', h(async (req, res) => {
  const id = parseId(req);
  ok(res, col<SceneVersion>('scene_versions').find((v) => v.scene_id === id).sort((a, b) => a.version - b.version));
}));

entityRouter.post('/scenes/:id/versions', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as { scene_graph_json: SceneGraph; change_note?: string };
  if (!body.scene_graph_json?.objects) throw new HttpError(400, '缺少 scene_graph_json');
  const version = createSceneVersion(id, body.scene_graph_json, body.change_note ?? '编辑器保存');
  col<Scene>('scenes').update(id, { active_version_id: version.id });
  audit(actorOf(req), 'save_version', 'scene', id, { version: version.version });
  ok(res, version);
}));

// ---- 白模视图渲染（Clay 结构图 + AI 风格化，回链 SceneVersion + Camera） ----
entityRouter.post('/scenes/:id/render_view', h(async (req, res) => {
  const id = parseId(req);
  const body = (req.body ?? {}) as { camera_id?: string; version_id?: string; stylize?: boolean; width?: number; height?: number };
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const task = submitTask({
    task_type: 'scene.render_view',
    queue: 'GPU-IMAGE',
    input: { scene_id: id, camera_id: body.camera_id, version_id: body.version_id, stylize: body.stylize ?? true, width: body.width, height: body.height },
    project_id: scene.project_id,
    idempotency_key: `sceneview:${id}:${body.camera_id ?? ''}:${body.version_id ?? ''}`,
  });
  audit(actorOf(req), 'render_view', 'scene', id, { camera_id: body.camera_id });
  ok(res, { task_id: task.id });
}));

// ---- 自然语言操作：先预览后应用（PRD 4.3 / 5.2） ----
entityRouter.post('/scenes/:id/operations/preview', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as { instruction?: string; operations?: SceneOperation[]; version_id?: string };
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const version = body.version_id
    ? col<SceneVersion>('scene_versions').get(body.version_id)!
    : col<SceneVersion>('scene_versions').get(scene.active_version_id!);
  if (!version) throw new HttpError(400, '场景没有可编辑版本');

  let ops = body.operations;
  let llmNote: string | undefined;
  if (!ops && body.instruction) {
    const task = submitTask({
      task_type: 'scene.nl_operations',
      queue: 'GPU-VISION',
      input: { scene_id: id, instruction: body.instruction, version_id: version.id },
    });
    ok(res, { async: true, task_id: task.id });
    return;
  }
  if (!ops) throw new HttpError(400, '需要 instruction 或 operations');
  const preview = previewOperations(version.scene_graph_json, ops ?? []);
  ok(res, { preview, llmNote, operations: ops });
}));

entityRouter.post('/scenes/:id/operations/apply', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as { operations: SceneOperation[]; change_note?: string; base_version_id?: string };
  if (!body.operations?.length) throw new HttpError(400, '操作列表为空');
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const baseVersion = body.base_version_id
    ? col<SceneVersion>('scene_versions').get(body.base_version_id)!
    : col<SceneVersion>('scene_versions').get(scene.active_version_id!);
  if (!baseVersion) throw new HttpError(400, '缺少基础版本');
  const preview = previewOperations(baseVersion.scene_graph_json, body.operations);
  if (!preview.valid) throw new HttpError(422, `操作校验失败：${preview.errors.join('；')}`);
  const newVersion = applyOperations(id, baseVersion, body.operations, body.change_note ?? '应用场景操作');
  emit('scene:applied', { scene_id: id, version: newVersion.version }, `project:${scene.project_id}`);
  audit(actorOf(req), 'apply_operations', 'scene', id, { ops: body.operations.length, new_version: newVersion.version });
  ok(res, { version: newVersion, applied: body.operations.length });
}));

// ==================== 资产 ====================

entityRouter.get('/assets', h(async (req, res) => {
  const { items, total } = listQuery(col<Asset>('assets').all(), req, [
    { key: 'project_id' }, { key: 'workspace_id' }, { key: 'asset_type' },
  ]);
  ok(res, { items, total });
}));

entityRouter.post('/assets', h(async (req, res) => {
  const body = req.body as Partial<Asset> & { media_ids?: string[]; model_uri?: string };
  if (!body.name) throw new HttpError(400, '资产名称必填');
  const ws = col<Workspace>('workspaces').all()[0];
  const asset = col<Asset>('assets').insert({
    id: newId('asset'),
    created_at: nowIso(),
    updated_at: nowIso(),
    workspace_id: ws.id,
    project_id: body.project_id ?? null,
    asset_type: body.asset_type ?? 'prop',
    name: body.name,
    category: body.category,
    brand: body.brand,
    description: body.description,
    tags: body.tags ?? [],
    rights_json: body.rights_json ?? {},
    meta_json: body.meta_json ?? {},
  } as Asset);
  const ver = col<AssetVersion>('asset_versions').insert({
    id: newId('aver'),
    created_at: nowIso(),
    updated_at: nowIso(),
    asset_id: asset.id,
    version: 1,
    media_ids: body.media_ids ?? [],
    model_uri: body.model_uri,
    note: '初始版本',
  } as AssetVersion);
  col<Asset>('assets').update(asset.id, { active_version_id: ver.id });
  audit(actorOf(req), 'create', 'asset', asset.id);
  ok(res, asset);
}));

entityRouter.get('/assets/:id', h(async (req, res) => {
  const id = parseId(req);
  const asset = col<Asset>('assets').get(id);
  if (!asset) throw new HttpError(404, '资产不存在');
  ok(res, {
    asset,
    versions: col<AssetVersion>('asset_versions').find((v) => v.asset_id === id).sort((a, b) => a.version - b.version),
    shot_refs: col('shots').all().filter((s: { asset_refs: Array<{ asset_id: string }> }) => s.asset_refs?.some((r) => r.asset_id === id)).length,
    canvas_refs: col('workflow_graphs').all().filter((g: { graph_json: { nodes: Array<{ config: Record<string, unknown> }> } }) => g.graph_json?.nodes?.some((n) => n.config?.['asset_id'] === id)).length,
  });
}));

entityRouter.patch('/assets/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<Asset>) };
  delete patch.id;
  const updated = col<Asset>('assets').update(parseId(req), patch);
  if (!updated) throw new HttpError(404, '资产不存在');
  ok(res, updated);
}));

entityRouter.delete('/assets/:id', h(async (req, res) => {
  const id = parseId(req);
  const shotRefs = col('shots').all().filter((s: { asset_refs: Array<{ asset_id: string }> }) => s.asset_refs?.some((r) => r.asset_id === id));
  const canvasRefs = col('workflow_graphs').all().filter((g: { graph_json: { nodes: Array<{ config: Record<string, unknown> }> } }) => g.graph_json?.nodes?.some((n) => n.config?.['asset_id'] === id));
  if (shotRefs.length || canvasRefs.length) {
    throw new HttpError(409, `资产被 ${shotRefs.length} 个镜头与 ${canvasRefs.length} 个画布节点引用；删除前请先移除引用`);
  }
  for (const v of col('asset_versions').find((v) => v.asset_id === id)) col('asset_versions').delete(v.id);
  col<Asset>('assets').delete(id);
  audit(actorOf(req), 'delete', 'asset', id);
  ok(res, { deleted: true });
}));

entityRouter.post('/assets/:id/versions', h(async (req, res) => {
  const assetId = parseId(req);
  const body = req.body as { media_ids?: string[]; model_uri?: string; note?: string };
  const prev = col<AssetVersion>('asset_versions').find((v) => v.asset_id === assetId);
  const ver = col<AssetVersion>('asset_versions').insert({
    id: newId('aver'),
    created_at: nowIso(),
    updated_at: nowIso(),
    asset_id: assetId,
    version: prev.reduce((m, v) => Math.max(m, v.version), 0) + 1,
    media_ids: body.media_ids ?? [],
    model_uri: body.model_uri,
    note: body.note ?? '',
  } as AssetVersion);
  col<Asset>('assets').update(assetId, { active_version_id: ver.id });
  ok(res, ver);
}));

// ==================== 媒体 ====================

entityRouter.get('/media', h(async (req, res) => {
  const { items, total } = listQuery(col('media_assets').all(), req, [
    { key: 'media_type' }, { key: 'workspace_id' },
  ]);
  ok(res, { items, total });
}));

entityRouter.get('/media/:id', h(async (req, res) => {
  const m = col('media_assets').get(parseId(req));
  if (!m) throw new HttpError(404, '媒体不存在');
  ok(res, m);
}));

/** 测试端点：保存 base64 小媒体（演示用；正式上传走 /upload） */
entityRouter.post('/media/base64', h(async (req, res) => {
  const { filename, content_base64 } = req.body as { filename: string; content_base64: string };
  if (!filename || !content_base64) throw new HttpError(400, '缺少 filename / content_base64');
  const buf = Buffer.from(content_base64, 'base64');
  const media = await saveMediaBuffer(defaultWorkspaceId(), filename, buf);
  ok(res, media);
}));

entityRouter.delete('/media/:id', h(async (req, res) => {
  const id = parseId(req);
  const usedInTakes = col('storyboard_takes').all().filter((t: { image_media_id?: string }) => t.image_media_id === id).length;
  const usedInClips = col('timelines').all().filter((t: { tracks: Array<{ clips: Array<{ source_media_id: string }> }> }) =>
    t.tracks?.some((tr) => tr.clips?.some((c) => c.source_media_id === id))).length;
  if (usedInTakes || usedInClips) throw new HttpError(409, `媒体被 ${usedInTakes} 个分镜 take 和 ${usedInClips} 条时间线片段引用`);
  const media = getMedia(id);
  if (!media) {
    ok(res, { deleted: false });
    return;
  }
  await mediaStorage.delete(media.storage_uri);
  col('media_assets').delete(id);
  ok(res, { deleted: true });
}));
