/**
 * 分镜设计服务 —— PRD《时长驱动的分镜生成》FR-F。
 *
 * 统一「场次级」与「全剧本级」两条路径：
 * 生产配置 → 时长预算 → LLM 镜头草稿 → 服务端按预算物化落库。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type { ProductionProfile, Project, Script, Shot, StoryScene } from '../../domain/types.js';
import { resolveLLM } from '../models/registry.js';
import {
  materializeShots,
  resolveProfile,
  resolveScriptBudget,
  type ResolvedProfile,
} from './productionProfile.js';
import { secondsToFrames } from '../duration/budget.js';

export interface DesignResult {
  created: Shot[];
  warnings: string[];
  totalDurationSec: number;
  gapRatio: number;
  sceneBudget: { durationSec: number; shotCount: number; shotDurationSec: number };
  modelName: string;
}

/** 调用 LLM 生成场次镜头草稿（含时长约束提示词） */
async function generateSceneDrafts(opts: {
  adapter: Awaited<ReturnType<typeof resolveLLM>>['adapter'];
  scene: StoryScene;
  sceneBudget: { durationSec: number; shotCount: number; shotDurationSec: number };
  resolved: ResolvedProfile;
}): Promise<Array<Record<string, unknown>>> {
  const { scene, sceneBudget, resolved } = opts;
  const max = resolved.effectiveMaxShotDurationSec;
  const min = resolved.effectiveMinShotDurationSec;
  const shotCount = sceneBudget.shotCount;
  const targetSec = sceneBudget.durationSec;
  const system = `你是分镜师。输出 SHOTLIST_SCHEMA JSON：{"shots":[{"title","duration","shot_size","camera_angle","camera_move","composition","subject_action","dialogue","lighting","environment","first_frame_prompt","last_frame_prompt","motion_prompt","negative_prompt","continuity_type"}]}。只输出 JSON。`;
  const user = [
    `场景：${scene.title}（${scene.time_of_day ?? '白天'}）`,
    `环境：${scene.summary ?? ''}`,
    `本场次目标时长：${targetSec} 秒`,
    `本场次镜头数：${shotCount}`,
    `每个镜头时长：${sceneBudget.shotDurationSec} 秒（必须在 ${min}-${max} 秒之间）`,
    `请给出 ${shotCount} 个镜头的完整清单（含首帧/尾帧/运动提示词）。`,
  ].join('\n');

  try {
    const parsed = await opts.adapter.chatJSON<{ shots?: Array<Record<string, unknown>> }>(system, user);
    const shots = parsed?.shots ?? [];
    if (!shots.length) throw new Error('模型返回的镜头清单为空');
    return shots;
  } catch (err) {
    // LLM 失败时回落到程序化清单，保证流程不中断
    console.warn(`[director] 镜头清单 LLM 失败，回落为程序化清单：${(err as Error).message}`);
    return Array.from({ length: Math.max(1, shotCount) }, (_, i) => ({
      title: `${scene.title} 镜头 ${i + 1}`,
      duration: sceneBudget.shotDurationSec,
      shot_size: i % 3 === 0 ? '全景' : i % 3 === 1 ? '中景' : '近景',
      camera_angle: '平拍',
      camera_move: i % 2 === 0 ? '缓推' : '固定',
      subject_action: scene.summary ?? scene.title,
      first_frame_prompt: `${scene.title}，${scene.time_of_day ?? '白天'}，${scene.summary ?? ''}，第 ${i + 1} 个镜头的起始画面`,
      last_frame_prompt: `${scene.title}，${scene.time_of_day ?? '白天'}，${scene.summary ?? ''}，第 ${i + 1} 个镜头的结束画面`,
      motion_prompt: i % 2 === 0 ? '缓推' : '固定机位',
      continuity_type: i === 0 ? 'CUT' : 'CONTINUOUS',
    }));
  }
}

/**
 * 为单个场次设计分镜。
 * - `mode='replace'`：清空该场次既有镜头后重建
 * - `mode='append'`：接在既有镜头之后
 * - `count` 显式给出时覆盖预算推导的镜头数（固定镜头数模式）
 */
export async function designShotsForScene(opts: {
  script: Script;
  scene: StoryScene;
  project: Project;
  profile: ProductionProfile;
  mode?: 'replace' | 'append';
  count?: number;
  textModelId?: string | null;
}): Promise<DesignResult> {
  const { script, scene, project, profile } = opts;
  const mode = opts.mode ?? 'replace';

  // 预算：以单个场次为作用域求解（时长按场次权重分摊后的份额）
  const { budget, resolved } = resolveScriptBudget(profile, [scene]);
  const sceneBudget = { ...budget.perScene[0] };
  if (opts.count && opts.count > 0) {
    sceneBudget.shotCount = Math.max(1, opts.count);
    sceneBudget.shotDurationSec = Math.round((sceneBudget.durationSec / sceneBudget.shotCount) * 100) / 100;
  }

  const { adapter, model } = await resolveLLM(opts.textModelId ?? profile.text_model_id ?? undefined, project.id);
  const drafts = await generateSceneDrafts({ adapter, scene, sceneBudget, resolved });

  // replace：先删除该场次的既有镜头；append：保留并接在后面
  const existingAll = col<Shot>('shots')
    .find((s) => s.story_scene_id === scene.id)
    .sort((a, b) => a.order_no - b.order_no);
  if (mode === 'replace') {
    for (const s of existingAll) col<Shot>('shots').delete(s.id);
  }
  const existing = mode === 'append' ? existingAll : [];

  const result = materializeShots({
    script, scene, sceneBudget, drafts, profile, resolved, project, existing,
  });
  return {
    ...result,
    sceneBudget,
    modelName: model.display_name,
    warnings: [...resolved.warnings, ...result.warnings],
  };
}

/**
 * 为整个剧本设计分镜（按场次预算循环）。
 */
export async function designShotsForScript(opts: {
  script: Script;
  project: Project;
  profile: ProductionProfile;
  scenes: StoryScene[];
  mode?: 'replace' | 'append';
  textModelId?: string | null;
}): Promise<{ created: Shot[]; warnings: string[]; budget: ReturnType<typeof resolveScriptBudget>['budget']; modelName: string }> {
  const { script, project, profile, scenes } = opts;
  const { budget } = resolveScriptBudget(profile, scenes);
  const created: Shot[] = [];
  const warnings: string[] = [];

  for (const sceneBudget of budget.perScene) {
    const scene = scenes.find((s) => s.id === sceneBudget.sceneId);
    if (!scene) continue;
    const r = await designShotsForScene({
      script, scene, project, profile,
      mode: opts.mode ?? 'replace',
      count: sceneBudget.shotCount,
      textModelId: opts.textModelId,
    });
    created.push(...r.created);
    warnings.push(...r.warnings.map((w) => `[${scene.title}] ${w}`));
  }
  return { created, warnings, budget, modelName: 'LLM' };
}

/**
 * 手工新增镜头（帧级固化，与预算体系一致）。
 */
export function createManualShot(opts: {
  script: Script;
  scene: StoryScene;
  project: Project;
  title?: string;
  durationSec: number;
  profile?: ProductionProfile | null;
  modelId?: string | null;
}): Shot {
  const fps = opts.project.fps || 24;
  const frames = secondsToFrames(opts.durationSec, fps);
  const siblings = col<Shot>('shots').find((s) => s.story_scene_id === opts.scene.id);
  return col<Shot>('shots').insert({
    id: newId('shot'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: opts.script.project_id,
    story_scene_id: opts.scene.id,
    order_no: siblings.length + 1,
    title: opts.title ?? `镜头 ${siblings.length + 1}`,
    duration: Math.round((frames / fps) * 100) / 100,
    duration_frames: frames,
    fps,
    status: 'draft',
    shot_language_json: {},
    character_refs: [],
    asset_refs: [],
    continuity_type: 'CUT',
    budget_source: 'manual',
    split_from_shot_id: null,
    split_part: null,
    split_parts: null,
    profile_id: opts.profile?.id ?? null,
    model_id: opts.modelId ?? null,
    first_frame_media_id: null,
    last_frame_media_id: null,
  } as Shot);
}
