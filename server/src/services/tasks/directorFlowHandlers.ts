/**
 * 导演台批量编排处理器 —— PRD《时长驱动的分镜生成》FR-G / FR-H / FR-J。
 *
 * - director.batch_storyboard：为一批镜头生成首帧/尾帧候选
 * - director.batch_video：为一批镜头按首尾帧 + 提示词生成对应时长视频
 * - director.pipeline：按阶段编排（剧本 → 分镜 → 首尾帧 → 视频 → 装配）
 */
import { registerHandler, submitTask } from './taskEngine.js';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { genImage } from '../gen/genRuntime.js';
import { genVideo } from '../gen/genRuntime.js';
import { assemblePrompt } from '../gen/genRuntime.js';
import { alignDurationToModel, assertVideoCapability, resolveVideoModelForProject } from '../models/registry.js';
import { pipelineStore, findProfile, ensureProfile, resolveScriptBudget } from '../director/productionProfile.js';
import { designShotsForScene, designShotsForScript } from '../director/shotDesigner.js';
import { planScreenplay, replaceScreenplayShots } from '../director/screenplay.js';
import { assembleScriptTimeline, findUsableShotVideo, listScriptShots, prepareTimelineAssembly, shotVideoCandidates } from '../director/timelineAssembly.js';
import { referenceMediaIds } from '../character/characterKit.js';
import { sceneEffectReferenceIds } from '../scene/sceneReferences.js';
import type {
  Character,
  CharacterLook,
  DirectorPipeline,
  ProductionProfile,
  Project,
  Script,
  Scene,
  SceneVersion,
  Shot,
  StoryboardTake,
  StoryScene,
} from '../../domain/types.js';

interface ShotVideoResult { shot_id: string; media_id?: string; duration?: number; error?: string }

function shotRefs(shot: Shot) {
  const chars = shot.character_refs.map((ref) => {
    const character = col<Character>('characters').get(ref.character_id);
    const look = ref.look_id ? col<CharacterLook>('character_looks').get(ref.look_id) : undefined;
    return character ? { character, look, state: ref.state_json } : null;
  }).filter(Boolean) as Array<{ character: Character; look?: CharacterLook; state?: CharacterLook extends never ? never : NonNullable<Shot['character_refs'][number]['state_json']> }>;
  return chars;
}

/** 镜头角色的身份参考图（多视角标准图 + 选中的表情图） */
function shotIdentityRefs(shot: Shot): string[] {
  return [...new Set(shot.character_refs.flatMap((ref) => referenceMediaIds(ref.character_id, {
    lookId: ref.look_id ?? null,
    expressionId: ref.state_json?.expression_id ?? null,
  })))];
}

function shotSceneContext(shot: Shot): { scene?: Scene; version?: SceneVersion } {
  const storyScene = col<StoryScene>('story_scenes').get(shot.story_scene_id);
  const scene = storyScene?.scene_id ? col<Scene>('scenes').get(storyScene.scene_id) : undefined;
  const version = scene?.active_version_id ? col<SceneVersion>('scene_versions').get(scene.active_version_id) : undefined;
  return { scene, version };
}

/** 本次批次内已生成的首帧媒体（供尾帧作参考图派生） */
const lastGeneratedFirstFrame = new Map<string, string>();

/** 已锁定（或已选定）的首/尾帧媒体（不可变引用） */
function lockedFrameMedia(shotId: string, frameType: 'first' | 'last'): string | undefined {
  const takes = col<StoryboardTake>('storyboard_takes')
    .find((t) => t.shot_id === shotId && t.frame_type === frameType && (t.approval_status === 'locked' || t.approval_status === 'selected') && t.image_media_id != null);
  const locked = takes.find((t) => t.approval_status === 'locked');
  return (locked ?? takes[0])?.image_media_id ?? undefined;
}
/** 已锁定（或已选定）的首/尾帧媒体 */
function lockedFrame(shotId: string, frameType: 'first' | 'last'): string | undefined {
  const takes = col<StoryboardTake>('storyboard_takes')
    .find((t) => t.shot_id === shotId && t.frame_type === frameType && (t.approval_status === 'locked' || t.approval_status === 'selected') && t.image_media_id != null);
  const locked = takes.find((t) => t.approval_status === 'locked');
  return (locked ?? takes[0])?.image_media_id ?? undefined;
}

/**
 * 流水线暂停检查（PRD FR-J3）。
 * 协作式暂停：处理器在每个镜头边界检查状态，PAUSED 时挂起等待，CANCELLED 时中止。
 */
async function waitIfPaused(ctx: { log(m: string, l?: 'info' | 'warn' | 'error'): void; throwIfCancelled(): void }, pipelineId: string): Promise<void> {
  let announced = false;
  for (;;) {
    const p = pipelineStore().get(pipelineId);
    if (!p) throw new Error('流水线不存在');
    if (p.status === 'CANCELLED') throw new Error('流水线已取消');
    if (p.status !== 'PAUSED') return;
    if (!announced) {
      ctx.log('流水线已暂停，等待恢复…');
      announced = true;
    }
    ctx.throwIfCancelled();
    await new Promise((r) => setTimeout(r, 1500));
  }
}

export function registerDirectorFlowHandlers(): void {
  // ==================== 分镜设计（按预算） ====================
  registerHandler('director.generate_shots', 'GPU-VISION', async (ctx, input) => {
    const scriptId = String(input['script_id']);
    const scope = (input['scope'] ?? 'script') as 'script' | 'scene';
    const sceneId = input['scene_id'] ? String(input['scene_id']) : undefined;
    const mode = (input['mode'] ?? 'replace') as 'replace' | 'append';
    const profileId = input['profile_id'] ? String(input['profile_id']) : undefined;
    const count = input['count'] ? Number(input['count']) : undefined;

    const script = col<Script>('scripts').get(scriptId);
    if (!script) throw new Error('剧本不存在');
    const project = col<Project>('projects').get(script.project_id);
    if (!project) throw new Error('项目不存在');
    if (typeof input.screenplay_version === 'number') {
      if (script.version !== input.screenplay_version) throw new Error('剧本已更新，请使用最新版本重新拆镜');
      const model = resolveVideoModelForProject(project.id, String(input.video_model_id));
      if (model.id !== input.video_model_id) throw new Error('所选视频模型已停用，请重新选择');
      const profile = input.profile as ProductionProfile;
      const plans = await planScreenplay({
        script, project, model, profile,
        textModelId: typeof input.text_model_id === 'string' ? input.text_model_id : undefined,
        progress(completed, total) {
          ctx.throwIfCancelled();
          ctx.setProgress(10 + Math.round(completed / total * 82), `解析第 ${completed + 1}/${total} 段剧本`);
        },
      });
      ctx.throwIfCancelled();
      const created = replaceScreenplayShots(script, plans);
      return {
        shot_ids: created.map((item) => item.id), created: created.length, scene_count: plans.length,
        total_duration_sec: created.reduce((sum, item) => sum + item.generation_duration_sec!, 0),
      };
    }
    const profile = profileId
      ? col<ProductionProfile>('production_profiles').get(profileId)
      : (findProfile(script.project_id, scriptId) ?? ensureProfile(script.project_id, scriptId));
    if (!profile) throw new Error('生产配置不存在');

    const scenes = col<StoryScene>('story_scenes')
      .find((s) => s.script_id === scriptId)
      .sort((a, b) => a.order_no - b.order_no);
    if (!scenes.length) throw new Error('剧本还没有场次，无法生成分镜');

    ctx.setProgress(10, '求解时长预算');
    const targets = scope === 'scene' && sceneId ? scenes.filter((s) => s.id === sceneId) : scenes;
    if (!targets.length) throw new Error('场次不存在');

    const created: Shot[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < targets.length; i++) {
      const scene = targets[i];
      ctx.setProgress(Math.round((i / targets.length) * 95), `设计分镜 ${i + 1}/${targets.length}：${scene.title}`);
      ctx.throwIfCancelled();
      const r = await designShotsForScene({
        script, scene, project, profile, mode, count,
      });
      created.push(...r.created);
      warnings.push(...r.warnings.map((w) => `[${scene.title}] ${w}`));
    }

    // 固化解析结果到生产配置，便于复现
    const { budget, resolved } = resolveScriptBudget(profile, scenes);
    col<ProductionProfile>('production_profiles').update(profile.id, {
      resolved_json: {
        model_max_duration_sec: resolved.model?.limits?.max_duration ?? 0,
        model_min_duration_sec: resolved.model?.limits?.min_duration ?? 1,
        resolved_avg_shot_duration_sec: resolved.avgShotDurationSec,
        effective_max_shot_duration_sec: resolved.effectiveMaxShotDurationSec,
        total_shot_count: budget.totalShotCount,
        per_scene_shot_count: Object.fromEntries(budget.perScene.map((b) => [b.sceneId, b.shotCount])),
        capability_warnings: warnings,
      },
    });

    const total = created.reduce((a, s) => a + s.duration_frames / (s.fps || 24), 0);
    ctx.setProgress(100, `完成：${created.length} 个镜头，总时长 ${total.toFixed(1)}s`);
    ctx.log(`分镜设计完成：${created.length} 个镜头 / ${total.toFixed(1)}s（预算 ${budget.totalShotCount} 个）`);
    return {
      output_media_ids: [],
      shot_ids: created.map((s) => s.id),
      created: created.length,
      total_duration_sec: Math.round(total * 100) / 100,
      budget_total_shot_count: budget.totalShotCount,
      warnings,
    };
  });

  // ==================== 批量首尾帧 ====================
  registerHandler('director.batch_storyboard', 'GPU-IMAGE', async (ctx, input) => {
    const shotIds = (input['shot_ids'] ?? []) as string[];
    const frameMode = (input['frame_mode'] ?? 'first_last') as 'first_last' | 'first_only' | 'key';
    const firstCount = Math.min(6, Math.max(1, Number(input['first_count'] ?? 2)));
    const lastCount = Math.min(6, Math.max(1, Number(input['last_count'] ?? 1)));
    const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
    if (!shots.length) throw new Error('没有可处理的镜头');

    // 直接生成图片（不只提交子任务）：任务成功时图片与 take 均已就绪
    const frameTypes: Array<'first' | 'last' | 'key'> = frameMode === 'first_last' ? ['first', 'last'] : [frameMode === 'key' ? 'key' : 'first'];
    const counts: Record<string, number> = { first: firstCount, last: lastCount, key: 1 };
    const mediaIds: string[] = [];
    const takeIds: string[] = [];
    const errors: Array<{ code: string; message: string }> = [];
    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < shots.length; i++) {
      const shot = shots[i];
      ctx.setProgress(Math.round((i / Math.max(1, shots.length)) * 95), `首尾帧 ${i + 1}/${shots.length}：${shot.title ?? shot.id}`);
      ctx.throwIfCancelled();
      for (const frameType of frameTypes) {
        const count = counts[frameType] ?? 1;
        for (let k = 0; k < count; k++) {
          try {
            const prompt = frameType === 'last'
              ? (shot.last_frame_prompt ?? shot.first_frame_prompt ?? '')
              : (shot.first_frame_prompt ?? '');
            const chars = shotRefs(shot);
            const sceneContext = shotSceneContext(shot);
            const sceneCamera = sceneContext.version?.scene_graph_json.cameras[0];
            const assembled = assemblePrompt({
              characters: chars,
              assets: [],
              scene: sceneContext.scene ? {
                name: sceneContext.scene.name,
                mode: sceneContext.scene.scene_mode,
                camera: sceneCamera?.name,
              } : undefined,
              shotLanguage: shot.shot_language_json,
            });
            // 尾帧以首帧为参考图派生（图生图），保证人物/构图连续（PRD FR-G2）
            const referenceImageMediaId = frameType === 'last'
              ? (lockedFrameMedia(shot.id, 'first') ?? lastGeneratedFirstFrame.get(shot.id))
              : undefined;
            const result = await genImage({
              prompt: [prompt, assembled].filter(Boolean).join('；'),
              characters: chars,
              referenceImageMediaId,
              referenceImageMediaIds: [...sceneEffectReferenceIds(sceneContext.version), ...shotIdentityRefs(shot)],
              shotSize: shot.shot_language_json.shot_size,
              lighting: shot.shot_language_json.lighting,
              caption: `${shot.shot_language_json.shot_size ?? ''}｜${shot.title ?? ''}`,
              frameLabel: `SHOT ${shot.order_no}${frameType === 'last' ? '-LAST' : frameType === 'key' ? '-KEY' : '-FIRST'}`,
              provenanceTaskId: ctx.task.id,
              provenancePrompt: prompt,
            });
            const take = col<StoryboardTake>('storyboard_takes').insert({
              id: newId('take'),
              created_at: nowIso(),
              updated_at: nowIso(),
              shot_id: shot.id,
              frame_type: frameType,
              prompt,
              image_media_id: result.media_id,
              seed: result.seed,
              model_id: null,
              approval_status: 'candidate',
            } as StoryboardTake);
            mediaIds.push(result.media_id);
            takeIds.push(take.id);
            if (frameType === 'first') lastGeneratedFirstFrame.set(shot.id, result.media_id);
            succeeded += 1;
            ctx.log(`镜头「${shot.title ?? shot.id}」${frameType} 候选 ${k + 1}/${count} 已生成`);
          } catch (err) {
            failed += 1;
            errors.push({ code: 'STORYBOARD_FAILED', message: `镜头「${shot.title ?? shot.id}」${frameType}：${(err as Error).message}` });
            ctx.log(`镜头「${shot.title ?? shot.id}」${frameType} 失败：${(err as Error).message}`, 'warn');
          }
        }
      }
    }

    ctx.setProgress(100, `完成 ${succeeded}/${succeeded + failed} 张分镜候选`);
    return { output_media_ids: mediaIds, take_ids: takeIds, succeeded, failed, errors, shot_count: shots.length };
  });

  // ==================== 批量视频 ====================
  registerHandler('director.batch_video', 'GPU-VIDEO', async (ctx, input) => {
    const shotIds = (input['shot_ids'] ?? []) as string[];
    const mode = (input['mode'] ?? 'first_last') as 't2v' | 'i2v' | 'first_last';
    const modelId = input['model_id'] as string | undefined;
    const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
    if (!shots.length) throw new Error('没有可处理的镜头');

    const model = resolveVideoModelForProject(shots[0].project_id, modelId);
    const mediaIds: string[] = [];
    const perShot: ShotVideoResult[] = [];

    for (let i = 0; i < shots.length; i++) {
      const shot = shots[i];
      ctx.setProgress(Math.round((i / shots.length) * 95), `生成镜头 ${i + 1}/${shots.length}：${shot.title ?? shot.id}`);
      ctx.throwIfCancelled();
      const fps = shot.fps || 24;
      const sec = shot.duration_frames / fps;
      try {
        const aligned = alignDurationToModel(model, sec);
        const first = lockedFrame(shot.id, 'first');
        const last = mode === 'first_last' ? lockedFrame(shot.id, 'last') : undefined;
        if (mode !== 't2v' && !first) throw new Error('缺少已锁定的首帧');
        if (mode === 'first_last' && !last) throw new Error('缺少已锁定的尾帧');
        assertVideoCapability(model, {
          durationSec: aligned.durationSec,
          needFirstFrame: mode !== 't2v',
          needLastFrame: mode === 'first_last',
        });
        const chars = shotRefs(shot);
        const assembled = assemblePrompt({ characters: chars, assets: [], shotLanguage: shot.shot_language_json });
        const result = await genVideo({
          prompt: [shot.motion_prompt ?? shot.first_frame_prompt ?? shot.title ?? '', assembled].filter(Boolean).join('；'),
          motion: shot.motion_prompt ?? shot.shot_language_json.camera_move,
          duration: aligned.durationSec,
          fps,
          seed: undefined,
          baseImageMediaId: first,
          lastImageMediaId: last,
          provenanceTaskId: ctx.task.id,
          provenanceModelId: model.id,
        });
        mediaIds.push(result.media_id);
        perShot.push({ shot_id: shot.id, media_id: result.media_id, duration: result.duration });
        col<Shot>('shots').update(shot.id, { status: 'storyboard' });
        ctx.log(`镜头「${shot.title ?? shot.id}」视频完成（${result.duration}s）`);
      } catch (err) {
        const message = (err as Error).message;
        perShot.push({ shot_id: shot.id, error: message });
        ctx.log(`镜头「${shot.title ?? shot.id}」失败：${message}`, 'warn');
      }
    }

    const failed = perShot.filter((x) => x.error).length;
    ctx.setProgress(100, `完成 ${perShot.length - failed}/${perShot.length} 个镜头`);
    return {
      output_media_ids: mediaIds,
      per_shot: perShot,
      succeeded: perShot.length - failed,
      failed,
    };
  });

  // ==================== 一键流水线 ====================
  registerHandler('director.pipeline', 'GPU-VIDEO', async (ctx, input) => {
    const pipelineId = String(input['pipeline_id']);
    const stage = String(input['stage'] ?? 'shots');
    const pipeline = pipelineStore().get(pipelineId);
    if (!pipeline) throw new Error('流水线不存在');
    const profile = col<ProductionProfile>('production_profiles').get(pipeline.profile_id ?? '');
    if (!profile) throw new Error('生产配置不存在');
    const script = col<Script>('scripts').get(pipeline.script_id ?? '');
    if (!script) throw new Error('剧本不存在');
    const project = col<Project>('projects').get(pipeline.project_id);
    if (!project) throw new Error('项目不存在');

    const update = (patch: Partial<DirectorPipeline>) => pipelineStore().update(pipelineId, patch);
    update({ status: 'RUNNING' });

    try {
      // 阶段 1：分镜
      if (stage === 'shots') {
        ctx.setProgress(10, '按生产配置设计分镜');
        const { scenes } = listScriptShots(script);
        const result = await designShotsForScript({ script, project, profile, scenes, mode: 'replace' });
        update({
          shot_ids: result.created.map((s) => s.id),
          progress_json: {
            total: result.created.length, succeeded: result.created.length, failed: 0, running: 0, pending: 0,
          },
          errors: result.warnings.map((w) => ({ code: 'BUDGET_WARNING', message: w })),
        });
        ctx.log(`分镜设计完成：${result.created.length} 个镜头`);
        update({ status: 'COMPLETED' });
        return { output_media_ids: [], shot_ids: result.created.map((s) => s.id) };
      }

      // 阶段 2：首尾帧
      if (stage === 'storyboard') {
        ctx.setProgress(10, '批量生成首尾帧');
        const shotIds = pipeline.shot_ids.length
          ? pipeline.shot_ids
          : listScriptShots(script).shots.map((s) => s.id);
        const r = await runStoryboardBatch(ctx, shotIds, profile.frame_mode, pipelineId);
        update({
          status: r.failed > 0 ? 'PARTIAL' : 'COMPLETED',
          progress_json: { total: shotIds.length, succeeded: r.succeeded, failed: r.failed, running: 0, pending: 0 },
          errors: r.errors,
        });
        return { output_media_ids: r.mediaIds, succeeded: r.succeeded, failed: r.failed };
      }

      // 阶段 3：视频
      if (stage === 'video') {
        ctx.setProgress(10, '批量生成镜头视频');
        const shotIds = pipeline.shot_ids.length
          ? pipeline.shot_ids
          : listScriptShots(script).shots.map((s) => s.id);
        const r = await runVideoBatch(ctx, project, shotIds, profile, pipelineId);
        update({
          status: r.failed > 0 ? 'PARTIAL' : 'COMPLETED',
          progress_json: { total: shotIds.length, succeeded: r.succeeded, failed: r.failed, running: 0, pending: 0 },
          errors: r.errors,
        });
        return { output_media_ids: r.mediaIds, per_shot: r.perShot, succeeded: r.succeeded, failed: r.failed };
      }

      // 阶段 4：装配（把镜头视频汇入时间线）
      if (stage === 'assemble') {
        ctx.setProgress(20, '装配时间线');
        const { shots } = listScriptShots(script);
        const requested = new Set(pipeline.shot_ids);
        const useSubset = requested.size > 0 && (requested.size !== shots.length || shots.some((shot) => !requested.has(shot.id)));
        const preview = await prepareTimelineAssembly(script, project, useSubset ? pipeline.shot_ids : undefined);
        ctx.throwIfCancelled();
        const { timeline } = assembleScriptTimeline(preview);
        ctx.log(`时间线已更新：${timeline.name}`);
        update({ status: 'COMPLETED', progress_json: { total: preview.ready_count, succeeded: preview.ready_count, failed: 0, running: 0, pending: 0 } });
        return { output_media_ids: [], timeline_id: timeline.id };
      }

      update({ status: 'COMPLETED' });
      return { output_media_ids: [] };
    } catch (err) {
      update({
        status: 'FAILED',
        errors: [...(pipeline.errors ?? []), { code: 'PIPELINE_FAILED', message: (err as Error).message }],
      });
      throw err;
    }
  });
}

// ==================== 内部实现 ====================

function submitImageTask(params: {
  shot_id: string;
  take_id: string;
  prompt: string;
  frame_type: string;
  seed?: number;
}): string {
  // 复用任务引擎的 image.generate handler：直接提交任务
  const task = submitTask({
    task_type: 'image.generate',
    queue: 'GPU-IMAGE',
    input: { ...params },
    idempotency_key: `take:${params.take_id}`,
  });
  return task.id;
}

/** 同步跑一批首尾帧（直接在流水线任务内执行，便于统计） */
async function runStoryboardBatch(
  ctx: { setProgress(p: number, s?: string): void; log(m: string, l?: 'info' | 'warn' | 'error'): void; throwIfCancelled(): void; task: { id: string } },
  shotIds: string[],
  frameMode: 'first_last' | 'first_only' | 'key',
  pipelineId?: string,
): Promise<{ mediaIds: string[]; succeeded: number; failed: number; errors: Array<{ code: string; message: string }> }> {
  const mediaIds: string[] = [];
  const errors: Array<{ code: string; message: string }> = [];
  let succeeded = 0;
  let failed = 0;
  const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
  const frameTypes: Array<'first' | 'last' | 'key'> = frameMode === 'first_last' ? ['first', 'last'] : [frameMode === 'key' ? 'key' : 'first'];

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    ctx.setProgress(Math.round((i / Math.max(1, shots.length)) * 95), `首尾帧 ${i + 1}/${shots.length}：${shot.title ?? shot.id}`);
    ctx.throwIfCancelled();
    if (pipelineId) await waitIfPaused(ctx, pipelineId);
    for (const frameType of frameTypes) {
      // 幂等：已有该镜头的该类帧候选则跳过（暂停恢复/重跑不重复生成）
      const existing = col<StoryboardTake>('storyboard_takes')
        .find((t) => t.shot_id === shot.id && t.frame_type === frameType && t.image_media_id != null).length;
      if (existing > 0) {
        ctx.log(`镜头「${shot.title ?? shot.id}」${frameType} 已有 ${existing} 个候选，跳过`);
        succeeded += existing;
        continue;
      }
      try {
        const prompt = frameType === 'last' ? (shot.last_frame_prompt ?? shot.first_frame_prompt ?? '') : (shot.first_frame_prompt ?? '');
        const chars = shotRefs(shot);
        const sceneContext = shotSceneContext(shot);
        const sceneCamera = sceneContext.version?.scene_graph_json.cameras[0];
        const assembled = assemblePrompt({
          characters: chars,
          assets: [],
          scene: sceneContext.scene ? {
            name: sceneContext.scene.name,
            mode: sceneContext.scene.scene_mode,
            camera: sceneCamera?.name,
          } : undefined,
          shotLanguage: shot.shot_language_json,
        });
        // 尾帧以首帧为参考图派生（图生图），保证人物/构图连续（PRD FR-G2）
        const referenceImageMediaId = frameType === 'last'
          ? (lockedFrameMedia(shot.id, 'first') ?? lastGeneratedFirstFrame.get(shot.id))
          : undefined;
        const result = await genImage({
          prompt: [prompt, assembled].filter(Boolean).join('；'),
          characters: chars,
          referenceImageMediaId,
          referenceImageMediaIds: [...sceneEffectReferenceIds(sceneContext.version), ...shotIdentityRefs(shot)],
          shotSize: shot.shot_language_json.shot_size,
          lighting: shot.shot_language_json.lighting,
          caption: `${shot.shot_language_json.shot_size ?? ''}｜${shot.title ?? ''}`,
          frameLabel: `SHOT ${shot.order_no}${frameType === 'last' ? '-LAST' : frameType === 'key' ? '-KEY' : '-FIRST'}`,
          provenanceTaskId: ctx.task.id,
          provenancePrompt: prompt,
        });
        const take = col<StoryboardTake>('storyboard_takes').insert({
          id: newId('take'),
          created_at: nowIso(),
          updated_at: nowIso(),
          shot_id: shot.id,
          frame_type: frameType,
          prompt,
          image_media_id: result.media_id,
          seed: result.seed,
          model_id: null,
          approval_status: 'candidate',
        } as StoryboardTake);
        mediaIds.push(result.media_id);
        if (frameType === 'first') lastGeneratedFirstFrame.set(shot.id, result.media_id);
        succeeded += 1;
        ctx.log(`镜头「${shot.title ?? shot.id}」${frameType} 已生成（take ${take.id}）`);
      } catch (err) {
        failed += 1;
        errors.push({ code: 'STORYBOARD_FAILED', message: `镜头「${shot.title ?? shot.id}」${frameType}：${(err as Error).message}` });
        ctx.log(`镜头「${shot.title ?? shot.id}」${frameType} 失败：${(err as Error).message}`, 'warn');
      }
    }
  }
  return { mediaIds, succeeded, failed, errors };
}

/** 同步跑一批视频 */
async function runVideoBatch(
  ctx: { setProgress(p: number, s?: string): void; log(m: string, l?: 'info' | 'warn' | 'error'): void; throwIfCancelled(): void; task: { id: string } },
  project: Project,
  shotIds: string[],
  profile: ProductionProfile,
  pipelineId?: string,
) {
  const mediaIds: string[] = [];
  const perShot: ShotVideoResult[] = [];
  const errors: Array<{ code: string; message: string }> = [];
  let succeeded = 0;
  let failed = 0;
  const shots = shotIds.map((id) => col<Shot>('shots').get(id)).filter(Boolean) as Shot[];
  const model = resolveVideoModelForProject(project.id, profile.video_model_id ?? undefined);
  const mode = profile.video_mode;
  const candidates = shotVideoCandidates(project.id, shotIds);

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    ctx.setProgress(Math.round((i / Math.max(1, shots.length)) * 95), `视频 ${i + 1}/${shots.length}：${shot.title ?? shot.id}`);
    ctx.throwIfCancelled();
    if (pipelineId) await waitIfPaused(ctx, pipelineId);
    // 幂等：该镜头已有成功的视频产物则跳过（暂停恢复/重跑不重复生成）
    try {
      const existing = await findUsableShotVideo(project.workspace_id, candidates.get(shot.id) ?? []);
      if (existing) {
        perShot.push({ shot_id: shot.id, ...existing });
        ctx.log(`镜头「${shot.title ?? shot.id}」已有视频产物，跳过`);
        succeeded += 1;
        continue;
      }
      const fps = shot.fps || 24;
      const sec = shot.duration_frames / fps;
      const aligned = alignDurationToModel(model, sec);
      const first = lockedFrame(shot.id, 'first');
      const last = mode === 'first_last' ? lockedFrame(shot.id, 'last') : undefined;
      if (mode !== 't2v' && !first) throw new Error('缺少已锁定的首帧');
      if (mode === 'first_last' && !last) throw new Error('缺少已锁定的尾帧');
      assertVideoCapability(model, { durationSec: aligned.durationSec, needFirstFrame: mode !== 't2v', needLastFrame: mode === 'first_last' });
      const chars = shotRefs(shot);
      const assembled = assemblePrompt({ characters: chars, assets: [], shotLanguage: shot.shot_language_json });
      const result = await genVideo({
        prompt: [shot.motion_prompt ?? shot.first_frame_prompt ?? shot.title ?? '', assembled].filter(Boolean).join('；'),
        motion: shot.motion_prompt ?? shot.shot_language_json.camera_move,
        duration: aligned.durationSec,
        fps,
        baseImageMediaId: first,
        lastImageMediaId: last,
        provenanceTaskId: ctx.task.id,
        provenanceModelId: model.id,
      });
      mediaIds.push(result.media_id);
      perShot.push({ shot_id: shot.id, media_id: result.media_id, duration: result.duration });
      succeeded += 1;
      ctx.log(`镜头「${shot.title ?? shot.id}」视频完成（${result.duration}s）`);
    } catch (err) {
      failed += 1;
      const message = (err as Error).message;
      perShot.push({ shot_id: shot.id, error: message });
      errors.push({ code: 'VIDEO_FAILED', message: `镜头「${shot.title ?? shot.id}」：${message}` });
      ctx.log(`镜头「${shot.title ?? shot.id}」失败：${message}`, 'warn');
    }
  }
  return { mediaIds, perShot, succeeded, failed, errors };
}
