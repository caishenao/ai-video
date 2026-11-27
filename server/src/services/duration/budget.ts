/**
 * 时长预算服务（Duration Budget）—— PRD《时长驱动的分镜生成》FR-C。
 *
 * 职责：
 * 1. 由「目标总时长 T / 平均镜头时长 A / 模型单次上限 L」推导镜头数 N；
 * 2. 把 T 按场次权重分配到场次，再分配到镜头；
 * 3. 服务端强制校正 LLM 产出的镜头时长：超限拆分、过短合并、总量对齐；
 * 4. 产出可解释的偏差与告警，绝不静默截断。
 *
 * 纯函数设计：不依赖 store / 任务系统，便于单元测试与在 LVP / 导演台两处复用。
 */
import type { Id } from '../../domain/types.js';

// ---------- 入参与出参 ----------

export interface DurationBudgetInput {
  /** 目标成片总时长（秒） */
  targetDurationSec: number;
  /** 期望的平均镜头时长（秒） */
  avgShotDurationSec: number;
  /** 单镜头时长上限（秒）—— 已按「模型级硬上限」收紧 */
  maxShotDurationSec: number;
  /** 单镜头时长下限（秒） */
  minShotDurationSec: number;
  /** 分镜数量模式：auto=按预算推导 / fixed=固定数 / manual=手工（沿用已有镜头） */
  shotCountMode?: 'auto' | 'fixed' | 'manual';
  /** fixed 模式下的镜头数 */
  fixedShotCount?: number;
}

export interface SceneBudgetInput {
  id: Id;
  title?: string;
  /** 场次相对权重（缺省均分） */
  weight?: number;
}

export interface SceneBudget {
  sceneId: Id;
  title?: string;
  /** 该场次分配到的时长（秒） */
  durationSec: number;
  /** 该场次应有的镜头数 */
  shotCount: number;
  /** 该场次每个镜头的目标时长（秒） */
  shotDurationSec: number;
}

export interface DurationBudget {
  targetDurationSec: number;
  /** 有效平均镜头时长 = min(A, L) */
  avgShotDurationSec: number;
  maxShotDurationSec: number;
  minShotDurationSec: number;
  /** 全片镜头数 */
  totalShotCount: number;
  /** 各场次预算 */
  perScene: SceneBudget[];
  /** 目标与计划的总时长偏差比（0.05 = 5%） */
  gapRatio: number;
  warnings: string[];
}

export type ShotBudgetSource = 'ai' | 'split' | 'manual';

export interface ShotDurationPlan {
  /** 该镜头（或拆分片段）的时长（秒） */
  durationSec: number;
  /** 时长来源：ai=模型给出 / split=超限拆分 / manual=手工校正 */
  budgetSource: ShotBudgetSource;
  /** 拆分来源：第几个原始镜头 */
  splitFromIndex?: number;
  /** 拆分片段序号（从 0 开始） */
  part?: number;
  /** 拆分片段总数 */
  parts?: number;
}

/** 全片偏差阈值（沿用长视频中心 PRD 的 5%） */
export const GAP_THRESHOLD = 0.05;

// ---------- 核心算法 ----------

/**
 * 求解时长预算。
 * - 有效平均镜头时长 A_eff = min(A, L)，保证单镜头不超过模型上限；
 * - 全片镜头数 N = max(1, ceil(T / A_eff))；
 * - 场次按权重分配时长，每场次镜头数 N_i = max(1, ceil(T_i / A_eff))。
 */
export function resolveBudget(input: DurationBudgetInput, scenes: SceneBudgetInput[]): DurationBudget {
  const warnings: string[] = [];
  const target = Math.max(0, input.targetDurationSec);
  const max = Math.max(0.1, input.maxShotDurationSec);
  const min = Math.max(0.1, Math.min(input.minShotDurationSec, max));
  if (min > max) warnings.push(`最小镜头时长(${min}s) 大于上限(${max}s)，已收敛为上限`);

  const avgEff = Math.min(Math.max(0.1, input.avgShotDurationSec), max);

  if (!scenes.length) {
    const total = input.shotCountMode === 'fixed' && input.fixedShotCount
      ? Math.max(1, input.fixedShotCount)
      : Math.max(1, Math.ceil(target / avgEff));
    return {
      targetDurationSec: target,
      avgShotDurationSec: avgEff,
      maxShotDurationSec: max,
      minShotDurationSec: min,
      totalShotCount: total,
      perScene: [],
      gapRatio: 0,
      warnings,
    };
  }

  // 场次权重（缺省均分）
  const weights = scenes.map((s) => (typeof s.weight === 'number' && s.weight > 0 ? s.weight : 1));
  const sumWeight = weights.reduce((a, b) => a + b, 0) || 1;

  const perScene: SceneBudget[] = scenes.map((s, i) => {
    const durationSec = (target * weights[i]) / sumWeight;
    let shotCount = Math.max(1, Math.ceil(durationSec / avgEff));
    // 即便均分后单镜仍可能超限（权重极不均），再兜底一次
    shotCount = Math.max(shotCount, Math.ceil(durationSec / max));
    // 单镜低于下限时减少镜头数
    while (shotCount > 1 && durationSec / shotCount < min) shotCount -= 1;
    return {
      sceneId: s.id,
      title: s.title,
      durationSec: Math.round(durationSec * 100) / 100,
      shotCount,
      shotDurationSec: Math.round((durationSec / shotCount) * 100) / 100,
    };
  });

  let totalShotCount = perScene.reduce((a, x) => a + x.shotCount, 0);

  // fixed 模式：按比例调整各场次镜头数，使总数等于固定值
  if (input.shotCountMode === 'fixed' && input.fixedShotCount && input.fixedShotCount > 0) {
    const want = Math.max(1, input.fixedShotCount);
    const scale = want / totalShotCount;
    let assigned = 0;
    perScene.forEach((b, i) => {
      const n = i === perScene.length - 1
        ? Math.max(1, want - assigned)
        : Math.max(1, Math.round(b.shotCount * scale));
      assigned += n;
      b.shotCount = n;
      b.shotDurationSec = Math.round((b.durationSec / n) * 100) / 100;
    });
    totalShotCount = perScene.reduce((a, x) => a + x.shotCount, 0);
  }

  const plannedTotal = perScene.reduce((a, x) => a + x.durationSec, 0);
  const gapRatio = target > 0 ? Math.abs(plannedTotal - target) / target : 0;
  if (gapRatio > GAP_THRESHOLD) {
    warnings.push(
      `计划时长 ${plannedTotal.toFixed(1)}s 与目标 ${target.toFixed(1)}s 偏差 ${(gapRatio * 100).toFixed(1)}%（阈值 ${(GAP_THRESHOLD * 100).toFixed(0)}%）`,
    );
  }
  if (input.shotCountMode === 'fixed' && input.fixedShotCount && input.fixedShotCount > 0) {
    warnings.push(`固定镜头数模式：实际分配 ${totalShotCount} 个镜头（目标 ${input.fixedShotCount}）`);
  }

  return {
    targetDurationSec: target,
    avgShotDurationSec: Math.round(avgEff * 100) / 100,
    maxShotDurationSec: max,
    minShotDurationSec: min,
    totalShotCount,
    perScene,
    gapRatio: Math.round(gapRatio * 1000) / 1000,
    warnings,
  };
}

/**
 * 把一个超限镜头拆分为若干段（均分，末段吸收余数），每段 ≤ max 且 ≥ min。
 * 返回 null 表示无需拆分。
 */
export function splitDuration(durationSec: number, max: number, min: number): number[] | null {
  if (durationSec <= max + 1e-6) return null;
  const k = Math.ceil(durationSec / max);
  const each = durationSec / k;
  if (each < min - 1e-6) {
    // 均分后仍低于下限时，减少段数（由调用方再夹一次）
    const k2 = Math.max(1, Math.floor(durationSec / min));
    if (k2 < k) return splitDuration(durationSec, durationSec / k2, min);
  }
  const out: number[] = [];
  let acc = 0;
  for (let i = 0; i < k; i++) {
    const v = i === k - 1 ? Math.round((durationSec - acc) * 100) / 100 : Math.round(each * 100) / 100;
    out.push(v);
    acc += v;
  }
  return out;
}

/**
 * 依据预算物化镜头时长方案。
 *
 * 关键设计：**数量与时长由预算决定，内容由 LLM 提供**。
 * - 目标数量 = budget.shotCount（恒定产出该数量，不受 LLM 返回数量影响）
 * - 每镜时长 = budget.durationSec / shotCount（夹在 [min, max]），余数按 0.1s 步长分配
 * - LLM 报的超限时长只用于标注来源（'split'）与提示拆分意图，实际时长仍以预算为准
 *   —— 这保证「不采信模型自报时长」（FR-F5）
 */
export function materializeShotDurations(opts: {
  /** 场次预算 */
  budget: SceneBudget;
  /** LLM/人工给出的各镜头时长（秒），长度可与目标镜头数不同 */
  requested: number[];
  maxShotDurationSec: number;
  minShotDurationSec: number;
}): { plans: ShotDurationPlan[]; totalDurationSec: number; gapRatio: number; warnings: string[] } {
  const warnings: string[] = [];
  const max = Math.max(0.1, opts.maxShotDurationSec);
  const min = Math.max(0.1, Math.min(opts.minShotDurationSec, max));
  const targetCount = Math.max(1, opts.budget.shotCount);
  const targetTotal = opts.budget.durationSec;

  // 1) 目标时长：均分后夹到 [min, max]
  let per = targetTotal / targetCount;
  if (per > max) {
    // 理论不会发生（预算已保证 ceil(T/max)），仍做保护
    warnings.push(`单镜均分时长 ${per.toFixed(2)}s 超过上限 ${max}s，已按上限截断分配`);
    per = max;
  }
  if (per < min) {
    warnings.push(`单镜均分时长 ${per.toFixed(2)}s 低于下限 ${min}s，已按下限分配（总时长可能大于预算）`);
    per = min;
  }

  // 2) 分配时长：余数按 0.1s 步长补给靠后的镜头
  const step = 0.1;
  const baseUnits = Math.floor(per / step + 1e-9);
  let leftoverUnits = Math.round((targetTotal - baseUnits * step * targetCount) / step);
  const plans: ShotDurationPlan[] = [];
  for (let i = 0; i < targetCount; i++) {
    let units = baseUnits;
    if (leftoverUnits > 0 && i >= targetCount - Math.ceil(leftoverUnits)) units += 1;
    else if (leftoverUnits < 0 && i < Math.ceil(-leftoverUnits)) units -= 1;
    let d = Math.round(units * step * 100) / 100;
    if (d < min) d = min;
    if (d > max) d = max;
    // 来源标注：LLM 报过超限 → 该镜头视为拆分产物
    const requestedFor = opts.requested[i] ?? opts.requested[opts.requested.length - 1];
    const wasOver = typeof requestedFor === 'number' && requestedFor > max + 1e-6;
    plans.push({
      durationSec: d,
      budgetSource: wasOver ? 'split' : 'ai',
      splitFromIndex: i,
      part: wasOver ? 0 : undefined,
      parts: wasOver ? Math.max(2, Math.ceil(requestedFor / max)) : undefined,
    });
  }

  // 3) 总量校验
  let total = plans.reduce((a, p) => a + p.durationSec, 0);
  const gapRatio = targetTotal > 0 ? Math.abs(total - targetTotal) / targetTotal : 0;
  if (gapRatio > GAP_THRESHOLD) {
    warnings.push(`该场次实际时长 ${total.toFixed(1)}s 与预算 ${targetTotal.toFixed(1)}s 偏差 ${(gapRatio * 100).toFixed(1)}%`);
  }
  if (opts.requested.length && opts.requested.length !== targetCount) {
    warnings.push(`模型给出 ${opts.requested.length} 个镜头，预算为 ${targetCount} 个：已按预算重排（内容自动合并/拆分）`);
  }

  return { plans, totalDurationSec: Math.round(total * 100) / 100, gapRatio: Math.round(gapRatio * 1000) / 1000, warnings };
}

/** 秒 → 帧（按项目 fps 固化） */
export function secondsToFrames(seconds: number, fps: number): number {
  return Math.max(1, Math.round(seconds * fps));
}

/** 帧 → 秒 */
export function framesToSeconds(frames: number, fps: number): number {
  return fps > 0 ? Math.round((frames / fps) * 100) / 100 : 0;
}

/**
 * 生产配置 → 预算入参（模型上限为硬上限，项目级只能收紧）。
 * 返回的 maxShotDurationSec 必然 ≤ 模型上限。
 */
export function resolveEffectiveLimits(profile: {
  max_shot_duration_sec?: number | null;
  target_duration_sec?: number | null;
  avg_shot_duration_sec?: number | null;
  shot_count_mode?: 'auto' | 'fixed' | 'manual' | null;
  fixed_shot_count?: number | null;
}, modelLimits: { max_duration?: number; min_duration?: number }): {
  effectiveMax: number;
  effectiveMin: number;
  tightened: boolean;
  warning?: string;
} {
  const modelMax = modelLimits.max_duration ?? 10;
  const modelMin = modelLimits.min_duration ?? 1;
  const wantMax = profile.max_shot_duration_sec ?? modelMax;
  const effectiveMax = Math.max(modelMin, Math.min(wantMax, modelMax));
  const effectiveMin = Math.max(0.1, Math.min(modelMin, effectiveMax));
  const tightened = effectiveMax < wantMax;
  return {
    effectiveMax,
    effectiveMin,
    tightened,
    warning: tightened
      ? `配置的最大单镜头时长 ${wantMax}s 超过模型硬上限 ${modelMax}s，已收紧为 ${effectiveMax}s`
      : undefined,
  };
}
