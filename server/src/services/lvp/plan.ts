/**
 * 长视频制作计划服务 —— PRD §5.1/5.2/5.5。
 * 目标时长 ≠ 单次生成时长；计划镜头时长之和应接近目标时长；
 * 计划确认后锁定 Plan Version；镜头拆分/合并/删除生成新内容但不删历史生成结果。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { resolveLLM, routeModel } from '../models/registry.js';
import { defaultWorkspaceId } from '../media/mediaService.js';
import { hashString } from '../media/png.js';
import { GAP_THRESHOLD, resolveBudget } from '../duration/budget.js';
import type {
  LongVideoProject, OrchestrationJob, VideoEpisode, VideoGeneration, VideoPlanVersion, VideoSceneUnit,
  VideoShot, VideoShotAssetRef, VideoShotStateSnapshot, LvpShotStatus,
} from '../../domain/lvp.js';
import type { Character, CharacterVersion } from '../../domain/types.js';

export function resolutionSize(res: string, aspect: string): { width: number; height: number } {
  const base = res === '4K' ? 2160 : res === '720p' ? 720 : 1080;
  if (aspect === '9:16') return { width: Math.round((base * 9) / 16 / 2) * 2, height: base };
  if (aspect === '1:1') return { width: base, height: base };
  return { width: Math.round((base * 16) / 9 / 2) * 2, height: base };
}

export function getProject(projectId: string): LongVideoProject {
  const p = col<LongVideoProject>('long_video_projects').get(projectId);
  if (!p) throw new Error(`长视频项目不存在: ${projectId}`);
  return p;
}

export function getActivePlan(projectId: string): VideoPlanVersion {
  const project = getProject(projectId);
  const version = project.active_plan_version_id
    ? col<VideoPlanVersion>('video_plan_versions').get(project.active_plan_version_id)
    : undefined;
  if (!version) throw new Error('项目还没有已确认的制作计划');
  return version;
}

export function shotsOfPlan(planVersionId: string): VideoShot[] {
  return col<VideoShot>('video_shots')
    .find((s) => s.plan_version_id === planVersionId)
    .sort((a, b) => a.order_no - b.order_no);
}

export function plannedDurationOf(planVersionId: string): number {
  return shotsOfPlan(planVersionId).reduce((sum, s) => sum + s.planned_duration_frames, 0);
}

// ==================== 计划生成 ====================

interface MockPlanShot {
  shot_type: string;
  angle: string;
  move: string;
  action: string;
  dialogue_text?: string;
  dialogue_character?: string;
  duration_seconds: number;
  continuity: 'CUT' | 'CONTINUOUS';
}

interface MockPlanShape {
  synopsis: string;
  genres: string[];
  episode_title: string;
  scene_units: Array<{
    title: string;
    environment: string;
    time_of_day: string;
    lighting: string;
    shots: MockPlanShot[];
  }>;
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mockPlan(brief: string, targetSec: number): MockPlanShape {
  const rnd = mulberry(hashString(brief + targetSec));

  const scenes = [
    { title: '开场：夜市入口', environment: '夜市街道', time_of_day: '夜晚', lighting: '霓虹灯光，冷暖对比' },
    { title: '中段：摊位之间', environment: '夜市摊位', time_of_day: '夜晚', lighting: '摊位暖光，人群剪影' },
    { title: '结尾：招牌灯下', environment: '灯箱招牌前', time_of_day: '黎明前', lighting: '招牌主光，深蓝环境' },
  ];
  // 场次权重（相对篇幅）：供共享预算服务分配时长
  const sceneWeights = [0.34, 0.36, 0.30];
  // 时长分配统一走共享预算服务（PRD §13.1：LVP 与导演台共用同一套算法）
  const budget = resolveBudget(
    {
      targetDurationSec: targetSec,
      avgShotDurationSec: 6,
      maxShotDurationSec: 10,
      minShotDurationSec: 2,
    },
    scenes.map((sc, i) => ({ id: `su_${i}`, title: sc.title, weight: sceneWeights[i] })),
  );
  const shotCount = budget.totalShotCount;
  const sizes = ['远景', '全景', '中景', '近景', '特写'];
  const moves = ['缓推', '横移', '手持跟拍', '固定', '摇镜'];
  const beats = [
    '主角穿行人群，环顾霓虹招牌',
    '摊位蒸汽升起，主角驻足观察',
    '主角与摊主交谈，递过物件',
    '特写手中物件的细节与反光',
    '主角抬头望向高处的招牌',
    '招牌灯光闪烁，主角表情变化',
    '主角快步穿过巷口，回望',
    '黎明前的街道渐暗，主角停步',
  ];
  // 按比例分配镜头时长，总和≈目标
  // 每镜时长：按各场次的预算镜头数与场次时长推导（共享预算服务已保证单镜 ≤ 10s）
  const durations: number[] = [];
  for (const sb of budget.perScene) {
    const per = sb.durationSec / sb.shotCount;
    for (let k = 0; k < sb.shotCount; k++) durations.push(Math.max(2, Math.min(10, Math.round(per))));
  }
  // 余数补给最后一个镜头，保证总时长贴合目标
  if (durations.length) {
    const diff = targetSec - durations.reduce((a, b) => a + b, 0);
    durations[durations.length - 1] = Math.max(2, Math.min(10, durations[durations.length - 1] + diff));
  }
  let shotIdx = 0;
  const scene_units = scenes.map((sc, si) => {
    // 镜头数来自共享预算服务（按场次权重分配），保证与导演台一致
    const count = budget.perScene[si]?.shotCount ?? Math.max(1, shotCount - shotIdx);
    const shots: MockPlanShot[] = [];
    for (let k = 0; k < count && shotIdx < shotCount; k++, shotIdx++) {
      const dur = durations[shotIdx];
      const isDialogue = dur >= 3 && shotIdx % 3 === 1;
      shots.push({
        shot_type: sizes[Math.min(4, Math.floor((shotIdx / shotCount) * 5))],
        angle: rnd() > 0.6 ? '仰拍' : '平拍',
        move: moves[Math.floor(rnd() * moves.length)],
        action: beats[shotIdx % beats.length],
        dialogue_text: isDialogue ? (shotIdx % 2 ? '这盏灯，今晚必须亮起来。' : '放心，黎明前我一定修好它。') : undefined,
        dialogue_character: isDialogue ? (shotIdx % 2 ? '小蓝' : '摊主老陈') : undefined,
        duration_seconds: dur,
        continuity: k > 0 && rnd() > 0.55 ? 'CONTINUOUS' : 'CUT',
      });
    }
    return { ...sc, shots };
  });
  return {
    synopsis: `《${brief.slice(0, 8) || '霓虹之下'}》：${brief.slice(0, 60)}。全片约 ${targetSec} 秒，${shotCount} 个镜头，三段式结构（进入-推进-收束），主线围绕一盏灯箱招牌的承诺展开。`,
    genres: ['都市', '轻奇幻'],
    episode_title: '正片',
    scene_units,
  };
}

/** 生成结构化制作计划（LLM 或 Mock），写入新 PlanVersion */
export async function generatePlan(project: LongVideoProject, brief: string, options: { character_ids: string[]; scene_ids: string[]; asset_ids: string[] }): Promise<VideoPlanVersion> {
  const targetSec = Math.round(project.target_duration_frames / project.fps);
  const { adapter, model } = await resolveLLM();
  let parsed: MockPlanShape;
  if (adapter.kind === 'openai_compatible') {
    const system = `你是长视频制片人。输出 LVP_PLAN_SCHEMA JSON：{"synopsis","genres":[],"episode_title","scene_units":[{"title","environment","time_of_day","lighting","shots":[{"shot_type","angle","move","action","dialogue_text","dialogue_character","duration_seconds","continuity"}]}]}。
规则：所有 shots 的 duration_seconds 之和必须≈${targetSec} 秒（可±5%）；每个 shot 2-10 秒；continuity 取 CUT 或 CONTINUOUS；对白可选。只输出 JSON。`;
    const user = `创意简报：${brief}\n目标时长：${targetSec} 秒\n画幅：${project.aspect_ratio} ${project.resolution} @${project.fps}fps\n风格：${project.style_guide ?? ''}`;
    parsed = await adapter.chatJSON<MockPlanShape>(system, user);
  } else {
    parsed = mockPlan(brief, targetSec);
  }
  if (!parsed?.scene_units?.length) throw new Error('计划生成结果缺少 scene_units');

  // 创建新版本（旧版本 superseded）
  const prev = col<VideoPlanVersion>('video_plan_versions').find((v) => v.project_id === project.id);
  const maxV = prev.reduce((m, v) => Math.max(m, v.version_no), 0);
  for (const v of prev.filter((x) => x.status !== 'superseded')) {
    col<VideoPlanVersion>('video_plan_versions').update(v.id, { status: 'superseded' });
  }
  const plan = col<VideoPlanVersion>('video_plan_versions').insert({
    id: newId('plnv'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: project.id,
    version_no: maxV + 1,
    target_duration_frames: project.target_duration_frames,
    planned_duration_frames: 0,
    plan_json: {
      synopsis: parsed.synopsis ?? '',
      genres: parsed.genres ?? [],
      character_ids: options.character_ids,
      scene_ids: options.scene_ids,
      asset_ids: options.asset_ids,
      notes: adapter.kind === 'mock' ? 'Mock 结构化计划（可配置真实 LLM 后重新生成）' : undefined,
    },
    status: 'draft',
  } satisfies VideoPlanVersion);

  // Episode
  col<VideoEpisode>('video_episodes').insert({
    id: newId('vep'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: project.id,
    plan_version_id: plan.id,
    title: parsed.episode_title ?? '正片',
    order_no: 1,
    planned_duration_frames: 0,
    outline: parsed.synopsis,
  });

  // SceneUnits + Shots + 资产引用 + 状态快照
  let planned = 0;
  let orderNo = 0;
  const characters = col<Character>('characters').all();
  for (const [si, su] of parsed.scene_units.entries()) {
    const sceneUnit = col<VideoSceneUnit>('video_scene_units').insert({
      id: newId('vsu'),
      created_at: nowIso(),
      updated_at: nowIso(),
      project_id: project.id,
      plan_version_id: plan.id,
      episode_id: col<VideoEpisode>('video_episodes').find((e) => e.plan_version_id === plan.id)[0]?.id ?? null,
      scene_id: options.scene_ids[si % Math.max(1, options.scene_ids.length)] ?? null,
      title: su.title ?? `场景 ${si + 1}`,
      order_no: si + 1,
      planned_duration_frames: 0,
      environment_state_json: { time_of_day: su.time_of_day, lighting: su.lighting },
    });
    let suDur = 0;
    for (const s of su.shots ?? []) {
      orderNo += 1;
      const frames = Math.round((s.duration_seconds ?? 4) * project.fps);
      suDur += frames;
      planned += frames;
      const shot = col<VideoShot>('video_shots').insert({
        id: newId('vshot'),
        created_at: nowIso(),
        updated_at: nowIso(),
        project_id: project.id,
        plan_version_id: plan.id,
        scene_unit_id: sceneUnit.id,
        shot_code: `S${String(orderNo).padStart(3, '0')}`,
        order_no: orderNo,
        planned_duration_frames: frames,
        shot_type: s.shot_type ?? '中景',
        camera_plan_json: { angle: s.angle, move: s.move },
        action_prompt: s.action ?? '',
        dialogue_json: s.dialogue_text
          ? { text: s.dialogue_text, character_id: matchCharacter(s.dialogue_character, characters, options.character_ids), emotion: '自然' }
          : null,
        continuity_type: (s.continuity === 'CONTINUOUS' ? 'CONTINUOUS' : 'CUT'),
        continuity_note: s.continuity === 'CONTINUOUS' ? '连续动作：承接上一镜头动作与机位方向' : undefined,
        status: 'DRAFT',
      } satisfies VideoShot);
      bindShotAssets(shot, options, characters);
    }
    col<VideoSceneUnit>('video_scene_units').update(sceneUnit.id, { planned_duration_frames: suDur });
  }
  col<VideoPlanVersion>('video_plan_versions').update(plan.id, { planned_duration_frames: planned });
  col<VideoEpisode>('video_episodes').find((e) => e.plan_version_id === plan.id).forEach((e) => {
    col<VideoEpisode>('video_episodes').update(e.id, { planned_duration_frames: planned });
  });
  col<LongVideoProject>('long_video_projects').update(project.id, { brief, active_plan_version_id: plan.id, status: project.status === 'PLANNED' || project.status === 'GENERATING' ? project.status : 'DRAFT' });
  void model;
  return col<VideoPlanVersion>('video_plan_versions').get(plan.id)!;
}

function matchCharacter(name: string | undefined, characters: Character[], allowed: string[]): string | undefined {
  if (!name) return undefined;
  const byName = characters.find((c) => c.name === name && allowed.includes(c.id));
  return byName?.id ?? allowed[0];
}

/** 绑定角色（Identity 版本）与资产（活跃版本）——引用而非复制 */
function bindShotAssets(shot: VideoShot, options: { character_ids: string[]; asset_ids: string[] }, characters: Character[]): void {
  const refs: Array<Omit<VideoShotAssetRef, keyof import('../../domain/types.js').BaseEntity | 'shot_id'>> = [];
  for (const cid of options.character_ids) {
    const character = characters.find((c) => c.id === cid);
    const activeVersion = character?.active_version_id
      ? col<CharacterVersion>('character_versions').get(character.active_version_id)
      : col<CharacterVersion>('character_versions').find((v) => v.character_id === cid).at(-1);
    refs.push({ asset_type: 'character', asset_id: cid, asset_version_id: activeVersion?.id ?? null, role: '出场角色', required_flag: true });
  }
  for (const aid of options.asset_ids) {
    const asset = col('assets').get(aid);
    refs.push({ asset_type: 'prop', asset_id: aid, asset_version_id: asset?.active_version_id ?? null, role: '画面资产', required_flag: false });
  }
  for (const r of refs) {
    col<VideoShotAssetRef>('video_shot_asset_refs').insert({
      id: newId('vsar'),
      created_at: nowIso(),
      updated_at: nowIso(),
      shot_id: shot.id,
      ...r,
    } as VideoShotAssetRef);
  }
}

// ==================== 校验 / 确认 ====================

export interface PlanValidation {
  valid: boolean;
  issues: Array<{ level: 'error' | 'warn'; code: string; message: string }>;
  stats: { target_seconds: number; planned_seconds: number; gap_seconds: number; gap_ratio: number; shots: number; cost_estimate_cny: number };
}

const GAP_THRESHOLD_LOCAL = GAP_THRESHOLD; // 复用共享预算服务的偏差阈值（PRD §13.1）

export function validatePlan(projectId: string, versionId: string): PlanValidation {
  const project = getProject(projectId);
  const plan = col<VideoPlanVersion>('video_plan_versions').get(versionId);
  if (!plan || plan.project_id !== projectId) throw new Error('计划版本不存在');
  const shots = shotsOfPlan(versionId);
  const issues: PlanValidation['issues'] = [];
  const planned = shots.reduce((s, x) => s + x.planned_duration_frames, 0);
  const target = project.target_duration_frames;
  const gap = planned - target;
  const gapRatio = target > 0 ? Math.abs(gap) / target : 0;
  if (shots.length === 0) issues.push({ level: 'error', code: 'EMPTY_PLAN', message: '计划没有任何镜头' });
  if (gapRatio > GAP_THRESHOLD_LOCAL) {
    issues.push({
      level: 'error',
      code: 'DURATION_GAP',
      message: `计划时长 ${fmtSec(planned, project.fps)}s 与目标 ${fmtSec(target, project.fps)}s 相差 ${Math.abs(gap / project.fps).toFixed(1)}s（${(gapRatio * 100).toFixed(1)}% > 阈值 ${(GAP_THRESHOLD_LOCAL * 100).toFixed(0)}%），需调整镜头时长或增删镜头`,
    });
  }
  for (const shot of shots) {
    if (!shot.action_prompt?.trim()) issues.push({ level: 'warn', code: 'MISSING_ACTION', message: `${shot.shot_code} 缺少动作描述` });
    if (shot.planned_duration_frames < project.fps * 2) issues.push({ level: 'warn', code: 'TOO_SHORT', message: `${shot.shot_code} 时长不足 2 秒` });
    const dialogue = shot.dialogue_json?.text;
    if (dialogue) {
      const speechSec = dialogue.length * 0.18; // 中文语速估算
      const shotSec = shot.planned_duration_frames / project.fps;
      if (speechSec > shotSec * 0.92) {
        issues.push({ level: 'warn', code: 'DIALOGUE_OVERFLOW', message: `${shot.shot_code} 对白预计 ${speechSec.toFixed(1)}s 超过镜头时长 ${shotSec.toFixed(1)}s` });
      }
    }
  }
  // 模型能力检查：视频生成模型可用
  const videoModel = routeModel('video_gen');
  if (!videoModel) issues.push({ level: 'error', code: 'NO_VIDEO_MODEL', message: '没有可用的视频生成模型（模型管理中启用）' });
  const maxDur = (videoModel?.limits as { max_duration?: number } | undefined)?.max_duration;
  if (maxDur) {
    for (const shot of shots) {
      const sec = shot.planned_duration_frames / project.fps;
      if (sec > maxDur) {
        issues.push({ level: 'error', code: 'SHOT_EXCEEDS_MODEL_LIMIT', message: `${shot.shot_code} 计划 ${sec.toFixed(1)}s 超过模型单次时长上限 ${maxDur}s：请拆分镜头或分段生成` });
      }
    }
  }
  // 角色引用完整性
  const characterIds = new Set(plan.plan_json.character_ids);
  for (const shot of shots) {
    const refs = col<VideoShotAssetRef>('video_shot_asset_refs').find((r) => r.shot_id === shot.id);
    for (const r of refs.filter((x) => x.required_flag && x.asset_type === 'character')) {
      if (!characterIds.has(r.asset_id)) issues.push({ level: 'warn', code: 'REF_NOT_SELECTED', message: `${shot.shot_code} 引用的角色未在项目绑定列表中` });
    }
  }
  const cost = estimateCost(project, shots);
  if (project.budget_limit_cny && cost > project.budget_limit_cny) {
    issues.push({ level: 'error', code: 'BUDGET_EXCEEDED', message: `预计成本 ¥${cost.toFixed(2)} 超过项目上限 ¥${project.budget_limit_cny}` });
  }
  col<VideoPlanVersion>('video_plan_versions').update(versionId, { status: issues.every((i) => i.level !== 'error') ? 'validated' : plan.status });
  return {
    valid: issues.every((i) => i.level !== 'error'),
    issues,
    stats: {
      target_seconds: Math.round((target / project.fps) * 10) / 10,
      planned_seconds: Math.round((planned / project.fps) * 10) / 10,
      gap_seconds: Math.round((gap / project.fps) * 10) / 10,
      gap_ratio: Math.round(gapRatio * 1000) / 1000,
      shots: shots.length,
      cost_estimate_cny: Math.round(cost * 100) / 100,
    },
  };
}

function fmtSec(frames: number, fps: number): string {
  return (frames / fps).toFixed(1);
}

function estimateCost(project: LongVideoProject, shots: VideoShot[]): number {
  const model = routeModel('video_gen');
  const perSecond = (model?.cost_profile as { price?: number } | undefined)?.price ?? 0.02;
  const totalSec = shots.reduce((s, x) => s + x.planned_duration_frames, 0) / project.fps;
  return totalSec * perSecond + shots.length * 0.01;
}

export function confirmPlan(projectId: string, versionId: string, actor: string): VideoPlanVersion {
  const project = getProject(projectId);
  const validation = validatePlan(projectId, versionId);
  if (!validation.valid) throw new Error(`计划校验未通过：${validation.issues.find((i) => i.level === 'error')?.message}`);
  const plan = col<VideoPlanVersion>('video_plan_versions').update(versionId, {
    status: 'confirmed',
    confirmed_by: actor,
    confirmed_at: nowIso(),
  });
  if (!plan) throw new Error('计划版本不存在');
  computeStateSnapshots(versionId);
  const status = ['ARCHIVED'].includes(project.status) ? project.status : 'PLANNED';
  col<LongVideoProject>('long_video_projects').update(projectId, { active_plan_version_id: versionId, status });
  return plan;
}

// ==================== 镜头编辑（计划修改 -> 不删历史生成） ====================


function assertPlanEditable(planVersionId: string): void {
  const plan = col<VideoPlanVersion>('video_plan_versions').get(planVersionId);
  if (plan?.status === 'confirmed') {
    throw new Error('计划已确认锁定（Plan Version 不可变）；修改请重新生成计划形成新版本，避免已批准镜头与计划脱钩');
  }
}

export function updateShot(shotId: string, patch: Partial<VideoShot>): VideoShot {
  const shot = col<VideoShot>('video_shots').get(shotId);
  if (!shot) throw new Error('镜头不存在');
  assertPlanEditable(shot.plan_version_id);
  const clean: Partial<VideoShot> = {};
  if (patch.planned_duration_frames != null && patch.planned_duration_frames > 0) clean.planned_duration_frames = patch.planned_duration_frames;
  if (patch.action_prompt != null) clean.action_prompt = patch.action_prompt;
  if (patch.shot_type != null) clean.shot_type = patch.shot_type;
  if (patch.camera_plan_json != null) clean.camera_plan_json = patch.camera_plan_json;
  if (patch.dialogue_json !== undefined) clean.dialogue_json = patch.dialogue_json;
  if (patch.continuity_type != null) clean.continuity_type = patch.continuity_type;
  const updated = col<VideoShot>('video_shots').update(shotId, clean);
  recalcPlanDurations(shot!.plan_version_id);
  // 修改后已批准状态失效？PRD：重生成不覆盖历史；计划修改使镜头回到 DRAFT（已有 APPROVED 保留，可继续用旧版本）
  if (updated && ['REJECTED', 'FAILED', 'CANCELLED', 'BLOCKED'].includes(updated.status)) {
    return col<VideoShot>('video_shots').update(shotId, { status: 'DRAFT' })!;
  }
  return updated!;
}

export function splitShot(shotId: string): { first: VideoShot; second: VideoShot } {
  const shot = col<VideoShot>('video_shots').get(shotId);
  if (!shot) throw new Error('镜头不存在');
  assertPlanEditable(shot.plan_version_id);
  const half = Math.max(project_fps_of(shot.project_id), Math.floor(shot.planned_duration_frames / 2));
  const first = col<VideoShot>('video_shots').update(shotId, { planned_duration_frames: half })!;
  const siblings = col<VideoShot>('video_shots').find((s) => s.plan_version_id === shot.plan_version_id && s.order_no > shot.order_no);
  for (const s of siblings.slice().sort((a, b) => b.order_no - a.order_no)) {
    col<VideoShot>('video_shots').update(s.id, { order_no: s.order_no + 1 });
  }
  const second = col<VideoShot>('video_shots').insert({
    id: newId('vshot'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: shot.project_id,
    plan_version_id: shot.plan_version_id,
    scene_unit_id: shot.scene_unit_id,
    shot_code: `${shot.shot_code}B`,
    order_no: shot.order_no + 1,
    planned_duration_frames: shot.planned_duration_frames - half,
    shot_type: shot.shot_type,
    camera_plan_json: { ...shot.camera_plan_json },
    action_prompt: `${shot.action_prompt}（后半段）`,
    dialogue_json: null,
    continuity_type: 'CONTINUOUS',
    continuity_note: '由镜头拆分产生，动作连续',
    status: 'DRAFT',
  } satisfies VideoShot);
  recalcPlanDurations(shot.plan_version_id);
  return { first, second };
}

export function deleteShot(shotId: string): void {
  const shot = col<VideoShot>('video_shots').get(shotId);
  if (!shot) throw new Error('镜头不存在');
  assertPlanEditable(shot.plan_version_id);
  // 已有生成历史的镜头软处理：标记 CANCELLED 而非物理删除
  const gens = col<VideoGeneration>('video_generations').find((g) => g.shot_id === shotId);
  if (gens.length > 0) {
    col<VideoShot>('video_shots').update(shotId, { status: 'CANCELLED' });
    throw new Error('该镜头已有生成历史，已标记为 CANCELLED 而非物理删除（保留可追溯性）');
  }
  for (const r of col<VideoShotAssetRef>('video_shot_asset_refs').find((r) => r.shot_id === shotId)) col('video_shot_asset_refs').delete(r.id);
  for (const sn of col<VideoShotStateSnapshot>('video_shot_state_snapshots').find((s) => s.shot_id === shotId)) col('video_shot_state_snapshots').delete(sn.id);
  col<VideoShot>('video_shots').delete(shotId);
  recalcPlanDurations(shot.plan_version_id);
}

export function addShot(planVersionId: string, afterOrderNo?: number): VideoShot {
  const plan = col<VideoPlanVersion>('video_plan_versions').get(planVersionId);
  if (!plan) throw new Error('计划不存在');
  assertPlanEditable(planVersionId);
  const shots = shotsOfPlan(planVersionId);
  const order = afterOrderNo ?? shots.length;
  const siblings = shots.filter((s) => s.order_no > order);
  for (const s of siblings.slice().sort((a, b) => b.order_no - a.order_no)) {
    col<VideoShot>('video_shots').update(s.id, { order_no: s.order_no + 1 });
  }
  const fps = getProject(plan.project_id).fps;
  const shot = col<VideoShot>('video_shots').insert({
    id: newId('vshot'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: plan.project_id,
    plan_version_id: planVersionId,
    scene_unit_id: shots.find((s) => s.order_no === order)?.scene_unit_id ?? col<VideoSceneUnit>('video_scene_units').find((u) => u.plan_version_id === planVersionId)[0]?.id!,
    shot_code: `S${String(order + 1).padStart(3, '0')}`,
    order_no: order + 1,
    planned_duration_frames: fps * 4,
    shot_type: '中景',
    camera_plan_json: { angle: '平拍', move: '固定' },
    action_prompt: '（待填写动作描述）',
    dialogue_json: null,
    continuity_type: 'CUT',
    status: 'DRAFT',
  } satisfies VideoShot);
  recalcPlanDurations(planVersionId);
  return shot;
}

function project_fps_of(projectId: string): number {
  return getProject(projectId).fps;
}

export function recalcPlanDurations(planVersionId: string): void {
  const shots = shotsOfPlan(planVersionId).filter((s) => s.status !== 'CANCELLED');
  const planned = shots.reduce((sum, s) => sum + s.planned_duration_frames, 0);
  col<VideoPlanVersion>('video_plan_versions').update(planVersionId, { planned_duration_frames: planned });
  for (const su of col<VideoSceneUnit>('video_scene_units').find((u) => u.plan_version_id === planVersionId)) {
    const dur = shots.filter((s) => s.scene_unit_id === su.id).reduce((sum, s) => sum + s.planned_duration_frames, 0);
    col<VideoSceneUnit>('video_scene_units').update(su.id, { planned_duration_frames: dur });
  }
}

// ==================== 连续性状态快照（PRD §5.5 最小集） ====================

export function computeStateSnapshots(planVersionId: string): void {
  const shots = shotsOfPlan(planVersionId).filter((s) => s.status !== 'CANCELLED');
  const plan = col<VideoPlanVersion>('video_plan_versions').get(planVersionId)!;
  let prevState: VideoShotStateSnapshot['state_json'] | null = null;
  let prevShotId: string | null = null;
  for (const shot of shots) {
    const refs = col<VideoShotAssetRef>('video_shot_asset_refs').find((r) => r.shot_id === shot.id);
    const sceneUnit = col<VideoSceneUnit>('video_scene_units').get(shot.scene_unit_id);
    // Pre-State：CUT 继承角色身份与道具，机位可重排；CONTINUOUS 全量继承
    const inheritAll = shot.continuity_type === 'CONTINUOUS' || shot.continuity_type === 'EXTEND';
    const characters = plan.plan_json.character_ids.map((cid) => {
      const prevChar = prevState?.characters.find((c) => c.character_id === cid);
      const character = col<Character>('characters').get(cid);
      const lookId = prevChar?.look_id ?? character?.active_version_id ?? null;
      const state = inheritAll && prevChar?.state
        ? { ...prevChar.state }
        : { position: '按镜头计划', emotion: '按镜头计划' };
      return { character_id: cid, look_id: lookId, state };
    });
    const pre: VideoShotStateSnapshot['state_json'] = {
      characters,
      scene_state: {
        scene_id: sceneUnit?.scene_id ?? prevState?.scene_state?.scene_id ?? null,
        time_of_day: sceneUnit?.environment_state_json.time_of_day ?? prevState?.scene_state?.time_of_day,
        lighting: sceneUnit?.environment_state_json.lighting ?? prevState?.scene_state?.lighting,
        props: prevState?.scene_state?.props ?? [],
      },
      camera: { shot_type: shot.shot_type, move: shot.camera_plan_json.move },
    };
    insertSnapshot(shot.id, 'pre', pre, prevShotId);
    // Post-State：动作/对白驱动的状态推进（Mock：关键词启发）
    const post: VideoShotStateSnapshot['state_json'] = {
      characters: pre.characters.map((c) => {
        const emotion = /怒|气/.test(shot.action_prompt) ? '愤怒'
          : /笑|喜|惊喜/.test(shot.action_prompt) ? '欣喜'
          : /惊|紧张|急/.test(shot.action_prompt) ? '紧张' : c.state?.emotion ?? '平静';
        return { ...c, state: { ...c.state, emotion, position: `${shot.shot_code} 结束位置` } };
      }),
      scene_state: { ...pre.scene_state, props: propsOf(shot) },
      camera: { shot_type: shot.shot_type, move: shot.camera_plan_json.move },
    };
    insertSnapshot(shot.id, 'post', post, null);
    prevState = post;
    prevShotId = shot.id;
    void refs;
  }
}

function propsOf(shot: VideoShot): string[] {
  const refs = col<VideoShotAssetRef>('video_shot_asset_refs').find((r) => r.shot_id === shot.id && r.asset_type === 'prop');
  return refs.map((r) => col('assets').get(r.asset_id)?.name ?? r.asset_id);
}

function insertSnapshot(shotId: string, type: 'pre' | 'post', state: VideoShotStateSnapshot['state_json'], sourceShotId: string | null): void {
  for (const old of col<VideoShotStateSnapshot>('video_shot_state_snapshots').find((s) => s.shot_id === shotId && s.snapshot_type === type)) {
    col('video_shot_state_snapshots').delete(old.id);
  }
  col<VideoShotStateSnapshot>('video_shot_state_snapshots').insert({
    id: newId('vss'),
    created_at: nowIso(),
    updated_at: nowIso(),
    shot_id: shotId,
    snapshot_type: type,
    state_json: state,
    source_shot_id: sourceShotId,
    version_no: 1,
  } satisfies VideoShotStateSnapshot);
}

// ==================== 编排进度聚合 ====================

export function aggregateShotProgress(projectId: string): OrchestrationJob['progress_json'] & { statuses: Record<string, number> } {
  const project = getProject(projectId);
  const plan = project.active_plan_version_id ? col<VideoPlanVersion>('video_plan_versions').get(project.active_plan_version_id) : undefined;
  const shots = plan ? shotsOfPlan(plan.id).filter((s) => s.status !== 'CANCELLED') : [];
  const statuses: Record<string, number> = {};
  let succeeded = 0;
  let needsReview = 0;
  let failed = 0;
  let running = 0;
  let pending = 0;
  for (const shot of shots) {
    statuses[shot.status] = (statuses[shot.status] ?? 0) + 1;
    if (shot.status === 'APPROVED') succeeded += 1;
    else if (shot.status === 'NEEDS_REVIEW') needsReview += 1;
    else if (['FAILED', 'REJECTED', 'CANCELLED'].includes(shot.status)) failed += 1;
    else if (['QUEUED', 'PREPARING', 'GENERATING', 'POST_PROCESSING', 'AUTO_QC', 'VALIDATING'].includes(shot.status)) running += 1;
    else pending += 1;
  }
  return { total: shots.length, succeeded, needs_review: needsReview, failed, running, pending, statuses };
}

export function generationOfShot(shotId: string): VideoGeneration[] {
  return col<VideoGeneration>('video_generations')
    .find((g) => g.shot_id === shotId)
    .sort((a, b) => b.generation_no - a.generation_no);
}
