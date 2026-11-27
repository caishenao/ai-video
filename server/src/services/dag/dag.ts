/**
 * 无限画布的执行计划层。
 * 前端 Vue Flow 图 -> 服务端校验（端口类型/必填/环依赖/能力检查）-> 编译 DAG -> 执行。
 * 用户画布连线永远不会被当作可执行代码；所有节点走白名单 handler。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { emit } from '../../core/events.js';
import type { CanvasEdge, CanvasNode, Project, WorkflowGraph } from '../../domain/types.js';
import { GEN_IMAGE_RUNTIME_VERSION } from '../gen/genRuntime.js';

export type PortType = 'text' | 'image' | 'video' | 'audio' | 'character' | 'scene' | 'asset' | 'model' | 'shotlist';

export interface PortDef {
  name: string;
  type: PortType;
  required?: boolean;
  multi?: boolean; // 可接多条边
}

export interface NodeDef {
  type: string;
  label: string;
  category: 'input' | 'plan' | 'gen' | 'proc' | 'control';
  color: string;
  inputs: PortDef[];
  outputs: PortDef[];
  configSchema: Array<{ key: string; label: string; widget: 'text' | 'textarea' | 'number' | 'select' | 'media' | 'entity'; options?: string[]; default?: unknown; entity?: 'character' | 'scene' | 'asset' | 'media' | 'shot' }>;
  /** 执行说明（展示给用户） */
  desc?: string;
}

export const NODE_DEFS: NodeDef[] = [
  // ---- 输入类 ----
  { type: 'input.text', label: '文本输入', category: 'input', color: '#8aa4c8',
    inputs: [], outputs: [{ name: 'text', type: 'text' }],
    configSchema: [{ key: 'text', label: '文本', widget: 'textarea', default: '' }],
    desc: '输入创意、提示词或剧本片段' },
  { type: 'input.image', label: '图片输入', category: 'input', color: '#8ac8a4',
    inputs: [], outputs: [{ name: 'image', type: 'image' }],
    configSchema: [{ key: 'media_id', label: '图片素材', widget: 'media' }],
    desc: '引用媒体库中的图片' },
  { type: 'input.video', label: '视频输入', category: 'input', color: '#c8a48a',
    inputs: [], outputs: [{ name: 'video', type: 'video' }],
    configSchema: [{ key: 'media_id', label: '视频素材', widget: 'media' }] },
  { type: 'input.character', label: '角色引用', category: 'input', color: '#c88ab4',
    inputs: [], outputs: [{ name: 'character', type: 'character' }],
    configSchema: [{ key: 'character_id', label: '角色', widget: 'entity', entity: 'character' }],
    desc: '输出 Identity/Look 引用（不复制权重到画布）' },
  { type: 'input.scene', label: '场景引用', category: 'input', color: '#a4a4c8',
    inputs: [], outputs: [{ name: 'scene', type: 'scene' }],
    configSchema: [
      { key: 'scene_id', label: '场景', widget: 'entity', entity: 'scene' },
      { key: 'camera_id', label: '相机（可选）', widget: 'text' },
    ] },
  { type: 'input.asset', label: '资产引用', category: 'input', color: '#c8c08a',
    inputs: [], outputs: [{ name: 'asset', type: 'asset' }],
    configSchema: [{ key: 'asset_id', label: '资产', widget: 'entity', entity: 'asset' }] },
  { type: 'input.shotlist', label: '镜头列表', category: 'input', color: '#c8b48a',
    inputs: [], outputs: [{ name: 'shotlist', type: 'shotlist' }],
    configSchema: [
      { key: 'story_scene_id', label: '场次（可选）', widget: 'text' },
      { key: 'shot_ids', label: '镜头 ID（逗号分隔，可选）', widget: 'text' },
      { key: 'limit', label: '最多取用镜头数', widget: 'number', default: 0 },
    ],
    desc: '按剧本/场次输出镜头列表，驱动批量分镜图与批量视频节点（PRD FR-I5）' },
  // ---- 生成类 ----
  { type: 'gen.llm', label: '文本生成', category: 'gen', color: '#7f9cf5',
    inputs: [{ name: 'text', type: 'text', multi: true }, { name: 'character', type: 'character', multi: true }, { name: 'scene', type: 'scene', multi: true }, { name: 'asset', type: 'asset', multi: true }],
    outputs: [{ name: 'text', type: 'text' }],
    configSchema: [{ key: 'instruction', label: '生成指令', widget: 'textarea', default: '根据上游角色/场景/资产信息撰写一段镜头描述' }],
    desc: 'LLM 组合上游上下文生成文本' },
  { type: 'gen.image', label: '图像生成', category: 'gen', color: '#9f7aea',
    inputs: [{ name: 'text', type: 'text' }, { name: 'image', type: 'image', multi: true }, { name: 'character', type: 'character', multi: true }, { name: 'scene', type: 'scene' }, { name: 'asset', type: 'asset', multi: true }],
    outputs: [{ name: 'image', type: 'image' }],
    configSchema: [
      { key: 'prompt', label: '提示词', widget: 'textarea', default: '' },
      { key: 'negative_prompt', label: '负面提示词', widget: 'textarea', default: '' },
      { key: 'seed', label: 'Seed（留空随机）', widget: 'text' },
      { key: 'width', label: '宽度', widget: 'number', default: 960 },
      { key: 'height', label: '高度', widget: 'number', default: 540 },
    ],
    desc: '支持角色/场景/资产参考 + 提示词（真实模型）' },
  { type: 'gen.video', label: '视频生成', category: 'gen', color: '#ed8936',
    inputs: [{ name: 'image', type: 'image' }, { name: 'last_image', type: 'image' }, { name: 'text', type: 'text' }, { name: 'character', type: 'character' }],
    outputs: [{ name: 'video', type: 'video' }],
    configSchema: [
      { key: 'motion', label: '运动提示词', widget: 'textarea', default: '缓推' },
      { key: 'duration', label: '时长（秒，受模型上限约束）', widget: 'number', default: 4 },
      { key: 'fps', label: '帧率', widget: 'number', default: 12 },
      { key: 'seed', label: 'Seed', widget: 'text' },
    ],
    desc: '图生视频（上游图片作为首帧）或文生视频；可选接尾帧图做首尾帧引导；时长超过模型上限会被拒绝' },
  { type: 'gen.tts', label: '语音生成', category: 'gen', color: '#38b2ac',
    inputs: [{ name: 'text', type: 'text' }, { name: 'character', type: 'character' }],
    outputs: [{ name: 'audio', type: 'audio' }],
    configSchema: [{ key: 'voice_hint', label: '音色说明', widget: 'text', default: '' }],
    desc: 'TTS：使用角色绑定的声音' },
  { type: 'gen.3d', label: '3D 资产生成', category: 'gen', color: '#d69fd6',
    inputs: [{ name: 'image', type: 'image' }, { name: 'asset', type: 'asset' }],
    outputs: [{ name: 'model', type: 'model' }],
    configSchema: [{ key: 'name', label: '资产名', widget: 'text', default: '生成物件' }],
    desc: '单物件 3D 生成（Mock 输出 OBJ）' },
  // ---- 镜头（复合节点）----
  { type: 'gen.shot', label: '镜头生成', category: 'gen', color: '#e2b93d',
    inputs: [{ name: 'character', type: 'character', multi: true }, { name: 'scene', type: 'scene' }, { name: 'asset', type: 'asset', multi: true }],
    outputs: [{ name: 'image', type: 'image', multi: true }, { name: 'video', type: 'video' }],
    configSchema: [
      { key: 'shot_id', label: '镜头', widget: 'entity', entity: 'shot' },
      { key: 'frame_mode', label: '帧模式', widget: 'select', options: ['first_last', 'first_only', 'key'], default: 'first_last' },
      { key: 'video_mode', label: '视频模式', widget: 'select', options: ['first_last', 'i2v', 't2v'], default: 'first_last' },
    ],
    desc: '复合节点：按镜头生成首帧/尾帧 → 用首尾帧与提示词生成对应时长视频；时长取镜头预算' },
  { type: 'gen.storyboard', label: '批量分镜图', category: 'gen', color: '#d99a3d',
    inputs: [{ name: 'shotlist', type: 'shotlist', multi: true }],
    outputs: [{ name: 'image', type: 'image', multi: true }],
    configSchema: [
      { key: 'frame_mode', label: '帧模式', widget: 'select', options: ['first_last', 'first_only', 'key'], default: 'first_last' },
      { key: 'first_count', label: '首帧候选数', widget: 'number', default: 1 },
      { key: 'last_count', label: '尾帧候选数', widget: 'number', default: 1 },
    ],
    desc: '按镜头列表批量生成首帧/尾帧候选图（写入分镜 take，导演台可见）' },
  { type: 'gen.shotvideo', label: '批量镜头视频', category: 'gen', color: '#d97d3d',
    inputs: [{ name: 'shotlist', type: 'shotlist', multi: true }, { name: 'image', type: 'image', multi: true }],
    outputs: [{ name: 'video', type: 'video', multi: true }],
    configSchema: [
      { key: 'video_mode', label: '视频模式', widget: 'select', options: ['first_last', 'i2v', 't2v'], default: 'first_last' },
    ],
    desc: '按镜头列表批量生成对应时长的视频；时长取镜头预算（受模型上限约束）' },
  // ---- 处理类 ----
  { type: 'proc.frames', label: '视频抽帧', category: 'proc', color: '#718096',
    inputs: [{ name: 'video', type: 'video' }],
    outputs: [{ name: 'image', type: 'image', multi: true }],
    configSchema: [{ key: 'interval', label: '抽帧间隔（秒）', widget: 'number', default: 1 }] },
  { type: 'proc.concat', label: '视频拼接', category: 'proc', color: '#8090a8',
    inputs: [{ name: 'video', type: 'video', multi: true }],
    outputs: [{ name: 'video', type: 'video' }],
    configSchema: [{ key: 'title', label: '成片名', widget: 'text', default: '拼接成片' }],
    desc: '按上游顺序拼接片段，源文件不被覆盖' },
  // ---- 控制类 ----
  { type: 'review.approve', label: '人工审核', category: 'control', color: '#ecc94b',
    inputs: [{ name: 'image', type: 'image', multi: true }, { name: 'video', type: 'video', multi: true }, { name: 'audio', type: 'audio', multi: true }, { name: 'text', type: 'text', multi: true }],
    outputs: [{ name: 'result', type: 'text' }, { name: 'video', type: 'video' }],
    configSchema: [{ key: 'note', label: '审核说明', widget: 'textarea', default: '请检查生成结果后继续' }],
    desc: 'MVP 自动放行并记录；video 输出用于串联（透传上游视频），便于「镜头 → 审核 → 拼接」' },
];

export function nodeDef(type: string): NodeDef | undefined {
  return NODE_DEFS.find((d) => d.type === type);
}

export interface GraphValidationError {
  code: string;
  message: string;
  node_id?: string;
  edge_id?: string;
}

export interface ValidateResult {
  valid: boolean;
  errors: GraphValidationError[];
  execution_order: string[]; // 拓扑序
}

/** 端口类型 + 必填 + 环依赖 + 实体存在性校验 */
export function validateGraph(graph: WorkflowGraph['graph_json']): ValidateResult {
  const errors: GraphValidationError[] = [];
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // 1) 节点类型存在
  for (const n of nodes) {
    if (!nodeDef(n.node_type)) {
      errors.push({ code: 'UNKNOWN_NODE_TYPE', message: `未知节点类型 ${n.node_type}`, node_id: n.id });
    }
  }

  // 2) 端口存在 + 类型兼容 + 必填
  const incoming = new Map<string, Set<string>>(); // nodeId:port -> source types
  for (const e of edges) {
    const src = byId.get(e.source);
    const dst = byId.get(e.target);
    if (!src || !dst) {
      errors.push({ code: 'BROKEN_EDGE', message: `连线引用了不存在的节点`, edge_id: e.id });
      continue;
    }
    const srcDef = nodeDef(src.node_type);
    const dstDef = nodeDef(dst.node_type);
    const outPort = srcDef?.outputs.find((p) => p.name === e.source_port);
    const inPort = dstDef?.inputs.find((p) => p.name === e.target_port);
    if (!outPort) errors.push({ code: 'BAD_SOURCE_PORT', message: `${srcDef?.label ?? src.node_type} 没有输出端口 ${e.source_port}`, node_id: src.id, edge_id: e.id });
    if (!inPort) errors.push({ code: 'BAD_TARGET_PORT', message: `${dstDef?.label ?? dst.node_type} 没有输入端口 ${e.target_port}`, node_id: dst.id, edge_id: e.id });
    if (outPort && inPort && outPort.type !== inPort.type) {
      errors.push({
        code: 'PORT_TYPE_MISMATCH',
        message: `端口类型不匹配：${outPort.type} 输出不能连接到 ${inPort.type} 输入（如 Image 不能直接连 Audio）`,
        node_id: dst.id,
        edge_id: e.id,
      });
    }
    const key = `${e.target}:${e.target_port}`;
    if (!incoming.has(key)) incoming.set(key, new Set());
    incoming.get(key)!.add(outPort?.type ?? '?');
  }
  // 非 multi 端口多条输入
  const multiCount = new Map<string, number>();
  for (const e of edges) {
    const dstDef = nodeDef(byId.get(e.target)?.node_type ?? '');
    const inPort = dstDef?.inputs.find((p) => p.name === e.target_port);
    if (inPort && !inPort.multi) {
      const k = `${e.target}:${e.target_port}`;
      multiCount.set(k, (multiCount.get(k) ?? 0) + 1);
    }
  }
  for (const [k, c] of multiCount) {
    if (c > 1) {
      const [nid, port] = k.split(':');
      errors.push({ code: 'PORT_MULTI_INPUT', message: `端口 ${port} 只允许一条输入，当前 ${c} 条`, node_id: nid });
    }
  }
  // 必填端口
  for (const n of nodes) {
    const def = nodeDef(n.node_type);
    if (!def) continue;
    for (const p of def.inputs) {
      if (p.required && !incoming.has(`${n.id}:${p.name}`)) {
        errors.push({ code: 'MISSING_REQUIRED_INPUT', message: `${def.label} 的必需输入 ${p.name} 缺失`, node_id: n.id });
      }
    }
    // 配置校验：entity 引用存在
    for (const c of def.configSchema) {
      if (c.widget === 'entity' && !n.config[c.key]) {
        errors.push({ code: 'MISSING_CONFIG', message: `${def.label} 未配置 ${c.label}`, node_id: n.id });
      }
    }
  }

  // 3) 环依赖检测（Kahn）
  const inDeg = new Map<string, number>();
  const adj = new Map<string, Set<string>>();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    adj.set(n.id, new Set());
  }
  for (const e of edges) {
    if (byId.has(e.source) && byId.has(e.target)) {
      if (!adj.get(e.source)!.has(e.target)) {
        adj.get(e.source)!.add(e.target);
        inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);
      }
    }
  }
  const order: string[] = [];
  const queue = [...inDeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const t of adj.get(id) ?? []) {
      const d = (inDeg.get(t) ?? 0) - 1;
      inDeg.set(t, d);
      if (d === 0) queue.push(t);
    }
  }
  if (order.length !== nodes.length && nodes.length > 0) {
    const cyclic = nodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
    errors.push({ code: 'CYCLE_DETECTED', message: `存在循环依赖，涉及节点：${cyclic.join(', ')}` });
  }

  return { valid: errors.length === 0, errors, execution_order: order };
}

// ---------- 执行 ----------

export type NodeOutputs = Record<string, { type: PortType; value: unknown }>;

export interface NodeExecResult {
  cache_key: string;
  outputs: NodeOutputs;
  media_ids: string[];
  text?: string;
  from_cache?: boolean;
  note?: string;
}

export interface NodeExecutorContext {
  setProgress(progress: number, stage?: string): void;
  log(message: string, level?: 'info' | 'warn' | 'error'): void;
  cancelled(): boolean;
  throwIfCancelled(): void;
}

function hashObj(obj: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    }
    return value;
  };
  const s = JSON.stringify(stable(obj));
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

type CapabilityHint = 'text' | 'image' | 'video' | 'tts';

/**
 * 执行工作流：
 * - 逐节点拓扑执行，逐节点产物缓存（模型版本+参数+输入 hash 键）
 * - 缓存命中不重复生成；重跑时只重算缓存失效节点
 * - 模型路由：显式覆盖（model_overrides）> 项目绑定（project.model_bindings）> 全局默认
 */
export async function executeGraph(
  graph: WorkflowGraph,
  ctx: NodeExecutorContext,
  preferredModelIds: Partial<Record<CapabilityHint, string>> = {},
): Promise<{ node_results: Record<string, NodeExecResult>; executed: number; cached: number }> {
  const { runNode } = await import('./nodeRunners.js');
  const validation = validateGraph(graph.graph_json);
  if (!validation.valid) {
    throw new Error(`图校验失败：${validation.errors[0]?.message ?? '未知错误'}`);
  }
  // 项目级模型绑定补位：节点执行时的 preferredModelIds 仍可显式覆盖
  const project = graph.project_id ? col<Project>('projects').get(graph.project_id) : undefined;
  const bindings = project?.model_bindings ?? {};
  const preferred: Partial<Record<CapabilityHint, string>> = {
    text: preferredModelIds.text ?? bindings.text,
    image: preferredModelIds.image ?? bindings.image_gen,
    video: preferredModelIds.video ?? bindings.video_gen,
    tts: preferredModelIds.tts ?? bindings.tts,
  };
  const prevResults = graph.last_execution?.node_results ?? {};
  const nodeResults: Record<string, NodeExecResult> = {};
  const byId = new Map(graph.graph_json.nodes.map((n) => [n.id, n]));
  const order = validation.execution_order;
  let executed = 0;
  let cached = 0;
  for (let i = 0; i < order.length; i++) {
    if (ctx.cancelled()) throw new Error('任务已取消');
    const nid = order[i];
    const node = byId.get(nid)!;
    ctx.setProgress(Math.round(((i + 1) / order.length) * 95), `执行节点 ${node.label ?? node.node_type}`);

    // 收集上游输出
    const upstream: Record<string, Array<{ type: PortType; value: unknown }>> = {};
    for (const e of graph.graph_json.edges ?? []) {
      if (e.target !== nid) continue;
      const srcResult = nodeResults[e.source];
      if (!srcResult) continue;
      const out = srcResult.outputs[e.source_port];
      if (!out) continue;
      (upstream[e.target_port] ??= []).push(out);
    }
    // 计算缓存键（含模型版本）
    const modelVersion = Object.entries(preferred).map(([k, v]) => `${k}:${v ?? 'auto'}`).join(',') || 'auto';
    const runtimeVersion = node.node_type === 'gen.image' ? GEN_IMAGE_RUNTIME_VERSION : 'default';
    const cacheKey = hashObj({
      node_type: node.node_type,
      config: node.config,
      upstream: Object.entries(upstream).map(([port, arr]) => [
        port,
        arr.map((o) => (typeof o.value === 'object' && o.value !== null && 'media_id' in (o.value as object) ? (o.value as { media_id: string }).media_id : typeof o.value === 'string' ? o.value : JSON.stringify(o.value))),
      ]),
      modelVersion,
      runtimeVersion,
    });
    const prev = prevResults[nid] as NodeExecResult | undefined;
    if (prev && prev.cache_key === cacheKey && prev.outputs) {
      nodeResults[nid] = { ...prev, from_cache: true };
      cached++;
      ctx.log(`节点 [${node.label ?? node.node_type}] 缓存命中，跳过重新生成`);
      continue;
    }
    const result = await runNode(node, upstream, ctx, preferred);
    nodeResults[nid] = { ...result, cache_key: cacheKey };
    executed++;
    ctx.log(`节点 [${node.label ?? node.node_type}] 执行完成${result.media_ids.length ? `，产出 ${result.media_ids.length} 个媒体` : ''}${result.note ? `（${result.note}）` : ''}`);
    emit('workflow:node_completed', { graph_id: graph.id, node_id: nid }, `project:${graph.project_id}`);
  }
  return { node_results: nodeResults, executed, cached };
}

export function newGraphRecord(projectId: string, name: string, nodes: CanvasNode[] = [], edges: CanvasEdge[] = []): WorkflowGraph {
  return {
    id: newId('wf'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: projectId,
    name,
    status: 'draft',
    version: 1,
    graph_json: { nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } },
  };
}

export function graphStore() {
  return col<WorkflowGraph>('workflow_graphs');
}
