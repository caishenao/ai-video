/** 实体路由：项目 / 角色（含 Look/Voice/版本/导入解析）/ 场景（白模）/ 资产 */
import { Router } from 'express';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { emit } from '../core/events.js';
import { submitTask } from '../services/tasks/taskEngine.js';
import { previewOperations, applyOperations, createSceneVersion, emptyScene, isSceneGraph, roomTemplate, streetTemplate, officeTemplate } from '../services/scene/sceneOps.js';
import { getSceneTextModel } from '../services/scene/sceneDraft.js';
import { saveMediaBuffer, defaultWorkspaceId, getMedia, mediaStorage } from '../services/media/mediaService.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type {
  Asset, AssetVersion, CameraPreset, Character, CharacterAction, CharacterExpression, CharacterIngestion, CharacterLook,
  CharacterVersion, CharacterView, CharacterViewType, Project, ProjectType, Scene, SceneGraph, SceneOperation,
  SceneVersion, VoiceProfile, Workspace,
} from '../domain/types.js';
import { getModel, getProvider, routeModelForProject, validateModelBindings } from '../services/models/registry.js';
import { sceneEffectReferenceIds } from '../services/scene/sceneReferences.js';
import { characterKit, identityReferenceHint, kitReadiness, listActions, listExpressions, listViews, primaryView, readyViews, referenceMediaIds, scheduleViewCompletion, VIEW_TYPES, viewPromptOf } from '../services/character/characterKit.js';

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
  const enriched = items.map((c) => {
    const primary = primaryView(c.id);
    const primaryMedia = primary?.media_id ? getMedia(primary.media_id) : undefined;
    const readiness = kitReadiness(c.id);
    const expressions = listExpressions(c.id);
    const actions = listActions(c.id);
    return {
      ...c,
      kit_summary: {
        primary_media_id: primary?.media_id ?? null,
        primary_storage_uri: primaryMedia?.storage_uri ?? null,
        view_count: readiness.view_count,
        expression_count: readiness.expression_count,
        action_count: readiness.action_count,
        readiness_level: readiness.level,
        expression_labels: expressions.map((e) => e.label),
        action_labels: actions.map((a) => a.label),
      },
    };
  });
  ok(res, { items: enriched, total });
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
    status: body.status ?? 'draft',
  } as Character);
  audit(actorOf(req), 'create', 'character', character.id);
  ok(res, character);
}));

/**
 * 新建角色前的「候选主图」生成：
 * 支持纯大段文字描述文生图，或上传多张参考图结合文字描述图生图；
 * 支持选择生图模型、单次生成 1~4 张，并允许连续多次点击叠加对比后挑选角色主图。
 */
entityRouter.post('/characters/preview-image', h(async (req, res) => {
  const body = (req.body ?? {}) as {
    project_id?: string;
    name?: string;
    prompt?: string;
    negative_prompt?: string;
    model_id?: string;
    reference_media_ids?: string[];
    width?: number;
    height?: number;
    seed?: number;
    count?: number;
  };
  const promptText = (body.prompt ?? '').trim();
  const refIds = (body.reference_media_ids ?? []).filter((id) => {
    const m = getMedia(id);
    return Boolean(m && m.media_type === 'image');
  });
  if (!promptText && !refIds.length) {
    throw new HttpError(400, '请输入角色文字描述，或上传至少一张参考图');
  }
  const { getModel, routeModelForProject } = await import('../services/models/registry.js');
  const explicit = body.model_id ? getModel(body.model_id) : undefined;
  const model = (explicit && explicit.enabled && (explicit.capability === 'image_gen' || explicit.capability === 'image_edit'))
    ? explicit
    : routeModelForProject('image_gen', body.project_id ?? null);
  if (!model) {
    throw new HttpError(400, '没有可用的图像生成模型，请在「模型管理」中启用至少一个图片生成模型');
  }
  const count = Math.min(4, Math.max(1, Number(body.count ?? 1)));
  const finalPrompt = promptText
    || `角色「${body.name?.trim() || '新角色'}」标准正面人物形象图，参考所给图片的人物特征与画风，五官清晰，正面构图，纯净背景，高细节。`;
  const taskIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const seed = body.seed != null ? body.seed + i : undefined;
    const task = submitTask({
      task_type: 'character.preview.generate',
      queue: 'GPU-IMAGE',
      input: {
        name: body.name?.trim() || '新角色',
        prompt: finalPrompt,
        negative_prompt: body.negative_prompt?.trim() || undefined,
        model_id: model.id,
        reference_media_ids: refIds,
        width: body.width ?? 1024,
        height: body.height ?? 1024,
        seed,
      },
      project_id: body.project_id ?? null,
      model_id: model.id,
    });
    taskIds.push(task.id);
  }
  audit(actorOf(req), 'generate_preview', 'character', body.name || 'draft', {
    model: model.display_name,
    count,
    reference_count: refIds.length,
  });
  ok(res, {
    task_id: taskIds[0],
    task_ids: taskIds,
    model: { id: model.id, display_name: model.display_name },
    reference_count: refIds.length,
  });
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
  // 上传参考图后自动将草稿角色标记为可用
  if (character.status === 'draft') {
    col<Character>('characters').update(characterId, { status: 'ready' });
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
  const body = req.body as {
    view_types?: CharacterViewType[];
    prompt_suffix?: string;
    model_id?: string;
    anchor_media_id?: string;
  };
  const types = body.view_types?.length ? body.view_types : undefined;
  for (const t of types ?? []) {
    if (!VIEW_TYPES.some((v) => v.key === t)) throw new HttpError(400, `视角类型不合法：${t}`);
  }
  // 锚点：显式指定 > 主参考图 > 正面头像 > 任意已就绪视角
  const ready = readyViews(characterId);
  const anchor = body.anchor_media_id
    ?? primaryView(characterId)?.media_id
    ?? ready.find((v) => v.view_type === 'front_portrait')?.media_id
    ?? ready[0]?.media_id;
  if (!anchor) throw new HttpError(400, '请先选定或上传一张角色主图（正面头像最佳），AI 生图需要以人物主图为基准');
  const submitted = scheduleViewCompletion(characterId, {
    viewTypes: types,
    promptSuffix: body.prompt_suffix,
    anchorMediaId: anchor,
    modelId: body.model_id,
  });
  if (!submitted.length) {
    const pending = listViews(characterId).filter((v) => v.status === 'generating').length;
    throw new HttpError(409, pending ? `已有 ${pending} 个视角正在生成中，请稍候` : '所选视角均已存在，如需修改请点击对应视角的「调整重生成」');
  }
  audit(actorOf(req), 'auto_complete_views', 'character', characterId, { count: submitted.length, model_id: body.model_id ?? null });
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
    face_anchor_media_id: body.face_anchor_media_id ?? null,
    reference_media_ids: body.reference_media_ids ?? [],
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
    view_ids: body.view_ids ?? [],
    expression_ids: body.expression_ids ?? [],
    expression_labels: body.expression_labels ?? [],
    reference_media_ids: body.reference_media_ids ?? [],
    duration: body.duration ?? media.duration,
    aspect_ratio: body.aspect_ratio,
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
 * AI 生成 / 调整重新生成单个视角图：
 * 支持自定义生图模型、自定义提示词/负面提示词、画幅尺寸、Seed、以及额外参考图；
 * 若该视角位已有记录，原地置为 generating（保留旧图直到新图成功覆盖），不产生重复记录。
 */
entityRouter.post('/characters/:id/views/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = (req.body ?? {}) as {
    view_type?: CharacterViewType;
    label?: string;
    prompt?: string;
    negative_prompt?: string;
    model_id?: string;
    anchor_media_id?: string;
    use_primary_anchor?: boolean;
    include_current_view?: boolean;
    extra_reference_media_ids?: string[];
    width?: number;
    height?: number;
    seed?: number;
  };
  const viewType = body.view_type ?? 'custom';
  if (!VIEW_TYPES.some((v) => v.key === viewType)) throw new HttpError(400, '视角类型不合法');

  const { getModel, routeModelForProject } = await import('../services/models/registry.js');
  const explicit = body.model_id ? getModel(body.model_id) : undefined;
  const model = (explicit && explicit.enabled && (explicit.capability === 'image_gen' || explicit.capability === 'image_edit'))
    ? explicit
    : routeModelForProject('image_gen', character.project_id ?? null);
  if (!model) throw new HttpError(400, '没有可用的图像生成模型，请在模型管理中启用 image_gen 能力');

  const existingViews = listViews(characterId);
  const currentView = existingViews.find((v) => v.view_type === viewType);
  const primary = primaryView(characterId);

  // 组装参考图：主锚点优先 + 额外上传参考图 +（可选）当前视角旧图
  const refs: string[] = [];
  if (body.anchor_media_id && getMedia(body.anchor_media_id)) {
    refs.push(body.anchor_media_id);
  } else if (body.use_primary_anchor !== false) {
    if (primary?.media_id && (primary.view_type !== viewType || body.include_current_view !== false)) {
      refs.push(primary.media_id);
    } else {
      const other = existingViews.find((v) => v.media_id && v.view_type !== viewType);
      if (other?.media_id) refs.push(other.media_id);
      else if (primary?.media_id) refs.push(primary.media_id);
    }
  }
  if (body.include_current_view && currentView?.media_id && !refs.includes(currentView.media_id)) {
    refs.push(currentView.media_id);
  }
  for (const id of body.extra_reference_media_ids ?? []) {
    const m = getMedia(id);
    if (m && m.media_type === 'image' && !refs.includes(id)) refs.push(id);
  }
  const uniqueRefs = [...new Set(refs)];
  if (!uniqueRefs.length && !body.prompt?.trim()) {
    throw new HttpError(400, '请提供提示词或至少一张角色参考图');
  }

  const slotLabel = body.label || VIEW_TYPES.find((v) => v.key === viewType)?.label || viewType;
  const prompt = body.prompt?.trim() || viewPromptOf(viewType, identityPromptOf(character));

  // 原地复用或新建视角记录，避免同视角重复多条
  let viewRecord: CharacterView;
  if (currentView) {
    viewRecord = col<CharacterView>('character_views').update(currentView.id, {
      label: slotLabel,
      note: prompt,
      model_id: model.id,
      status: 'generating',
      error: undefined,
    })!;
  } else {
    viewRecord = col<CharacterView>('character_views').insert({
      id: newId('cview'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: characterId,
      view_type: viewType,
      media_id: null,
      label: slotLabel,
      note: prompt,
      is_primary: existingViews.length === 0 && viewType === 'front_portrait',
      source: 'ai_generated',
      model_id: model.id,
      status: 'generating',
    } as CharacterView);
  }

  const task = submitTask({
    task_type: 'character.view.generate',
    queue: 'GPU-IMAGE',
    input: {
      character_id: characterId,
      view_id: viewRecord.id,
      view_type: viewType,
      label: slotLabel,
      prompt,
      negative_prompt: body.negative_prompt?.trim() || undefined,
      model_id: model.id,
      reference_media_ids: uniqueRefs,
      width: body.width ?? 1024,
      height: body.height ?? (viewType === 'full_body' ? 1536 : 1024),
      seed: body.seed,
    },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });
  col<CharacterView>('character_views').update(viewRecord.id, { task_id: task.id });
  audit(actorOf(req), 'generate_view', 'character', characterId, {
    view_type: viewType,
    model: model.display_name,
    regenerate: Boolean(currentView?.media_id),
  });
  ok(res, {
    task_id: task.id,
    view_id: viewRecord.id,
    model: model.display_name,
    reference_count: uniqueRefs.length,
  });
}));

/**
 * 组装「纯脸部特写」表情生成提示词：
 * 严格约束仅输出脸部/头部近景特写（禁止全身/半身/多余肢体），
 * 并清晰区分「图1=角色脸部基准主图（锁定身份画风）」与「后续参考图=目标表情神态参考」。
 */
export function buildFaceExpressionPrompt(opts: {
  characterName: string;
  label: string;
  detailPrompt?: string;
  hasExpressionRefs: boolean;
}): { prompt: string; defaultNegative: string } {
  const parts: string[] = [
    `仅生成角色「${opts.characterName}」的纯脸部特写镜头（extreme close-up headshot, face only, filling 80% of the frame, head and face only）。`,
    `第一张参考图是角色脸部基准主图：必须严格锁定图1角色的脸型、五官结构、皮肤/材质质感、配色与画风，只改变面部表情。`,
  ];
  if (opts.hasExpressionRefs) {
    parts.push(
      `其余参考图仅作为「表情与神态参考」：请借鉴其眉眼角度、眼神、嘴型张合与情绪张力，将其精准迁移到图1角色的脸上，绝不要改变图1角色的外貌特征与画风。`,
    );
  }
  parts.push(`目标表情：${opts.label}。`);
  if (opts.detailPrompt?.trim()) {
    parts.push(`表情详细设计要求：${opts.detailPrompt.trim()}。`);
  }
  parts.push(
    `构图硬要求：正面或微侧脸部近景特写，画面只包含头部与脸部，禁止出现全身、上半身、躯干、手臂、腿部或多余人物，纯净简洁背景，均匀柔光，高细节。`,
  );
  return {
    prompt: parts.join('\n'),
    defaultNegative: 'full body, half body, torso, arms, hands, legs, feet, wide shot, distant view, multiple characters, deformed face, text, watermark',
  };
}

/**
 * AI 生成脸部表情图：
 * - 角色本体仅锚定单张「脸部基准主图」（优先 character.face_anchor_media_id，其次角色主图 front_portrait/primaryView），绝不混入全身图。
 * - 可选结合 1~4 张「表情参考图」与详细表情设计提示词，支持选择生图模型与原地调整重生成。
 */
entityRouter.post('/characters/:id/expressions/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = (req.body ?? {}) as {
    label?: string;
    prompt?: string;
    negative_prompt?: string;
    model_id?: string;
    face_anchor_media_id?: string;
    expression_reference_media_ids?: string[];
    expression_id?: string;
    width?: number;
    height?: number;
    seed?: number;
  };
  const label = body.label?.trim();
  if (!label) throw new HttpError(400, '表情标签必填');

  const { getModel, routeModelForProject } = await import('../services/models/registry.js');
  const explicit = body.model_id ? getModel(body.model_id) : undefined;
  const model = (explicit && explicit.enabled && (explicit.capability === 'image_gen' || explicit.capability === 'image_edit'))
    ? explicit
    : routeModelForProject('image_gen', character.project_id ?? null);
  if (!model) throw new HttpError(400, '没有可用的图像生成模型，请在模型管理中启用 image_gen 能力');

  // 严格只取单张「脸部基准主图」作为角色锚点（优先手动截取的脸部主图 > 主参考图 > 正面头像 > 首个可用视角）
  const candidateAnchor = body.face_anchor_media_id
    || character.face_anchor_media_id
    || primaryView(characterId)?.media_id
    || readyViews(characterId).find((v) => v.view_type === 'front_portrait')?.media_id
    || readyViews(characterId)[0]?.media_id;
  if (!candidateAnchor || !getMedia(candidateAnchor)) {
    throw new HttpError(400, '请先上传角色主图或从多视角图截取脸部基准主图，AI 生成脸部表情需要以主图脸部为锚点');
  }

  // 用户的表情参考图（去重且不与脸部锚点重复）
  const exprRefs = [...new Set((body.expression_reference_media_ids ?? []).filter((id) => {
    if (!id || id === candidateAnchor) return false;
    const m = getMedia(id);
    return Boolean(m && m.media_type === 'image');
  }))];

  const allRefs = [candidateAnchor, ...exprRefs];
  const built = buildFaceExpressionPrompt({
    characterName: character.name,
    label,
    detailPrompt: body.prompt,
    hasExpressionRefs: exprRefs.length > 0,
  });
  const negativePrompt = [built.defaultNegative, body.negative_prompt?.trim()].filter(Boolean).join(', ');

  const task = submitTask({
    task_type: 'character.expression.generate',
    queue: 'GPU-IMAGE',
    input: {
      character_id: characterId,
      expression_id: body.expression_id || undefined,
      label,
      prompt: built.prompt,
      user_prompt: body.prompt?.trim() || undefined,
      negative_prompt: negativePrompt,
      model_id: model.id,
      face_anchor_media_id: candidateAnchor,
      expression_reference_media_ids: exprRefs,
      reference_media_ids: allRefs,
      width: body.width ?? 1024,
      height: body.height ?? 1024,
      seed: body.seed,
    },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });
  audit(actorOf(req), 'generate_expression', 'character', characterId, {
    label,
    model: model.display_name,
    face_anchor: candidateAnchor,
    expression_refs: exprRefs.length,
    regenerate: Boolean(body.expression_id),
  });
  ok(res, {
    task_id: task.id,
    model: model.display_name,
    face_anchor_media_id: candidateAnchor,
    reference_count: allRefs.length,
  });
}));

/**
 * 组装结合「多视角照片 + 表情图片」的角色动作视频提示词。
 * 明确区分视角图（锁定角色全身结构、服装与多角度一致性）与表情图（锁定动作过程中的脸部神态与表情）。
 */
export function buildCharacterActionPrompt(opts: {
  characterName: string;
  label: string;
  detailPrompt?: string;
  viewLabels: string[];
  expressionLabels: string[];
}): { videoPrompt: string; poseFramePrompt: string } {
  const viewDesc = opts.viewLabels.length ? `已提供角色视角参考图（${opts.viewLabels.join('、')}）` : '已提供角色参考图';
  const exprDesc = opts.expressionLabels.length
    ? `并融合角色表情参考图（${opts.expressionLabels.join('、')}），动作过程中人物面部必须准确呈现这些表情神态`
    : '';
  const detail = opts.detailPrompt?.trim() ? `动作编排与细节：${opts.detailPrompt.trim()}。` : '';

  const videoPrompt = [
    `同一角色「${opts.characterName}」表演动作：${opts.label}。`,
    `${viewDesc}${exprDesc ? `，${exprDesc}` : ''}。`,
    detail,
    `严格保持各参考图中的角色脸型、五官、发型、体型、服装配色与画风前后一致，动作连贯自然，肢体协调，固定或平稳机位，人物主体完整入镜。`,
  ].filter(Boolean).join('\n');

  const poseFramePrompt = [
    `同一角色「${opts.characterName}」的动作起势姿态首帧图，动作：${opts.label}。`,
    `${viewDesc}用于严格锁定全身结构、服装与画风；${opts.expressionLabels.length ? `表情参考图（${opts.expressionLabels.join('、')}）用于精准呈现角色脸部表情与五官神态。` : ''}`,
    detail,
    `人物完整入镜，姿态动感自然，构图清晰，纯净简洁背景，均匀柔光，高细节。`,
  ].filter(Boolean).join('\n');

  return { videoPrompt, poseFramePrompt };
}

/**
 * AI 生成动作视频（重构版）：
 * 支持自由勾选角色的「多个视图照片」+「多个表情图片」，选择视频模型（及姿态首帧生图模型）、时长、画幅与首帧策略；
 * 支持传入 action_id 原地调整重生成，不产生重复记录。
 */
entityRouter.post('/characters/:id/actions/generate', h(async (req, res) => {
  const characterId = parseId(req);
  const character = col<Character>('characters').get(characterId);
  if (!character) throw new HttpError(404, '角色不存在');
  const body = (req.body ?? {}) as {
    label?: string;
    prompt?: string;
    negative_prompt?: string;
    duration?: number;
    aspect_ratio?: string;
    model_id?: string;
    image_model_id?: string;
    view_ids?: string[];
    expression_ids?: string[];
    first_frame_mode?: 'auto_pose' | 'direct_view' | 'custom_image';
    first_frame_media_id?: string;
    last_frame_media_id?: string;
    extra_reference_media_ids?: string[];
    action_id?: string;
  };
  const label = body.label?.trim();
  if (!label) throw new HttpError(400, '动作标签必填');

  const { resolveVideoModelForProject, alignDurationToModel } = await import('../services/models/registry.js');
  const model = resolveVideoModelForProject(character.project_id ?? null, body.model_id || undefined);

  // 1) 解析选中的角色视角照片（未显式传 view_ids 时默认使用该角色全部就绪视角）
  const allReadyViews = readyViews(characterId);
  const selectedViews = body.view_ids !== undefined
    ? allReadyViews.filter((v) => body.view_ids!.includes(v.id))
    : allReadyViews;
  const viewMediaIds = selectedViews.map((v) => v.media_id).filter((id): id is string => Boolean(id));
  const viewLabels = selectedViews.map((v) => v.label || VIEW_TYPES.find((t) => t.key === v.view_type)?.label || v.view_type);

  // 2) 解析选中的角色表情图片
  const allExprs = listExpressions(characterId);
  const selectedExprs = (body.expression_ids ?? []).length
    ? allExprs.filter((e) => body.expression_ids!.includes(e.id) && e.media_id && getMedia(e.media_id))
    : [];
  const exprMediaIds = selectedExprs.map((e) => e.media_id);
  const exprLabels = selectedExprs.map((e) => e.label);

  // 3) 额外参考图
  const extraRefs = (body.extra_reference_media_ids ?? []).filter((id) => {
    const m = getMedia(id);
    return Boolean(m && m.media_type === 'image');
  });

  // 合并视觉参考图：视角图在前（锁定体型/多角度/服装），表情图在后（锁定脸部神态）
  const allReferenceMediaIds = [...new Set([...viewMediaIds, ...exprMediaIds, ...extraRefs])];
  if (!allReferenceMediaIds.length) {
    throw new HttpError(400, '请至少选择一张角色视角照片或表情图片作为动作视频的视觉输入');
  }

  // 4) 首帧锚点：优先用户显式指定 > 选中视角中的全身图 > 选中视角中的主图 > 首个选中视角 > 首个表情图
  const fullBodyView = selectedViews.find((v) => v.view_type === 'full_body');
  const primarySelected = selectedViews.find((v) => v.is_primary) ?? selectedViews.find((v) => v.view_type === 'front_portrait');
  const explicitFirst = body.first_frame_media_id && getMedia(body.first_frame_media_id) ? body.first_frame_media_id : undefined;
  const fallbackAnchor = explicitFirst ?? fullBodyView?.media_id ?? primarySelected?.media_id ?? allReferenceMediaIds[0];

  const firstFrameMode = body.first_frame_mode ?? 'auto_pose';
  const lastFrameId = body.last_frame_media_id && getMedia(body.last_frame_media_id) ? body.last_frame_media_id : undefined;

  let duration = body.duration ?? 4;
  try {
    duration = alignDurationToModel(model, duration).durationSec;
  } catch {
    duration = Math.min(duration, model.limits?.max_duration ?? 4);
  }

  const aspectRatio = body.aspect_ratio || '9:16';
  const built = buildCharacterActionPrompt({
    characterName: character.name,
    label,
    detailPrompt: body.prompt,
    viewLabels,
    expressionLabels: exprLabels,
  });

  const task = submitTask({
    task_type: 'character.action.generate',
    queue: 'GPU-VIDEO',
    input: {
      character_id: characterId,
      action_id: body.action_id || undefined,
      label,
      prompt: built.videoPrompt,
      pose_frame_prompt: built.poseFramePrompt,
      user_prompt: body.prompt?.trim() || undefined,
      negative_prompt: body.negative_prompt?.trim() || undefined,
      duration,
      fps: model.limits?.fps ? Math.min(24, model.limits.fps) : 12,
      aspect_ratio: aspectRatio,
      first_frame_mode: firstFrameMode,
      base_image_media_id: fallbackAnchor,
      last_frame_media_id: lastFrameId,
      view_ids: selectedViews.map((v) => v.id),
      expression_ids: selectedExprs.map((e) => e.id),
      expression_labels: exprLabels,
      reference_media_ids: allReferenceMediaIds,
      identity_reference_media_ids: allReferenceMediaIds,
      model_id: model.id,
      image_model_id: body.image_model_id || undefined,
    },
    project_id: character.project_id ?? null,
    model_id: model.id,
  });

  audit(actorOf(req), 'generate_action', 'character', characterId, {
    label,
    model: model.display_name,
    views: selectedViews.length,
    expressions: selectedExprs.length,
    first_frame_mode: firstFrameMode,
    regenerate: Boolean(body.action_id),
  });
  ok(res, {
    task_id: task.id,
    model: model.display_name,
    duration,
    view_count: selectedViews.length,
    expression_count: selectedExprs.length,
  });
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
  const body = req.body as Partial<Scene> & { template?: 'empty' | 'room' | 'office' | 'street' };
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
    case 'empty': graph = emptyScene(); break;
    case 'street': graph = streetTemplate(); break;
    case 'room': graph = roomTemplate(); break;
    default: graph = officeTemplate();
  }
  const version = createSceneVersion(scene.id, graph, body.template === 'empty' ? '空白场景' : '初始模板');
  const versioned = col<Scene>('scenes').update(scene.id, { active_version_id: version.id });
  audit(actorOf(req), 'create', 'scene', scene.id);
  ok(res, versioned);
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
  if (!col<Scene>('scenes').get(id)) throw new HttpError(404, '场景不存在');
  const body = req.body as { scene_graph_json?: unknown; change_note?: string; base_version_id?: string };
  if (!isSceneGraph(body?.scene_graph_json)) throw new HttpError(422, '场景数据格式无效或参数超出范围');
  const base = body.base_version_id ? col<SceneVersion>('scene_versions').get(body.base_version_id) : undefined;
  if (body.base_version_id && base?.scene_id !== id) throw new HttpError(404, '场景版本不存在');
  const version = createSceneVersion(id, body.scene_graph_json, body.change_note ?? '编辑器保存', base?.reference_media_ids);
  col<Scene>('scenes').update(id, { active_version_id: version.id });
  audit(actorOf(req), 'save_version', 'scene', id, { version: version.version });
  ok(res, version);
}));

entityRouter.post('/scenes/:id/generate', h(async (req, res) => {
  const id = parseId(req);
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const body = req.body as { instruction?: unknown; model_id?: unknown; scene_graph_json?: unknown };
  const instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : '';
  if (!instruction || instruction.length > 2000) throw new HttpError(400, '请输入 1–2000 字的场景描述');
  const selection = typeof body.model_id === 'string' ? getSceneTextModel(body.model_id) : undefined;
  if (!selection) throw new HttpError(400, '请选择已启用的纯文本或多模态模型');
  if (!isSceneGraph(body.scene_graph_json)) throw new HttpError(422, '场景数据格式无效或参数超出范围');
  const task = submitTask({
    task_type: 'scene.generate',
    project_id: scene.project_id,
    model_id: selection.model.id,
    provider_id: selection.provider.id,
    max_retries: 0,
    input: { scene_id: id, instruction, scene_graph_json: body.scene_graph_json },
  });
  ok(res, { task_id: task.id });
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

interface SceneViewCapture {
  camera: CameraPreset;
  imageDataUrl: string;
  width: number;
  height: number;
}

const SCENE_VIEW_CAPTURE_MAX_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function parseSceneViewCapture(imageDataUrl: unknown, cameraValue: unknown): SceneViewCapture {
  if (typeof imageDataUrl !== 'string' || imageDataUrl.length > SCENE_VIEW_CAPTURE_MAX_BYTES * 4 / 3 + 64) {
    throw new HttpError(400, '当前视口截图无效或超出大小限制');
  }
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]*={0,2})$/.exec(imageDataUrl);
  if (!match) throw new HttpError(400, '当前视口截图必须为 PNG 图片');

  const image = Buffer.from(match[1], 'base64');
  if (image.length < 24 || image.length > SCENE_VIEW_CAPTURE_MAX_BYTES
    || image.toString('base64') !== match[1]
    || !image.subarray(0, 8).equals(PNG_SIGNATURE)
    || image.toString('ascii', 12, 16) !== 'IHDR') {
    throw new HttpError(400, '当前视口截图无效或超出大小限制');
  }
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (!width || !height || width > 1280 || height > 1280) {
    throw new HttpError(400, '当前视口截图尺寸无效');
  }

  if (!cameraValue || typeof cameraValue !== 'object') throw new HttpError(400, '当前视口相机参数无效');
  const data = cameraValue as Record<string, unknown>;
  const readVector = (value: unknown): [number, number, number] | undefined => {
    if (!Array.isArray(value) || value.length !== 3
      || !value.every((axis) => typeof axis === 'number' && Number.isFinite(axis) && Math.abs(axis) <= 10_000)) return undefined;
    return [value[0], value[1], value[2]];
  };
  const position = readVector(data['position']);
  const target = readVector(data['target']);
  const fov = data['fov'];
  if (data['id'] !== 'current_view' || data['name'] !== '当前视角' || !position || !target
    || typeof fov !== 'number' || !Number.isFinite(fov) || fov <= 0 || fov >= 180) {
    throw new HttpError(400, '当前视口相机参数无效');
  }

  return {
    camera: { id: 'current_view', name: '当前视角', position, target, fov },
    imageDataUrl,
    width,
    height,
  };
}

entityRouter.post('/scenes/:id/effect-references', h(async (req, res) => {
  const id = parseId(req);
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const body = req.body as {
    version_id?: unknown; camera_id?: unknown; camera?: unknown; reference_image_data_url?: unknown;
    model_id?: unknown; prompt?: unknown;
  };
  const versionId = typeof body.version_id === 'string' ? body.version_id : '';
  const version = col<SceneVersion>('scene_versions').get(versionId);
  if (!version || version.scene_id !== id) throw new HttpError(404, '场景版本不存在');
  if (!version.scene_graph_json.objects.length) throw new HttpError(400, '请先生成或搭建 3D 场景');
  const capture = body.reference_image_data_url === undefined
    ? undefined
    : parseSceneViewCapture(body.reference_image_data_url, body.camera);
  const cameraId = capture?.camera.id ?? (typeof body.camera_id === 'string' ? body.camera_id : '');
  const camera = capture?.camera ?? version.scene_graph_json.cameras.find((item) => item.id === cameraId);
  if (!camera) throw new HttpError(400, '请选择场景相机或提供当前视口截图');
  const requestedModelId = typeof body.model_id === 'string' ? body.model_id : undefined;
  const model = requestedModelId
    ? getModel(requestedModelId)
    : routeModelForProject('image_gen', scene.project_id);
  if (!model?.enabled || model.capability !== 'image_gen') throw new HttpError(400, '请选择已启用的图片生成模型');
  const provider = getProvider(model.provider_id);
  if (!provider?.enabled || provider.provider_type === 'mock') throw new HttpError(400, '所选图片模型的服务商不可用');
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (prompt.length > 1000) throw new HttpError(400, '效果描述最多 1000 字');
  const task = submitTask({
    task_type: 'scene.effect_reference',
    queue: 'GPU-IMAGE',
    project_id: scene.project_id,
    model_id: model.id,
    provider_id: provider.id,
    max_retries: 0,
    input: {
      scene_id: id, version_id: version.id, camera_id: cameraId, camera, model_id: model.id, prompt,
      reference_image_data_url: capture?.imageDataUrl, width: capture?.width, height: capture?.height,
    },
  });
  audit(actorOf(req), 'generate_effect_reference', 'scene', id, { version_id: version.id, camera_id: cameraId, model_id: model.id });
  ok(res, { task_id: task.id });
}));

entityRouter.delete('/scenes/:id/versions/:versionId/effect-references/:mediaId', h(async (req, res) => {
  const id = parseId(req);
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const version = col<SceneVersion>('scene_versions').get(String(req.params.versionId));
  if (!version || version.scene_id !== id) throw new HttpError(404, '场景版本不存在');
  const mediaId = String(req.params.mediaId);
  const media = col('media_assets').get(mediaId);
  if (!version.reference_media_ids.includes(mediaId)
    || media?.provenance?.params?.['role'] !== 'scene_effect_reference') {
    throw new HttpError(404, '场景效果参考图不存在');
  }
  const updated = col<SceneVersion>('scene_versions').update(version.id, {
    reference_media_ids: version.reference_media_ids.filter((referenceId) => referenceId !== mediaId),
  });
  audit(actorOf(req), 'remove_effect_reference', 'scene', id, { version_id: version.id, media_id: mediaId });
  ok(res, updated);
}));

// ---- 自然语言操作：先预览后应用（PRD 4.3 / 5.2） ----
entityRouter.post('/scenes/:id/operations/preview', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as { instruction?: string; operations?: SceneOperation[]; version_id?: string };
  const scene = col<Scene>('scenes').get(id);
  if (!scene) throw new HttpError(404, '场景不存在');
  const version = body.version_id
    ? col<SceneVersion>('scene_versions').get(body.version_id)
    : col<SceneVersion>('scene_versions').get(scene.active_version_id!);
  if (!version) throw new HttpError(400, '场景没有可编辑版本');
  if (version.scene_id !== id) throw new HttpError(404, '场景版本不存在');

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
    ? col<SceneVersion>('scene_versions').get(body.base_version_id)
    : col<SceneVersion>('scene_versions').get(scene.active_version_id!);
  if (!baseVersion) throw new HttpError(400, '缺少基础版本');
  if (baseVersion.scene_id !== id) throw new HttpError(404, '场景版本不存在');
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
