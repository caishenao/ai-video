/**
 * 生产配置与分镜物化服务 —— PRD《时长驱动的分镜生成》FR-B / FR-C / FR-F。
 *
 * 职责：
 * 1. 生产配置的读写与解析（模型硬上限 -> 有效上限）；
 * 2. 依据生产配置 + 剧本场次求解时长预算；
 * 3. 把 LLM 产出的镜头清单按预算物化为落库镜头（超限拆分、时长校正、帧级固化）。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type {
  DirectorPipeline,
  Id,
  ProductionProfile,
  Project,
  Script,
  Shot,
  StoryScene,
} from '../../domain/types.js';
import {
  materializeShotDurations,
  resolveBudget,
  resolveEffectiveLimits,
  secondsToFrames,
  type DurationBudget,
  type SceneBudget,
  type ShotDurationPlan,
} from '../duration/budget.js';
import { routeModel, routeModelForProject, videoFlags, videoLimits } from '../models/registry.js';

// ---------- 生产配置 ----------

export const DEFAULT_PROFILE: Omit<ProductionProfile, keyof import('../../domain/types.js').BaseEntity | 'resolved_json'> = {
  project_id: '',
  script_id: null,
  name: '默认生产配置',
  video_model_id: null,
  text_model_id: null,
  image_model_id: null,
  target_duration_sec: 60,
  avg_shot_duration_sec: 4,
  max_shot_duration_sec: 10,
  min_shot_duration_sec: 1,
  shot_count_mode: 'auto',
  fixed_shot_count: null,
  frame_mode: 'first_last',
  video_mode: 'first_last',
  strategy: 'FIRST_LAST',
  status: 'draft',
};

export function profileStore() {
  return col<ProductionProfile>('production_profiles');
}

export function pipelineStore() {
  return col<DirectorPipeline>('director_pipelines');
}

/** 取项目/剧本的生产配置：剧本级优先，其次项目级 */
export function findProfile(projectId: Id, scriptId?: Id | null): ProductionProfile | undefined {
  const all = profileStore().all().filter((p) => p.project_id === projectId);
  if (scriptId) {
    const scoped = all.find((p) => p.script_id === scriptId);
    if (scoped) return scoped;
  }
  return all.find((p) => !p.script_id);
}

/** 确保存在生产配置（没有则按默认值创建） */
export function ensureProfile(projectId: Id, scriptId?: Id | null): ProductionProfile {
  const hit = findProfile(projectId, scriptId);
  if (hit) return hit;
  return profileStore().insert({
    id: newId('pprof'),
    created_at: nowIso(),
    updated_at: nowIso(),
    ...DEFAULT_PROFILE,
    project_id: projectId,
    script_id: scriptId ?? null,
  } as ProductionProfile);
}

export interface ResolvedProfile {
  profile: ProductionProfile;
  model: ReturnType<typeof routeModel>;
  effectiveMaxShotDurationSec: number;
  effectiveMinShotDurationSec: number;
  avgShotDurationSec: number;
  warnings: string[];
}

/**
 * 解析生产配置：绑定视频模型、套用模型硬上限、计算有效参数。
 * 模型级最大输出时长为硬上限，项目/剧本级只能收紧（决策 Q1）。
 */
export function resolveProfile(profile: ProductionProfile): ResolvedProfile {
  const warnings: string[] = [];
  // 模型路由：生产配置显式绑定 > 项目绑定 > 全局默认
  const model = routeModelForProject('video_gen', profile.project_id, profile.video_model_id ?? undefined);
  const limits = model ? videoLimits(model) : {};
  const flags = model ? videoFlags(model) : {};

  if (!model) {
    warnings.push('没有可用的视频生成模型，请在模型管理中启用 video_gen 能力');
  } else if (!limits.max_duration) {
    warnings.push(`视频模型「${model.display_name}」未登记最大输出时长，无法进行时长规划`);
  }

  const eff = resolveEffectiveLimits(
    {
      max_shot_duration_sec: profile.max_shot_duration_sec,
      target_duration_sec: profile.target_duration_sec,
      avg_shot_duration_sec: profile.avg_shot_duration_sec,
      shot_count_mode: profile.shot_count_mode,
      fixed_shot_count: profile.fixed_shot_count,
    },
    { max_duration: limits.max_duration ?? 10, min_duration: limits.min_duration ?? 1 },
  );
  if (eff.warning) warnings.push(eff.warning);

  // 帧能力与降级（决策 Q5：允许降级但必须标注）
  let frameMode = profile.frame_mode;
  let videoMode = profile.video_mode;
  if (frameMode === 'first_last' && flags.last_frame !== true) {
    warnings.push(`模型「${model?.display_name ?? '未知'}」未启用尾帧引导，尾帧将退化为独立生成（连续性风险：中）`);
  }
  if (videoMode === 'first_last' && flags.last_frame !== true) {
    videoMode = 'i2v';
    warnings.push(`模型「${model?.display_name ?? '未知'}」未启用尾帧引导，视频模式回退为「首帧图生」`);
  }
  if (profile.strategy === 'EXTEND' && flags.duration_extend !== true) {
    warnings.push(`模型「${model?.display_name ?? '未知'}」未启用视频续写，EXTEND 策略不可用`);
  }

  const avgShotDurationSec = Math.min(Math.max(0.5, profile.avg_shot_duration_sec), eff.effectiveMax);

  return {
    profile,
    model,
    effectiveMaxShotDurationSec: eff.effectiveMax,
    effectiveMinShotDurationSec: eff.effectiveMin,
    avgShotDurationSec,
    warnings,
  };
}

/**
 * 成本预估（PRD FR-J6）。
 * 按镜头数 × (首帧候选数 + 尾帧候选数) 次生图 + 镜头数次生视频，
 * 结合各模型的 cost_profile（unit/price）估算。
 */
export function estimateProductionCost(opts: {
  profile: ProductionProfile;
  resolved: ResolvedProfile;
  shotCount: number;
  firstCount?: number;
  lastCount?: number;
}): { total: number; currency: string; breakdown: Array<{ item: string; calls: number; unit_price: number; subtotal: number }> } {
  const { profile, resolved, shotCount } = opts;
  const firstCount = opts.firstCount ?? (profile.frame_mode === 'first_last' ? 2 : 1);
  const lastCount = opts.lastCount ?? (profile.frame_mode === 'first_last' ? 1 : 0);
  const imageModel = routeModelForProject('image_gen', profile.project_id, profile.image_model_id ?? undefined);
  const videoModel = resolved.model;

  const imagePrice = Number(imageModel?.cost_profile?.price ?? 0);
  const videoPrice = Number(videoModel?.cost_profile?.price ?? 0);
  const currency = videoModel?.cost_profile?.currency ?? imageModel?.cost_profile?.currency ?? 'CNY';

  const imageCalls = shotCount * (firstCount + lastCount);
  const videoCalls = profile.video_mode === 't2v' ? shotCount : shotCount;
  const breakdown = [
    { item: `生图（${imageModel?.display_name ?? '未配置'}）`, calls: imageCalls, unit_price: imagePrice, subtotal: imageCalls * imagePrice },
    { item: `生视频（${videoModel?.display_name ?? '未配置'}）`, calls: videoCalls, unit_price: videoPrice, subtotal: videoCalls * videoPrice },
  ];
  const total = breakdown.reduce((a, b) => a + b.subtotal, 0);
  return {
    total: Math.round(total * 100) / 100,
    currency,
    breakdown,
  };
}

/**
 * 模型时长上限变更时，统计受影响的镜头数（PRD FR-A5）。
 * 受影响 = 计划时长已超过新上限的镜头（这些镜头会被能力校验拒绝）。
 */
export function countAffectedShots(maxShotDurationSec: number): { count: number; samples: string[] } {
  const shots = col<Shot>('shots').all();
  const affected = shots.filter((s) => {
    const fps = s.fps || 24;
    const sec = (s.duration_frames ?? 0) / fps;
    return sec > maxShotDurationSec + 1e-6;
  });
  return {
    count: affected.length,
    samples: affected.slice(0, 5).map((s) => `${s.title ?? s.id}（${((s.duration_frames ?? 0) / (s.fps || 24)).toFixed(1)}s）`),
  };
}

/** 依据生产配置 + 场次求解时长预算 */
export function resolveScriptBudget(profile: ProductionProfile, scenes: StoryScene[]): { budget: DurationBudget; resolved: ResolvedProfile } {
  const resolved = resolveProfile(profile);
  const budget = resolveBudget(
    {
      targetDurationSec: profile.target_duration_sec,
      avgShotDurationSec: resolved.avgShotDurationSec,
      maxShotDurationSec: resolved.effectiveMaxShotDurationSec,
      minShotDurationSec: resolved.effectiveMinShotDurationSec,
      shotCountMode: profile.shot_count_mode,
      fixedShotCount: profile.fixed_shot_count ?? undefined,
    },
    scenes.map((s) => ({ id: s.id, title: s.title, weight: sceneWeight(s) })),
  );
  return { budget, resolved };
}

/** 场次权重：LLM 生成时给出的相对篇幅权重（参与时长预算分配，PRD FR-D2） */
function sceneWeight(scene: StoryScene): number | undefined {
  const raw = (scene as unknown as { weight?: number }).weight;
  if (typeof raw === 'number' && raw > 0) return raw;
  const env = scene.environment_state;
  if (typeof env === 'string') {
    const m = /weight\s*[:=]\s*([\d.]+)/i.exec(env);
    if (m) return Number(m[1]);
  }
  return undefined;
}

// ---------- 镜头物化 ----------

export interface MaterializeOptions {
  script: Script;
  scene: StoryScene;
  sceneBudget: SceneBudget;
  /** LLM/人工给出的镜头清单 */
  drafts: Array<{
    title?: string;
    duration?: number;
    shot_size?: string;
    camera_angle?: string;
    camera_move?: string;
    composition?: string;
    subject_action?: string;
    dialogue?: string;
    lighting?: string;
    environment?: string;
    first_frame_prompt?: string;
    last_frame_prompt?: string;
    motion_prompt?: string;
    negative_prompt?: string;
    continuity_type?: string;
  }>;
  profile: ProductionProfile;
  resolved: ResolvedProfile;
  project: Project;
  /** 已有镜头（mode='append' 时接在后面） */
  existing?: Shot[];
}

export interface MaterializeResult {
  created: Shot[];
  warnings: string[];
  totalDurationSec: number;
  gapRatio: number;
}

/**
 * 把镜头清单物化为落库镜头：
 * - 时长以预算为准（不采信 LLM 自报值），超限自动拆分；
 * - 帧数按项目 fps 固化（duration_frames 为唯一真源）；
 * - 记录预算来源与拆分关系。
 */
export function materializeShots(opts: MaterializeOptions): MaterializeResult {
  const warnings: string[] = [];
  const fps = opts.project.fps || 24;
  const existing = opts.existing ?? [];
  const orderBase = existing.length;

  const { plans, totalDurationSec, gapRatio, warnings: mw } = materializeShotDurations({
    budget: opts.sceneBudget,
    requested: opts.drafts.map((d) => Number(d.duration ?? opts.sceneBudget.shotDurationSec)),
    maxShotDurationSec: opts.resolved.effectiveMaxShotDurationSec,
    minShotDurationSec: opts.resolved.effectiveMinShotDurationSec,
  });
  warnings.push(...mw);

  const created: Shot[] = [];
  // 内容映射：把 LLM 草稿按比例映射到预算镜头数（多则合并内容，少则拆分内容）
  const draftsByIndex = new Map<number, MaterializeOptions['drafts'][number]>();
  opts.drafts.forEach((d, i) => draftsByIndex.set(draftsByIndex.size, d));

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    const draft = mergeDraftsForSlot(opts.drafts, i, plans.length);
    const frames = secondsToFrames(plan.durationSec, fps);
    const shot = col<Shot>('shots').insert({
      id: newId('shot'),
      created_at: nowIso(),
      updated_at: nowIso(),
      project_id: opts.script.project_id,
      story_scene_id: opts.scene.id,
      order_no: orderBase + created.length + 1,
      title: draft.title ?? `镜头 ${i + 1}`,
      duration: Math.round((frames / fps) * 100) / 100,
      duration_frames: frames,
      fps,
      status: 'draft',
      shot_language_json: {
        shot_size: draft.shot_size,
        camera_angle: draft.camera_angle,
        camera_move: draft.camera_move,
        composition: draft.composition,
        subject_action: draft.subject_action,
        dialogue: draft.dialogue,
        environment: draft.environment,
        lighting: draft.lighting,
      },
      first_frame_prompt: draft.first_frame_prompt,
      last_frame_prompt: draft.last_frame_prompt,
      motion_prompt: draft.motion_prompt,
      negative_prompt: draft.negative_prompt,
      character_refs: [],
      asset_refs: [],
      continuity_type: normalizeContinuity(draft.continuity_type, i, plan),
      budget_source: plan.budgetSource,
      split_from_shot_id: null,
      split_part: plan.part ?? null,
      split_parts: plan.parts ?? null,
      profile_id: opts.profile.id,
      model_id: opts.resolved.model?.id ?? null,
      first_frame_media_id: null,
      last_frame_media_id: null,
    } as Shot);
    created.push(shot);
  }

  return { created, warnings, totalDurationSec, gapRatio };
}

/**
 * 把草稿列表映射到第 slot 个预算镜头：
 * - 草稿数 > 镜头数：合并相邻草稿（标题/首帧取首个，尾帧/动作取末个，对白拼接）
 * - 草稿数 < 镜头数：复用同一草稿（标题加序号后缀）
 */
function mergeDraftsForSlot(
  drafts: MaterializeOptions['drafts'],
  slot: number,
  slots: number,
): MaterializeOptions['drafts'][number] {
  if (!drafts.length) return {} as MaterializeOptions['drafts'][number];
  if (drafts.length === slots) return drafts[slot];

  if (drafts.length > slots) {
    // 合并：slot 覆盖 [floor(slot*ratio), floor((slot+1)*ratio))
    const ratio = drafts.length / slots;
    const from = Math.floor(slot * ratio);
    const to = Math.max(from + 1, Math.floor((slot + 1) * ratio));
    const group = drafts.slice(from, to);
    const first = group[0];
    const last = group[group.length - 1];
    const dialogues = group.map((g) => g.dialogue).filter(Boolean);
    return {
      ...first,
      title: group.length > 1 ? `${first.title ?? `镜头 ${slot + 1}`}（合并 ${group.length} 段）` : first.title,
      subject_action: group.map((g) => g.subject_action).filter(Boolean).join(' → ') || first.subject_action,
      dialogue: dialogues.length ? dialogues.join(' ') : first.dialogue,
      last_frame_prompt: last.last_frame_prompt ?? first.last_frame_prompt,
      motion_prompt: first.motion_prompt,
    };
  }
  // 拆分：草稿数不足，按比例取用
  const ratio = drafts.length / slots;
  const idx = Math.min(drafts.length - 1, Math.floor(slot * ratio));
  const base = drafts[idx];
  const repeated = Math.ceil(slots / drafts.length);
  const copyIndex = Math.floor(slot / Math.max(1, Math.floor(ratio)));
  return {
    ...base,
    title: `${base.title ?? `镜头 ${slot + 1}`}（${copyIndex + 1}/${repeated}）`,
  };
}

function normalizeContinuity(raw: string | undefined, index: number, plan: ShotDurationPlan): Shot['continuity_type'] {
  const v = (raw ?? '').toUpperCase();
  if (v === 'CUT' || v === 'CONTINUOUS' || v === 'EXTEND' || v === 'MATCH') return v;
  // 拆分出来的片段天然连续
  if (plan.parts && plan.parts > 1 && (plan.part ?? 0) > 0) return 'EXTEND';
  return index === 0 ? 'CUT' : 'CONTINUOUS';
}
