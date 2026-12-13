/** 生产域路由：画布 / 任务(SSE) / 模型管理 / 时间线 / 视频转绘 / 上传 / 系统管理 */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { addSseClient, removeSseClient, emit } from '../core/events.js';
import { submitTask, taskStore, cancelTask, retryTask, pump, taskById } from '../services/tasks/taskEngine.js';
import { graphStore, validateGraph, newGraphRecord, NODE_DEFS } from '../services/dag/dag.js';
import {
  listProviders, listModels, getProvider, getModel, routeModel, routeModelForProject, testProvider, testModel, encryptSecret, decryptSecret, maskSecret,
  ensureBuiltinProviders,
} from '../services/models/registry.js';
import { listUpstreamModelIds } from '../services/models/upstreamModels.js';
import {
  createMaterialGroup, listMaterialGroups, getMaterialGroup, updateMaterialGroup, deleteMaterialGroup,
  uploadMaterial, listMaterials, getMaterial, deleteMaterial,
} from '../services/providers/videoMaterialService.js';
import { UPLOAD_LIMITS, TMP_DIR } from '../config.js';
import { saveMediaFile, defaultWorkspaceId, getMedia, ffmpegAvailable, mediaUrl, withMediaFile, probeVideo } from '../services/media/mediaService.js';
import { readPngSize } from '../services/media/generators.js';
import { actorOf, audit, h, HttpError, listQuery, ok, parseId } from './helpers.js';
import type { GenerationTask, MediaAsset, ModelConfig, ModelProvider, Timeline, VideoRepaintJob, WorkflowGraph, Workspace } from '../domain/types.js';

export const productionRouter = Router();

// ==================== 无限画布 ====================

productionRouter.get('/node-types', h(async (_req, res) => {
  ok(res, NODE_DEFS);
}));

productionRouter.get('/workflow-graphs', h(async (req, res) => {
  const { items, total } = listQuery(col<WorkflowGraph>('workflow_graphs').all(), req, [{ key: 'project_id' }]);
  ok(res, { items, total });
}));

productionRouter.post('/workflow-graphs', h(async (req, res) => {
  const body = req.body as { project_id: string; name?: string };
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  const graph = graphStore().insert(newGraphRecord(body.project_id, body.name ?? '未命名画布'));
  ok(res, graph);
}));

productionRouter.get('/workflow-graphs/:id', h(async (req, res) => {
  const graph = graphStore().get(parseId(req));
  if (!graph) throw new HttpError(404, '画布不存在');
  ok(res, graph);
}));

productionRouter.put('/workflow-graphs/:id', h(async (req, res) => {
  const id = parseId(req);
  const graph = graphStore().get(id);
  if (!graph) throw new HttpError(404, '画布不存在');
  const body = req.body as Partial<WorkflowGraph>;
  const updated = graphStore().update(id, {
    graph_json: body.graph_json ?? graph.graph_json,
    name: body.name ?? graph.name,
    version: graph.version + 1,
    status: body.status ?? graph.status,
  });
  ok(res, updated);
}));

productionRouter.delete('/workflow-graphs/:id', h(async (req, res) => {
  ok(res, { deleted: graphStore().delete(parseId(req)) });
}));

/** 校验（端口类型/必填/环依赖） */
productionRouter.post('/workflow-graphs/:id/validate', h(async (req, res) => {
  const graph = graphStore().get(parseId(req));
  if (!graph) throw new HttpError(404, '画布不存在');
  const result = validateGraph(graph.graph_json);
  graphStore().update(graph.id, { status: result.valid ? 'validated' : 'draft' });
  ok(res, result);
}));

/** 编译并执行（缓存命中不重跑；失败可恢复） */
productionRouter.post('/workflow-graphs/:id/execute', h(async (req, res) => {
  const graph = graphStore().get(parseId(req));
  if (!graph) throw new HttpError(404, '画布不存在');
  const body = (req.body ?? {}) as { model_overrides?: Partial<Record<'text' | 'image' | 'video' | 'tts', string>> };
  const modelOverrides = body.model_overrides ?? {};
  // 模型路由：画布执行显式覆盖 > 项目绑定 > 全局默认
  const imageModel = routeModelForProject('image_gen', graph.project_id, modelOverrides.image);
  if (graph.graph_json.nodes.some((node) => node.node_type === 'gen.image') && !imageModel) {
    throw new HttpError(409, '画布包含图像生成节点，但当前没有启用的真实 image_gen 模型');
  }
  const task = submitTask({
    task_type: 'canvas.execute',
    queue: 'GPU-VIDEO',
    input: { graph_id: graph.id, model_overrides: modelOverrides },
    project_id: graph.project_id,
    model_id: imageModel?.id ?? null,
  });
  audit(actorOf(req), 'execute', 'workflow_graph', graph.id);
  ok(res, { task_id: task.id });
}));

// ==================== 任务中心 ====================

productionRouter.get('/tasks', h(async (req, res) => {
  const { items, total } = listQuery(taskStore().all().sort((a, b) => b.created_at.localeCompare(a.created_at)), req, [
    { key: 'status' }, { key: 'task_type' }, { key: 'project_id' }, { key: 'queue' },
  ]);
  ok(res, { items, total });
}));

// 注意：SSE 路由必须注册在 '/tasks/:id' 之前，否则 '/tasks/events' 会被 ':id' 抢先匹配成任务详情（404）
/** SSE：/tasks/events 全局 或 /tasks/:id/events 单任务 */
productionRouter.get('/tasks/events', h(async (req, res) => {
  const client = addSseClient(res, []);
  req.on('close', () => removeSseClient(client));
}));

productionRouter.get('/tasks/:id/events', h(async (req, res) => {
  const id = parseId(req);
  const client = addSseClient(res, [`task:${id}`]);
  req.on('close', () => removeSseClient(client));
}));

productionRouter.get('/tasks/:id', h(async (req, res) => {
  const task = taskById(parseId(req));
  if (!task) throw new HttpError(404, '任务不存在');
  ok(res, task);
}));

productionRouter.post('/tasks/:id/cancel', h(async (req, res) => {
  const done = cancelTask(parseId(req));
  ok(res, { cancelled: done });
}));

productionRouter.post('/tasks/:id/retry', h(async (req, res) => {
  const updated = retryTask(parseId(req));
  if (!updated) throw new HttpError(400, '任务状态不允许重试');
  pump();
  ok(res, updated);
}));

// ==================== 模型管理 ====================

productionRouter.get('/models/providers', h(async (_req, res) => {
  const items = listProviders().map((p) => ({ ...p, encrypted_credential: p.encrypted_credential ? '<encrypted>' : null }));
  ok(res, { items, total: items.length });
}));

productionRouter.post('/models/providers', h(async (req, res) => {
  const body = req.body as Partial<ModelProvider> & { credential?: string };
  if (!body.name) throw new HttpError(400, '供应商名称必填');
  let encrypted: string | null = null;
  let masked: string | null = null;
  if (body.credential) {
    encrypted = encryptSecret(body.credential);
    masked = maskSecret(body.credential);
  }
  const provider = col<ModelProvider>('model_providers').insert({
    id: newId('prov'),
    created_at: nowIso(),
    updated_at: nowIso(),
    name: body.name,
    provider_type: body.provider_type ?? 'openai_compatible',
    base_url: body.base_url,
    encrypted_credential: encrypted,
    credential_masked: masked,
    auth_config: body.auth_config,
    enabled: body.enabled ?? true,
    notes: body.notes,
  } as ModelProvider);
  audit(actorOf(req), 'create', 'model_provider', provider.id, { name: provider.name });
  ok(res, { ...provider, encrypted_credential: provider.encrypted_credential ? '<encrypted>' : null });
}));

productionRouter.patch('/models/providers/:id', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as Partial<ModelProvider> & { credential?: string };
  const patch: Partial<ModelProvider> = {};
  if (body.name != null) patch.name = body.name;
  if (body.base_url != null) patch.base_url = body.base_url;
  if (body.enabled != null) patch.enabled = body.enabled;
  if (body.notes != null) patch.notes = body.notes;
  if (body.provider_type != null) patch.provider_type = body.provider_type;
  if (body.auth_config !== undefined) patch.auth_config = body.auth_config;
  if (body.credential) {
    patch.encrypted_credential = encryptSecret(body.credential);
    patch.credential_masked = maskSecret(body.credential);
  }
  const updated = col<ModelProvider>('model_providers').update(id, patch);
  if (!updated) throw new HttpError(404, '供应商不存在');
  audit(actorOf(req), 'update', 'model_provider', id, { credential_changed: Boolean(body.credential) });
  ok(res, { ...updated, encrypted_credential: updated.encrypted_credential ? '<encrypted>' : null });
}));

productionRouter.post('/models/providers/:id/test', h(async (req, res) => {
  const provider = getProvider(parseId(req));
  if (!provider) throw new HttpError(404, '供应商不存在');
  const result = await testProvider(provider);
  audit(actorOf(req), 'test', 'model_provider', provider.id, result);
  ok(res, result);
}));

productionRouter.get('/models/providers/:id/upstream-models', h(async (req, res) => {
  const provider = getProvider(parseId(req));
  if (!provider) throw new HttpError(404, '供应商不存在');
  if (provider.provider_type === 'mock') throw new HttpError(400, '内置 Mock 供应商没有上游模型列表');
  if (!provider.base_url?.trim()) throw new HttpError(400, '请先为供应商配置 Base URL');

  let items: string[];
  try {
    items = await listUpstreamModelIds(provider, decryptSecret(provider.encrypted_credential));
  } catch (err) {
    throw new HttpError(502, (err as Error).message);
  }
  res.setHeader('Cache-Control', 'no-store');
  ok(res, { items, total: items.length });
}));

productionRouter.delete('/models/providers/:id', h(async (req, res) => {
  const id = parseId(req);
  const models = col('model_configs').find((m) => m.provider_id === id);
  if (models.length) throw new HttpError(409, `供应商下还有 ${models.length} 个模型，请先删除或迁移`);
  ok(res, { deleted: col('model_providers').delete(id) });
}));

productionRouter.get('/models', h(async (req, res) => {
  const { items, total } = listQuery(listModels(), req, [{ key: 'capability' }, { key: 'provider_id' }, { key: 'enabled' }]);
  ok(res, { items, total });
}));

/**
 * 模型能力参数校验。
 * PRD《时长驱动的分镜生成》AC-2：video_gen 能力必须登记最大输出时长，
 * 否则该模型无法参与视频生成（系统不猜测、不回落默认值）。
 */
function assertModelCapabilityParams(capability: string | undefined, limits: ModelConfig['limits'], flags: ModelConfig['feature_flags']): void {
  const lim = limits ?? {};
  const max = lim.max_duration;
  const min = lim.min_duration;
  if (typeof max === 'number' && max <= 0) throw new HttpError(400, '最大输出时长必须大于 0');
  if (typeof min === 'number' && min <= 0) throw new HttpError(400, '最小输出时长必须大于 0');
  if (typeof max === 'number' && typeof min === 'number' && min > max) {
    throw new HttpError(400, `最小输出时长(${min}s) 不能大于 最大输出时长(${max}s)`);
  }
  if (lim.supported_durations?.length) {
    if (typeof max === 'number') {
      const over = lim.supported_durations.filter((v) => v > max);
      if (over.length) throw new HttpError(400, `支持时长档位 ${over.join('/')}s 超过最大输出时长 ${max}s`);
    }
    if (typeof min === 'number') {
      const under = lim.supported_durations.filter((v) => v < min);
      if (under.length) throw new HttpError(400, `支持时长档位 ${under.join('/')}s 小于最小输出时长 ${min}s`);
    }
  }
  if (capability === 'video_gen') {
    if (typeof max !== 'number' || max <= 0) {
      throw new HttpError(400, '视频生成模型必须登记「最大输出时长（秒）」，否则无法参与视频生成');
    }
    if (flags?.last_frame === true && flags?.first_frame === false) {
      throw new HttpError(400, '启用尾帧引导时必须同时启用首帧引导');
    }
  }
}

function clearOtherDefaults(capability: string, keepId: string): void {
  const siblings = col<ModelConfig>('model_configs').find(
    (m) => m.capability === capability && m.id !== keepId && m.is_default === true,
  );
  for (const s of siblings) {
    col<ModelConfig>('model_configs').update(s.id, { is_default: false });
  }
}

function assertVideoMaterialConfig(videoConfig: ModelConfig['video_config']): void {
  const mat = videoConfig?.material_api;
  if (!mat || !mat.enabled) return;
  const checkPath = (label: string, p?: string) => {
    if (!p) return;
    const trimmed = p.trim();
    if (!trimmed.startsWith('/') && !/^https?:\/\//i.test(trimmed)) {
      throw new Error(`素材配置中「${label}」路径必须以 / 或 http(s):// 开头：${trimmed}`);
    }
  };
  checkPath('创建素材组', mat.group_endpoints?.create?.path);
  checkPath('查询素材组列表', mat.group_endpoints?.list?.path);
  checkPath('查询素材组详情', mat.group_endpoints?.get?.path);
  checkPath('更新素材组', mat.group_endpoints?.update?.path);
  checkPath('删除素材组', mat.group_endpoints?.delete?.path);
  checkPath('上传/创建素材', mat.material_endpoints?.upload?.path);
  checkPath('查询素材列表', mat.material_endpoints?.list?.path);
  checkPath('查询素材详情', mat.material_endpoints?.get?.path);
  checkPath('删除素材', mat.material_endpoints?.delete?.path);
}

productionRouter.post('/models', h(async (req, res) => {
  const body = req.body as Partial<ModelConfig>;
  if (!body.provider_id || !body.model_id || !body.capability) throw new HttpError(400, '缺少 provider_id / model_id / capability');
  assertModelCapabilityParams(body.capability, body.limits ?? {}, body.feature_flags ?? {});
  try {
    assertVideoMaterialConfig(body.video_config);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const model = col<ModelConfig>('model_configs').insert({
    id: newId('mconf'),
    created_at: nowIso(),
    updated_at: nowIso(),
    provider_id: body.provider_id,
    name: body.name ?? body.model_id,
    model_id: body.model_id,
    display_name: body.display_name ?? body.name ?? body.model_id,
    capability: body.capability,
    api_protocol: body.api_protocol,
    enabled: body.enabled ?? true,
    is_default: body.is_default ?? false,
    notes: body.notes,
    input_schema: body.input_schema,
    llm_config: body.llm_config,
    image_config: body.image_config,
    video_config: body.video_config,
    audio_config: body.audio_config,
    feature_flags: body.feature_flags ?? {},
    limits: body.limits ?? {},
    license_profile: body.license_profile ?? {},
    cost_profile: body.cost_profile ?? {},
  } as ModelConfig);
  if (model.is_default) {
    clearOtherDefaults(model.capability, model.id);
  }
  audit(actorOf(req), 'create', 'model_config', model.id, { capability: body.capability, protocol: body.api_protocol, limits: body.limits });
  ok(res, model);
}));

productionRouter.patch('/models/:id', h(async (req, res) => {
  const patch = { ...(req.body as Partial<ModelConfig>) };
  delete patch.id;
  const id = parseId(req);
  const cur = col<ModelConfig>('model_configs').get(id);
  if (!cur) throw new HttpError(404, '模型不存在');
  const capability = patch.capability ?? cur.capability;
  const limits = patch.limits ?? cur.limits ?? {};
  const flags = patch.feature_flags ?? cur.feature_flags ?? {};
  assertModelCapabilityParams(capability, limits, flags);
  try {
    assertVideoMaterialConfig(patch.video_config ?? cur.video_config);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const updated = col<ModelConfig>('model_configs').update(id, patch);
  if (patch.is_default === true) {
    clearOtherDefaults(capability, id);
  }
  audit(actorOf(req), 'update', 'model_config', id, { capability, protocol: patch.api_protocol ?? cur.api_protocol, limits });

  // 视频模型时长上限变更时，提示受影响的镜头数（PRD FR-A5）
  let affected: { count: number; samples: string[] } | undefined;
  if (capability === 'video_gen') {
    const oldMax = (cur.limits as { max_duration?: number } | undefined)?.max_duration;
    const newMax = (limits as { max_duration?: number }).max_duration;
    if (typeof newMax === 'number' && newMax > 0 && oldMax !== newMax) {
      const { countAffectedShots } = await import('../services/director/productionProfile.js');
      affected = countAffectedShots(newMax);
    }
  }
  ok(res, {
    ...updated,
    affected_shot_count: affected?.count ?? 0,
    affected_shot_samples: affected?.samples ?? [],
    affected_note: affected && affected.count > 0
      ? `上限收紧到 ${(limits as { max_duration?: number }).max_duration}s 后，有 ${affected.count} 个镜头的计划时长超限，需拆分或重排（例：${affected.samples.join('、')}）`
      : undefined,
  });
}));

productionRouter.delete('/models/:id', h(async (req, res) => {
  ok(res, { deleted: col('model_configs').delete(parseId(req)) });
}));

/** 单模型协议与配置测试 */
productionRouter.post('/models/:id/test', h(async (req, res) => {
  const model = getModel(parseId(req));
  if (!model) throw new HttpError(404, '模型不存在');
  const result = await testModel(model);
  audit(actorOf(req), 'test', 'model_config', model.id, result);
  ok(res, result);
}));

// ==================== 视频模型素材组 & 素材代理接口（I2V / V2V） ====================

function requireModelAndProvider(req: Parameters<Parameters<typeof h>[0]>[0]): { model: ModelConfig; provider: ModelProvider } {
  const model = getModel(parseId(req));
  if (!model) throw new HttpError(404, '模型不存在');
  const provider = getProvider(model.provider_id);
  if (!provider) throw new HttpError(404, '关联的供应商不存在');
  return { model, provider };
}

productionRouter.get('/models/:id/material-groups', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) {
    if (typeof v === 'string' && v) query[k] = v;
  }
  const result = await listMaterialGroups(model, provider, query);
  ok(res, result);
}));

productionRouter.post('/models/:id/material-groups', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const body = (req.body ?? {}) as { name?: string; description?: string; type?: string; extra?: Record<string, unknown> };
  if (!body.name?.trim()) throw new HttpError(400, '素材组名称必填');
  const result = await createMaterialGroup(model, provider, {
    name: body.name.trim(),
    description: body.description,
    type: body.type,
    extra: body.extra,
  });
  audit(actorOf(req), 'create_material_group', 'model_config', model.id, { name: body.name, remote_id: result.remote_id });
  ok(res, result);
}));

productionRouter.get('/models/:id/material-groups/:groupId', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const groupId = String(req.params['groupId'] ?? '');
  const result = await getMaterialGroup(model, provider, groupId);
  ok(res, result);
}));

productionRouter.patch('/models/:id/material-groups/:groupId', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const groupId = String(req.params['groupId'] ?? '');
  const result = await updateMaterialGroup(model, provider, groupId, (req.body ?? {}) as Record<string, unknown>);
  ok(res, result);
}));

productionRouter.delete('/models/:id/material-groups/:groupId', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const groupId = String(req.params['groupId'] ?? '');
  const result = await deleteMaterialGroup(model, provider, groupId);
  audit(actorOf(req), 'delete_material_group', 'model_config', model.id, { groupId });
  ok(res, result);
}));

productionRouter.get('/models/:id/materials', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const result = await listMaterials(model, provider, {
    group_id: typeof req.query.group_id === 'string' ? req.query.group_id : undefined,
    media_type: typeof req.query.media_type === 'string' ? req.query.media_type : undefined,
  });
  ok(res, result);
}));

productionRouter.post('/models/:id/materials', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const body = (req.body ?? {}) as {
    media_id?: string;
    url?: string;
    media_type?: 'image' | 'video' | 'audio';
    name?: string;
    group_id?: string;
    extra?: Record<string, unknown>;
  };
  const mediaType = body.media_type ?? 'image';
  const result = await uploadMaterial(model, provider, {
    media_id: body.media_id,
    url: body.url,
    media_type: mediaType,
    name: body.name,
    group_id: body.group_id,
    extra: body.extra,
  });
  audit(actorOf(req), 'upload_material', 'model_config', model.id, { media_type: mediaType, remote_id: result.remote_id });
  ok(res, result);
}));

productionRouter.get('/models/:id/materials/:materialId', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const materialId = String(req.params['materialId'] ?? '');
  const result = await getMaterial(model, provider, materialId);
  ok(res, result);
}));

productionRouter.delete('/models/:id/materials/:materialId', h(async (req, res) => {
  const { model, provider } = requireModelAndProvider(req);
  const materialId = String(req.params['materialId'] ?? '');
  const result = await deleteMaterial(model, provider, materialId);
  audit(actorOf(req), 'delete_material', 'model_config', model.id, { materialId });
  ok(res, result);
}));

/** 能力路由探测：前端任务提交前展示将要使用的模型 */
productionRouter.get('/models/route/:capability', h(async (req, res) => {
  const model = routeModel(req.params['capability'] as ModelConfig['capability']);
  ok(res, model ? { ...model, provider: getProvider(model.provider_id) } : null);
}));

// ==================== 时间线 / 剪辑台 ====================

productionRouter.get('/timelines', h(async (req, res) => {
  const { items, total } = listQuery(col<Timeline>('timelines').all(), req, [{ key: 'project_id' }]);
  ok(res, { items, total });
}));

productionRouter.post('/timelines', h(async (req, res) => {
  const body = req.body as Partial<Timeline>;
  if (!body.project_id) throw new HttpError(400, '缺少 project_id');
  const timeline = col<Timeline>('timelines').insert({
    id: newId('tl'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id,
    name: body.name ?? '新时间线',
    fps: body.fps ?? 24,
    width: body.width ?? 1920,
    height: body.height ?? 1080,
    tracks: body.tracks ?? [
      { id: newId('trk'), kind: 'video', name: '视频轨 1', clips: [] },
      { id: newId('trk'), kind: 'subtitle', name: '字幕轨', clips: [] },
    ],
  } as Timeline);
  ok(res, timeline);
}));

productionRouter.get('/timelines/:id', h(async (req, res) => {
  const timeline = col<Timeline>('timelines').get(parseId(req));
  if (!timeline) throw new HttpError(404, '时间线不存在');
  ok(res, timeline);
}));

productionRouter.put('/timelines/:id', h(async (req, res) => {
  const id = parseId(req);
  const body = req.body as Partial<Timeline>;
  const updated = col<Timeline>('timelines').update(id, {
    name: body.name,
    tracks: body.tracks,
    fps: body.fps,
  });
  if (!updated) throw new HttpError(404, '时间线不存在');
  ok(res, updated);
}));

productionRouter.delete('/timelines/:id', h(async (req, res) => {
  ok(res, { deleted: col<Timeline>('timelines').delete(parseId(req)) });
}));

/** 导出成片（FFmpeg，异步任务） */
productionRouter.post('/timelines/:id/render', h(async (req, res) => {
  const timeline = col<Timeline>('timelines').get(parseId(req));
  if (!timeline) throw new HttpError(404, '时间线不存在');
  const body = (req.body ?? {}) as { burn_subtitle?: boolean };
  const task = submitTask({
    task_type: 'timeline.render',
    queue: 'CPU-MEDIA',
    input: { timeline_id: timeline.id, burn_subtitle: body.burn_subtitle },
    project_id: timeline.project_id,
  });
  emit('timeline:render_requested', { timeline_id: timeline.id }, `project:${timeline.project_id}`);
  audit(actorOf(req), 'render', 'timeline', timeline.id);
  ok(res, { task_id: task.id });
}));

// ==================== 视频转绘 ====================

productionRouter.get('/video-repaint/jobs', h(async (req, res) => {
  const { items, total } = listQuery(col<VideoRepaintJob>('video_repaint_jobs').all(), req, [{ key: 'project_id' }]);
  ok(res, { items, total });
}));

productionRouter.get('/video-repaint/jobs/:id', h(async (req, res) => {
  const job = col<VideoRepaintJob>('video_repaint_jobs').get(parseId(req));
  if (!job) throw new HttpError(404, '转绘任务不存在');
  ok(res, job);
}));

productionRouter.post('/video-repaint/jobs', h(async (req, res) => {
  const body = req.body as Partial<VideoRepaintJob>;
  if (!body.source_media_id) throw new HttpError(400, '缺少源视频 source_media_id');
  const source = getMedia(body.source_media_id);
  if (!source || source.media_type !== 'video') throw new HttpError(400, '源媒体必须是视频');
  // 模型路由：任务显式指定 > 项目绑定的 video_repaint 模型 > 全局默认
  const repaintModel = routeModelForProject('video_repaint', body.project_id ?? null, body.model_id ?? undefined);
  const job = col<VideoRepaintJob>('video_repaint_jobs').insert({
    id: newId('rjob'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: body.project_id ?? null,
    source_media_id: body.source_media_id,
    character_mapping: body.character_mapping ?? [],
    repaint_mode: body.repaint_mode ?? 'full_character',
    audio_strategy: body.audio_strategy ?? 'keep_original',
    voice_profile_id: body.voice_profile_id ?? null,
    custom_audio_media_id: body.custom_audio_media_id ?? null,
    style_prompt: body.style_prompt,
    model_id: repaintModel?.id ?? body.model_id ?? null,
    consent_declared: body.consent_declared ?? false,
    shot_segments: [],
    source_hash: source.checksum,
  } as VideoRepaintJob);
  if (body.consent_declared !== true) {
    // 合规：人物替换需要授权声明（PRD 1.3 / 8.3）
    throw new HttpError(422, '创建人物替换任务前必须声明素材授权（consent_declared=true）。真实人物素材需有合法使用依据。');
  }
  const task = submitTask({
    task_type: 'video.repaint',
    queue: 'GPU-VIDEO',
    input: { job_id: job.id, transcript: body.style_prompt },
    project_id: body.project_id ?? null,
  });
  emit('video_repaint:requested', { job_id: job.id }, `project:${body.project_id}`);
  audit(actorOf(req), 'create', 'video_repaint_job', job.id, { mode: job.repaint_mode, audio: job.audio_strategy });
  ok(res, { job, task_id: task.id });
}));

// ==================== 上传 ====================

const uploadDir = path.join(TMP_DIR, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  dest: uploadDir,
  limits: { fileSize: UPLOAD_LIMITS.maxVideoMB * 1024 * 1024 },
});

productionRouter.post('/upload', upload.single('file'), h(async (req, res) => {
  const file = req.file;
  if (!file) throw new HttpError(400, '没有文件');
  const requestedWorkspaceId = typeof req.body?.workspace_id === 'string' ? req.body.workspace_id : undefined;
  if (requestedWorkspaceId && !col<Workspace>('workspaces').get(requestedWorkspaceId)) throw new HttpError(404, '工作空间不存在');
  const workspaceId = requestedWorkspaceId ?? defaultWorkspaceId();
  try {
    const media = await saveMediaFile(workspaceId, file.originalname, file.path);
    // 记录图片尺寸：首尾帧流程需要沿用源图分辨率，避免视频生成时被重采样
    const meta = await probeMediaMeta(media);
    const patched = meta ? col<MediaAsset>('media_assets').update(media.id, meta) : media;
    audit(actorOf(req), 'upload', 'media', media.id, { filename: media.filename, size: media.size, ...meta });
    ok(res, { ...(patched ?? media), url: mediaUrl(media.storage_uri) });
  } finally {
    try { fs.unlinkSync(file.path); } catch { /* ignore */ }
  }
}));

/** 上传媒体的基础信息探测：图片宽高 / 视频时长与帧率 */
async function probeMediaMeta(media: MediaAsset): Promise<Partial<MediaAsset> | null> {
  try {
    if (media.media_type === 'image') {
      const buf = await withMediaFile(media.storage_uri, (p) => fs.promises.readFile(p));
      const size = readPngSize(buf);
      if (size) return { width: size.width, height: size.height };
      return null;
    }
    if (media.media_type === 'video') {
      const meta = await withMediaFile(media.storage_uri, async (p) => probeVideo(p));
      return { duration: Math.round(meta.duration * 100) / 100, fps: meta.fps, width: meta.width, height: meta.height };
    }
  } catch {
    return null;
  }
  return null;
}

// ==================== 系统管理 ====================

productionRouter.get('/admin/audit-logs', h(async (req, res) => {
  const { items, total } = listQuery(col('audit_logs').all().sort((a, b) => b.created_at.localeCompare(a.created_at)), req, []);
  ok(res, { items: items.slice(0, 500), total });
}));

productionRouter.get('/admin/stats', h(async (_req, res) => {
  const count = (name: string) => col(name).count();
  const tasks = taskStore().all();
  ok(res, {
    counts: {
      projects: count('projects'),
      characters: count('characters'),
      scenes: count('scenes'),
      assets: count('assets'),
      shots: count('shots'),
      graphs: count('workflow_graphs'),
      media: count('media_assets'),
      timelines: count('timelines'),
      providers: count('model_providers'),
      models: count('model_configs'),
    },
    tasks: {
      total: tasks.length,
      running: tasks.filter((t) => t.status === 'Running').length,
      queued: tasks.filter((t) => t.status === 'Queued').length,
      succeeded: tasks.filter((t) => t.status === 'Succeeded').length,
      failed: tasks.filter((t) => t.status === 'Failed').length,
    },
    storage_bytes: col('media_assets').all().reduce((s, m) => s + (m.size ?? 0), 0),
    ffmpeg_available: await ffmpegAvailable(),
    version: '0.1.0',
  });
}));
