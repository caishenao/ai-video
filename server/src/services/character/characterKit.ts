/**
 * 角色参考素材库服务 —— 多视角标准图 / 表情 / 动作。
 *
 * 业务规则（角色一致性素材的最小可用组合）：
 * - 「让图片动起来」：一张高质量正面图即可；
 * - 「走路 / 转身 / 打斗 / 多镜头切换」：至少 5 张风格与人物设定一致的参考图。
 * 因此本模块除了存取素材，还负责评估参考充分度并给出可执行建议。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { submitTask } from '../tasks/taskEngine.js';
import { getModel, routeModelForProject } from '../models/registry.js';
import type {
  Character, CharacterAction, CharacterExpression, CharacterView, CharacterViewType, Id,
} from '../../domain/types.js';

export const VIEW_TYPES: Array<{ key: CharacterViewType; label: string; hint?: string }> = [
  { key: 'front_portrait', label: '正面头像', hint: '面部特征基准' },
  { key: 'front_half_body', label: '正面半身', hint: '上半身与服装' },
  { key: 'three_quarter_left', label: '左侧 45°', hint: '三维一致性' },
  { key: 'three_quarter_right', label: '右侧 45°', hint: '三维一致性' },
  { key: 'profile', label: '侧面', hint: '轮廓一致性' },
  { key: 'full_body', label: '全身', hint: '动作与走位必需' },
  { key: 'back', label: '背面', hint: '背面镜头' },
  { key: 'custom', label: '自定义', hint: '其他角度' },
];

/** 视图位在参考图数组中的优先级：正面头像 > 全身 > 45° > 侧面 > 半身 > 背面 > 自定义 */
const VIEW_PRIORITY: CharacterViewType[] = [
  'front_portrait', 'full_body', 'three_quarter_left', 'three_quarter_right',
  'profile', 'front_half_body', 'back', 'custom',
];

export function listViews(characterId: Id): CharacterView[] {
  return col<CharacterView>('character_views').find((v) => v.character_id === characterId);
}

/**
 * 自动补齐的视角集合（最实用的基础素材组合）。
 * 正面头像由上传素材提供；半身 / 左右 45° / 侧面 / 全身由 AI 生图补齐，
 * 背面按需手动生成。
 */
export const DEFAULT_VIEW_TARGETS: CharacterViewType[] = [
  'front_half_body',
  'three_quarter_left',
  'three_quarter_right',
  'profile',
  'full_body',
];

/** 已就绪（可用作参考图）的视角记录 */
export function readyViews(characterId: Id): CharacterView[] {
  return listViews(characterId).filter((v) => v.media_id && v.status !== 'failed');
}

export function listExpressions(characterId: Id): CharacterExpression[] {
  return col<CharacterExpression>('character_expressions').find((v) => v.character_id === characterId);
}

export function listActions(characterId: Id): CharacterAction[] {
  return col<CharacterAction>('character_actions').find((v) => v.character_id === characterId);
}

/** 主参考图：优先标记的主图，其次正面头像 */
export function primaryView(characterId: Id, lookId?: Id | null): CharacterView | undefined {
  const views = listViews(characterId).filter((v) => (lookId ? v.look_id === lookId || !v.look_id : true));
  return views.find((v) => v.is_primary) ?? views.find((v) => v.view_type === 'front_portrait') ?? views[0];
}

/**
 * 角色的身份参考图（media ids）：按视角优先级排序。
 * 生成时作为多参考图注入，用于保持人物/服装/画风一致。
 */
export function referenceMediaIds(characterId: Id, opts?: { lookId?: Id | null; expressionId?: Id | null }): string[] {
  const views = listViews(characterId).filter((v) => (opts?.lookId ? v.look_id === opts.lookId || !v.look_id : true));
  const sorted = [...views].sort((a, b) => VIEW_PRIORITY.indexOf(a.view_type) - VIEW_PRIORITY.indexOf(b.view_type));
  const ids = sorted.map((v) => v.media_id).filter((id): id is string => Boolean(id));
  // 选中的表情图追加在末尾（身份参考在前，表情参考在后）
  if (opts?.expressionId) {
    const expr = col<CharacterExpression>('character_expressions').get(opts.expressionId);
    if (expr && !ids.includes(expr.media_id)) ids.push(expr.media_id);
  }
  return [...new Set(ids)];
}

/** 镜头级状态引用的表情/动作记录 */
export function expressionOf(characterId: Id, expressionId?: Id | null): CharacterExpression | undefined {
  if (!expressionId) return undefined;
  const e = col<CharacterExpression>('character_expressions').get(expressionId);
  return e && e.character_id === characterId ? e : undefined;
}

export function actionOf(characterId: Id, actionId?: Id | null): CharacterAction | undefined {
  if (!actionId) return undefined;
  const a = col<CharacterAction>('character_actions').get(actionId);
  return a && a.character_id === characterId ? a : undefined;
}

export interface KitReadiness {
  view_count: number;
  expression_count: number;
  action_count: number;
  /** 是否具备全身图（动作/走位镜头必需） */
  has_full_body: boolean;
  /** 是否具备多角度（≥3 个不同视角） */
  has_multi_angle: boolean;
  /** 建议级别：enough=够用 / recommended=建议补充 / insufficient=不足 */
  level: 'enough' | 'recommended' | 'insufficient';
  /** 可执行建议文案 */
  advice: string;
}

/**
 * 参考充分度评估。
 * - 仅需让图片动起来：1 张高质量正面图即可 → enough
 * - 需要走路/转身/打斗/多镜头切换：建议 ≥5 张且含全身与多角度 → recommended / insufficient
 */
export function kitReadiness(characterId: Id): KitReadiness {
  const views = listViews(characterId);
  const expressionCount = listExpressions(characterId).length;
  const actionCount = listActions(characterId).length;
  const viewCount = views.length;
  const hasFullBody = views.some((v) => v.view_type === 'full_body');
  const angles = new Set(views.map((v) => v.view_type)).size;
  const hasMultiAngle = angles >= 3;

  let level: KitReadiness['level'] = 'insufficient';
  let advice = '还没有参考图：先上传一张高质量正面图，AI 生成视频的人物一致性才有基础。';
  if (viewCount >= 5 && hasFullBody && hasMultiAngle) {
    level = 'enough';
    advice = '参考充分：多角度 + 全身齐备，可用于走路、转身、打斗与多镜头切换等复杂动作。';
  } else if (viewCount >= 1) {
    level = 'recommended';
    const missing: string[] = [];
    if (viewCount < 5) missing.push(`建议补到 5 张以上（当前 ${viewCount} 张）`);
    if (!hasMultiAngle) missing.push('补左右 45° 与侧面图');
    if (!hasFullBody) missing.push('补一张全身图');
    advice = `单张正面图可满足「让图片动起来」；但要做${['走路', '转身', '打斗', '多镜头切换'].join('、')}，${missing.join('；')}。`;
  }
  return {
    view_count: viewCount,
    expression_count: expressionCount,
    action_count: actionCount,
    has_full_body: hasFullBody,
    has_multi_angle: hasMultiAngle,
    level,
    advice,
  };
}

/** 角色素材库整体快照（详情抽屉用） */
export function characterKit(characterId: Id) {
  return {
    views: listViews(characterId),
    expressions: listExpressions(characterId),
    actions: listActions(characterId),
    readiness: kitReadiness(characterId),
  };
}

/**
 * 调度缺失视角的 AI 生图。
 * 所有视角统一以「正面头像」为锚点派生，保证人物/服装/画风一致。
 * 返回已提交的任务；没有生图模型时返回空数组（不阻断创建流程）。
 */
export function scheduleViewCompletion(
  characterId: Id,
  opts?: { viewTypes?: CharacterViewType[]; promptSuffix?: string; anchorMediaId?: Id; modelId?: Id },
): Array<{ task_id: Id; view_id: Id; view_type: CharacterViewType }> {
  const character = col<Character>('characters').get(characterId);
  if (!character) return [];
  // 锚点：显式指定 > 主参考图 > 正面头像 > 任意已就绪视角
  const anchor =
    opts?.anchorMediaId
    ?? primaryView(characterId)?.media_id
    ?? readyViews(characterId).find((v) => v.view_type === 'front_portrait')?.media_id
    ?? readyViews(characterId)[0]?.media_id;
  if (!anchor) return [];

  const explicitModel = opts?.modelId ? getModel(opts.modelId) : undefined;
  const model = (explicitModel && explicitModel.enabled && (explicitModel.capability === 'image_gen' || explicitModel.capability === 'image_edit'))
    ? explicitModel
    : routeModelForProject('image_gen', character.project_id ?? null);
  if (!model) return [];

  const existing = listViews(characterId);
  const have = new Set(existing.map((v) => v.view_type));
  const targets = opts?.viewTypes ?? DEFAULT_VIEW_TARGETS;
  const identity = [character.name, character.identity_profile?.stable_appearance, character.identity_profile?.body_features]
    .filter(Boolean)
    .join('，');

  const submitted: Array<{ task_id: Id; view_id: Id; view_type: CharacterViewType }> = [];
  for (const viewType of targets) {
    if (have.has(viewType)) continue;
    const prompt = viewPromptOf(viewType, identity, opts?.promptSuffix);
    // 占位记录：先建记录（生成中），任务完成后回填媒体
    const view = col<CharacterView>('character_views').insert({
      id: newId('cview'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: characterId,
      view_type: viewType,
      media_id: null,
      label: VIEW_TYPES.find((t) => t.key === viewType)?.label,
      note: prompt,
      source: 'ai_generated',
      model_id: model.id,
      status: 'generating',
    } as CharacterView);
    const task = submitTask({
      task_type: 'character.view.generate',
      queue: 'GPU-IMAGE',
      input: {
        character_id: characterId,
        view_id: view.id,
        view_type: viewType,
        label: VIEW_TYPES.find((t) => t.key === viewType)?.label,
        prompt,
        model_id: model.id,
        reference_media_ids: [anchor],
      },
      project_id: character.project_id ?? null,
      model_id: model.id,
    });
    col<CharacterView>('character_views').update(view.id, { task_id: task.id });
    submitted.push({ task_id: task.id, view_id: view.id, view_type: viewType });
  }
  return submitted;
}

/** 各视角位的标准构图描述（AI 生成多视角参考图的提示词模板） */
export const VIEW_PROMPTS: Record<CharacterViewType, string> = {
  front_portrait: '正面头像特写，肩部以上，面部正对镜头，五官清晰',
  front_half_body: '正面半身照，从头部到腰部完整入镜，双手自然下垂',
  three_quarter_left: '左侧 45 度角，面部与身体向左转约 45 度，保留正面特征',
  three_quarter_right: '右侧 45 度角，面部与身体向右转约 45 度，保留正面特征',
  profile: '正侧面 90 度角，清晰展示脸部与身体轮廓',
  full_body: '全身照，从头到脚完整入镜，站姿自然，四肢不被遮挡',
  back: '背面视角，展示背部服装与发型轮廓',
  custom: '角色标准形象图',
};

export function viewPromptOf(viewType: CharacterViewType, identity: string, suffix?: string): string {
  const base = `同一人物（${identity}），${VIEW_PROMPTS[viewType]}。保持与参考图完全一致的脸型、五官、发型、服装、年龄与画风，纯净背景，均匀柔光，高细节。`;
  return suffix ? `${base}${suffix}` : base;
}

/** 角色身份参考图缺失时的提示（生成链路写日志用） */
export function identityReferenceHint(character: Character | undefined): string {
  if (!character) return '';
  const r = kitReadiness(character.id);
  if (r.level === 'enough') return '';
  return `角色「${character.name}」参考素材${r.level === 'insufficient' ? '不足' : '偏少'}：${r.advice}`;
}
