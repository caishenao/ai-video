/**
 * 从剧本生成无限画布 —— PRD《时长驱动的分镜生成》FR-I1（方案 B 为主路径）。
 *
 * 按剧本分镜数生成画布结构：每个镜头一个 `gen.shot` 复合节点 + 一个审核节点，
 * 串联至 `proc.concat` 汇总成片。画布标注来源剧本与生产配置。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type { CanvasEdge, CanvasNode, Shot, WorkflowGraph } from '../../domain/types.js';
import { newGraphRecord } from '../dag/dag.js';
import { ensureProfile, findProfile } from '../director/productionProfile.js';
import { resolveScriptBudget } from '../director/productionProfile.js';
import { normalizeShot } from '../director/shotCompat.js';
import type { ProductionProfile, Script } from '../../domain/types.js';

export interface FromScriptOptions {
  projectId: string;
  scriptId: string;
  profile?: ProductionProfile | null;
  shotIds?: string[];
  layout?: 'column' | 'grid';
  withReview?: boolean;
  name?: string;
}

export interface FromScriptResult {
  graph: WorkflowGraph;
  shotCount: number;
  nodeCount: number;
  warnings: string[];
}

const NODE_W = 280;
const NODE_H = 120;
const COL_GAP = 80;
const ROW_GAP = 60;

/**
 * 依据剧本分镜生成画布。
 * - 每个镜头 → 1 个 `gen.shot` 节点（首帧/尾帧/视频由节点内部编排）
 * - 可选 1 个 `review.approve` 节点做人工审核门
 * - 末尾 1 个 `proc.concat` 节点汇总所有镜头视频
 */
export function createGraphFromScript(opts: FromScriptOptions): FromScriptResult {
  const script = col<Script>('scripts').get(opts.scriptId);
  if (!script) throw new Error('剧本不存在');
  const profile = opts.profile
    ?? (findProfile(opts.projectId, opts.scriptId) ?? ensureProfile(opts.projectId, opts.scriptId));

  const sceneIdsOfScript = new Set(
    col('story_scenes').all()
      .filter((ss: { script_id: string }) => ss.script_id === opts.scriptId)
      .map((ss: { id: string }) => ss.id),
  );
  const allShots = col<Shot>('shots')
    .find((s) => s.project_id === opts.projectId && sceneIdsOfScript.has(s.story_scene_id))
    .sort((a, b) => a.order_no - b.order_no);
  const shots = (opts.shotIds?.length
    ? allShots.filter((s) => opts.shotIds!.includes(s.id))
    : allShots).map((s) => normalizeShot(s));

  if (!shots.length) throw new Error('该剧本还没有分镜，无法生成画布');

  const { budget, resolved } = resolveScriptBudget(profile, []);
  const warnings = [...resolved.warnings];
  if (budget.totalShotCount > 0 && shots.length !== budget.totalShotCount) {
    warnings.push(`画布按现有 ${shots.length} 个镜头生成（生产配置预算为 ${budget.totalShotCount} 个）`);
  }

  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  const grid = opts.layout === 'grid';
  const columns = grid ? Math.max(1, Math.ceil(Math.sqrt(shots.length))) : 1;

  shots.forEach((shot, i) => {
    const colIndex = grid ? i % columns : 0;
    const rowIndex = grid ? Math.floor(i / columns) : i;
    const x = colIndex * (NODE_W + COL_GAP);
    const y = rowIndex * (NODE_H + ROW_GAP);
    const nodeId = `n_shot_${i + 1}`;
    nodes.push({
      id: nodeId,
      node_type: 'gen.shot',
      label: `${String(i + 1).padStart(2, '0')} ${shot.title ?? '镜头'}（${(shot.duration_frames / (shot.fps || 24)).toFixed(1)}s）`,
      position: { x, y },
      config: {
        shot_id: shot.id,
        frame_mode: profile.frame_mode,
        video_mode: profile.video_mode,
        duration_sec: shot.duration_frames / (shot.fps || 24),
      },
    });
  });

  // 审核节点（可选）
  const withReview = opts.withReview !== false;
  let concatId = 'n_concat';
  if (withReview) {
    nodes.push({
      id: 'n_review',
      node_type: 'review.approve',
      label: '人工审核',
      position: { x: grid ? columns * (NODE_W + COL_GAP) : 0, y: (grid ? 0 : shots.length * (NODE_H + ROW_GAP)) },
      config: { note: '请检查每个镜头的首尾帧与视频后继续' },
    });
    concatId = 'n_concat';
  }

  // 汇总节点
  nodes.push({
    id: concatId,
    node_type: 'proc.concat',
    label: '拼接成片',
    position: {
      x: grid ? columns * (NODE_W + COL_GAP) + (withReview ? NODE_W + COL_GAP : 0) : (withReview ? NODE_W + COL_GAP : 0),
      y: grid ? 0 : (shots.length + (withReview ? 1 : 0)) * (NODE_H + ROW_GAP),
    },
    config: { title: `${script.title} 成片` },
  });

  // 连线：镜头 -> (审核) -> 拼接
  shots.forEach((_, i) => {
    const src = `n_shot_${i + 1}`;
    if (withReview) {
      edges.push({ id: `e_${src}_review`, source: src, source_port: 'video', target: 'n_review', target_port: 'video' });
    } else {
      edges.push({ id: `e_${src}_concat`, source: src, source_port: 'video', target: concatId, target_port: 'video' });
    }
  });
  if (withReview) {
    edges.push({ id: 'e_review_concat', source: 'n_review', source_port: 'video', target: concatId, target_port: 'video' });
  }

  const graph = newGraphRecord(
    opts.projectId,
    opts.name ?? `${script.title} · 按分镜生成`,
    nodes,
    edges,
  );
  const stored = col<WorkflowGraph>('workflow_graphs').insert({
    ...graph,
    created_at: nowIso(),
    updated_at: nowIso(),
    graph_json: { ...graph.graph_json, source: { type: 'script', script_id: opts.scriptId, profile_id: profile.id } },
  } as WorkflowGraph);

  return {
    graph: stored,
    shotCount: shots.length,
    nodeCount: nodes.length,
    warnings,
  };
}
