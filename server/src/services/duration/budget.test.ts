import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GAP_THRESHOLD,
  framesToSeconds,
  materializeShotDurations,
  resolveBudget,
  resolveEffectiveLimits,
  secondsToFrames,
  splitDuration,
} from './budget.js';

const SCENES = [
  { id: 's1', title: '第一场' },
  { id: 's2', title: '第二场' },
  { id: 's3', title: '第三场' },
];

test('目标 60s / 平均 4s / 上限 10s -> 15 个镜头', () => {
  const b = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1 },
    SCENES,
  );
  assert.equal(b.totalShotCount, 15);
  assert.equal(b.perScene.length, 3);
  // 均分 -> 每场 20s / 5 个镜头 = 4s
  assert.equal(b.perScene[0].shotCount, 5);
  assert.equal(b.perScene[0].durationSec, 20);
  assert.equal(b.perScene[0].shotDurationSec, 4);
  assert.ok(b.gapRatio <= GAP_THRESHOLD);
});

test('目标 30s / 平均 5s -> 6 个镜头', () => {
  const b = resolveBudget(
    { targetDurationSec: 30, avgShotDurationSec: 5, maxShotDurationSec: 10, minShotDurationSec: 1 },
    SCENES,
  );
  assert.equal(b.totalShotCount, 6);
});

test('平均镜头时长超过模型上限时收敛到上限', () => {
  const b = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 30, maxShotDurationSec: 10, minShotDurationSec: 1 },
    SCENES,
  );
  assert.equal(b.avgShotDurationSec, 10);
  assert.equal(b.totalShotCount, 6); // ceil(60/10)
});

test('场次权重影响时长分配', () => {
  const b = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 5, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1', weight: 2 }, { id: 's2', weight: 1 }, { id: 's3', weight: 1 }],
  );
  assert.equal(b.perScene[0].durationSec, 30);
  assert.equal(b.perScene[1].durationSec, 15);
  assert.equal(b.perScene[0].shotCount, 6);
  assert.equal(b.perScene[1].shotCount, 3);
});

test('单个场次独占预算时仍满足单镜上限', () => {
  const b = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 'only' }],
  );
  assert.equal(b.totalShotCount, 15);
  assert.ok(b.perScene[0].shotDurationSec <= 10 + 1e-6);
});

test('超限镜头被拆分而非截断（26s -> 3 段）', () => {
  const parts = splitDuration(26, 10, 1);
  assert.ok(parts);
  assert.equal(parts!.length, 3);
  const sum = parts!.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 26) < 0.02);
  for (const p of parts!) assert.ok(p <= 10 + 1e-6);
});

test('物化：LLM 报 99s 的镜头被拆分且不截断', () => {
  const budget = resolveBudget(
    { targetDurationSec: 30, avgShotDurationSec: 5, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  const r = materializeShotDurations({
    budget,
    requested: [99],
    maxShotDurationSec: 10,
    minShotDurationSec: 1,
  });
  assert.ok(r.plans.length >= 3);
  for (const p of r.plans) {
    assert.ok(p.durationSec <= 10 + 1e-6, `时长 ${p.durationSec} 超过上限`);
    assert.ok(p.durationSec >= 1 - 1e-6);
  }
  assert.ok(r.plans.some((p) => p.budgetSource === 'split'));
  assert.ok(Math.abs(r.totalDurationSec - 30) <= 30 * GAP_THRESHOLD + 0.2);
});

test('物化：镜头数对齐到预算（多则合并 / 少则二分）', () => {
  const budget = resolveBudget(
    { targetDurationSec: 40, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  assert.equal(budget.shotCount, 10);

  const tooMany = materializeShotDurations({ budget, requested: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2], maxShotDurationSec: 10, minShotDurationSec: 1 });
  assert.equal(tooMany.plans.length, 10);

  const tooFew = materializeShotDurations({ budget, requested: [10], maxShotDurationSec: 10, minShotDurationSec: 1 });
  assert.equal(tooFew.plans.length, 10);
  for (const p of tooFew.plans) assert.ok(p.durationSec <= 10 + 1e-6);
});

test('物化：总时长对齐到场次预算（偏差 <= 5%）', () => {
  const budget = resolveBudget(
    { targetDurationSec: 24, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  const r = materializeShotDurations({ budget, requested: [3, 3, 3, 3, 3, 3], maxShotDurationSec: 10, minShotDurationSec: 1 });
  assert.ok(Math.abs(r.totalDurationSec - 24) <= 24 * GAP_THRESHOLD + 0.05, `实际 ${r.totalDurationSec}`);
});

test('物化：镜头数恒等于预算（不受 LLM 返回数量影响）', () => {
  const budget = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  assert.equal(budget.shotCount, 15);

  // LLM 给 3 个 / 22 个 / 0 个，产出都必须 15 个
  for (const requested of [[4, 4, 4], Array.from({ length: 22 }, () => 3), []]) {
    const r = materializeShotDurations({ budget, requested, maxShotDurationSec: 10, minShotDurationSec: 1 });
    assert.equal(r.plans.length, 15, `requested=${requested.length} 时产出 ${r.plans.length} 个`);
    for (const p of r.plans) {
      assert.ok(p.durationSec >= 1 - 1e-6);
      assert.ok(p.durationSec <= 10 + 1e-6);
    }
    assert.ok(Math.abs(r.totalDurationSec - 60) <= 0.2, `实际 ${r.totalDurationSec}`);
  }
});

test('物化：上限收紧到 3s 时镜头数与总时长同步变化', () => {
  const budget = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 4, maxShotDurationSec: 3, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  assert.equal(budget.shotCount, 20);
  const r = materializeShotDurations({ budget, requested: [3, 3, 3], maxShotDurationSec: 3, minShotDurationSec: 1 });
  assert.equal(r.plans.length, 20);
  for (const p of r.plans) assert.ok(p.durationSec <= 3 + 1e-6);
  assert.ok(Math.abs(r.totalDurationSec - 60) <= 0.2);
});

test('物化：LLM 报 99s 时标记为拆分来源且时长合规', () => {
  const budget = resolveBudget(
    { targetDurationSec: 30, avgShotDurationSec: 5, maxShotDurationSec: 10, minShotDurationSec: 1 },
    [{ id: 's1' }],
  ).perScene[0];
  const r = materializeShotDurations({ budget, requested: [99], maxShotDurationSec: 10, minShotDurationSec: 1 });
  assert.equal(r.plans.length, 6);
  for (const p of r.plans) {
    assert.ok(p.durationSec <= 10 + 1e-6, `时长 ${p.durationSec} 超过上限`);
    assert.ok(p.durationSec >= 1 - 1e-6);
  }
  assert.ok(r.plans.some((p) => p.budgetSource === 'split'));
  assert.ok(Math.abs(r.totalDurationSec - 30) <= 30 * GAP_THRESHOLD + 0.2);
});

test('模型级硬上限：项目级配置只能收紧', () => {
  const r = resolveEffectiveLimits(
    { max_shot_duration_sec: 25 },
    { max_duration: 10, min_duration: 1 },
  );
  assert.equal(r.effectiveMax, 10);
  assert.equal(r.tightened, true);
  assert.ok(r.warning && r.warning.includes('收紧'));

  const r2 = resolveEffectiveLimits(
    { max_shot_duration_sec: 6 },
    { max_duration: 10, min_duration: 1 },
  );
  assert.equal(r2.effectiveMax, 6);
  assert.equal(r2.tightened, false);
});

test('固定镜头数模式按比例分配到各场次', () => {
  const b = resolveBudget(
    { targetDurationSec: 60, avgShotDurationSec: 4, maxShotDurationSec: 10, minShotDurationSec: 1, shotCountMode: 'fixed', fixedShotCount: 12 },
    SCENES,
  );
  assert.equal(b.totalShotCount, 12);
  assert.equal(b.perScene.reduce((a, x) => a + x.shotCount, 0), 12);
});

test('帧/秒换算', () => {
  assert.equal(secondsToFrames(4, 24), 96);
  assert.equal(framesToSeconds(96, 24), 4);
  assert.equal(secondsToFrames(0.04, 24), 1);
});
