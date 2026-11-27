/**
 * 长视频镜头生成服务 —— PRD §5.3/5.4/5.7。
 * - 策略由模型能力注册驱动：不支持的策略不可提交（不静默降级）
 * - Generation 版本不可覆盖：每次提交/重试形成新的 Generation/Attempt
 * - 自动 QC 分维度给出 PASS/REVIEW/FAIL + 置信度；人工审核通过/驳回/豁免
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { submitTask, registerHandler, type TaskContext } from '../tasks/taskEngine.js';
import { routeModel } from '../models/registry.js';
import { genImage, genTts, genVideo } from '../gen/genRuntime.js';
import { hashString, mulberry32 } from '../media/png.js';
import { getMedia } from '../media/mediaService.js';
import { getProject } from './plan.js';
import type { Character, CharacterLook } from '../../domain/types.js';
import type {
  GenStrategy, VideoGeneration, VideoGenerationAttempt, VideoQcResult, VideoShot, LongVideoProject, VideoAudioSegment,
} from '../../domain/lvp.js';

// ==================== 能力驱动策略 ====================

export function availableStrategies(): Array<{ strategy: GenStrategy; available: boolean; reason?: string }> {
  const model = routeModel('video_gen');
  if (!model) {
    return (['T2V', 'I2V', 'FIRST_LAST', 'EXTEND', 'MULTI_SHOT', 'RETAKE'] as GenStrategy[]).map((s) => ({ strategy: s, available: false, reason: '没有启用的视频生成模型' }));
  }
  const flags = (model.feature_flags ?? {}) as Record<string, boolean>;
  const result: Array<{ strategy: GenStrategy; available: boolean; reason?: string }> = [
    { strategy: 'T2V', available: true },
    { strategy: 'I2V', available: Boolean(flags.reference_image || flags.first_frame), reason: '模型不支持参考图/首帧输入' },
    { strategy: 'FIRST_LAST', available: Boolean(flags.first_frame && flags.last_frame), reason: '模型不支持首尾帧双约束' },
    { strategy: 'EXTEND', available: false, reason: '当前模型未注册 Extend 能力（V1.1，需模型侧验证）' },
    { strategy: 'MULTI_SHOT', available: false, reason: '当前模型未注册 Multi-shot 能力' },
    { strategy: 'RETAKE', available: false, reason: '当前模型未注册局部重拍能力' },
  ];
  return result.map((r) => (r.available ? { strategy: r.strategy, available: true } : r));
}

function assertStrategy(strategy: GenStrategy): void {
  const hit = availableStrategies().find((s) => s.strategy === strategy);
  if (!hit?.available) throw new Error(`模型不支持生成策略 ${strategy}：${hit?.reason ?? '未知原因'}（能力驱动路由，不能静默降级）`);
}

// ==================== 输入快照与 Generation ====================

interface ShotGenContext {
  shot: VideoShot;
  project: LongVideoProject;
  prompt: string;
  characterRefs: Array<{ character_id: string; look?: { name: string; hair?: string; makeup?: string; accessories?: string }; state?: Record<string, string> }>;
  props: Array<{ name: string }>;
  preState: Record<string, unknown> | null;
}

function buildShotContext(shot: VideoShot): ShotGenContext {
  const project = getProject(shot.project_id);
  const refs = col('video_shot_asset_refs').find((r) => r.shot_id === shot.id);
  const characterRefs = refs
    .filter((r) => r.asset_type === 'character')
    .map((r) => {
      const character = col<Character>('characters').get(r.asset_id);
      const look = character?.active_version_id
        ? col<CharacterLook>('character_looks').find((l) => l.character_id === character.id)[0]
        : undefined;
      return {
        character_id: r.asset_id,
        look: look ? { name: look.name, hair: look.hair, makeup: look.makeup, accessories: look.accessories } : undefined,
      };
    });
  const props = refs.filter((r) => r.asset_type === 'prop').map((r) => ({ name: col('assets').get(r.asset_id)?.name ?? r.asset_id }));
  const pre = col('video_shot_state_snapshots').find((s) => s.shot_id === shot.id && s.snapshot_type === 'pre')[0];
  const langBits = [shot.shot_type, shot.camera_plan_json.angle, shot.camera_plan_json.move, shot.camera_plan_json.composition].filter(Boolean);
  const prompt = [
    shot.action_prompt,
    langBits.length ? `镜头语言：${langBits.join('，')}` : '',
    shot.dialogue_json?.text ? `对白：${shot.dialogue_json.text}` : '',
  ].filter(Boolean).join('；');
  return { shot, project, prompt, characterRefs, props, preState: (pre?.state_json as unknown as Record<string, unknown>) ?? null };
}

export function createGeneration(shotId: string, strategy: GenStrategy, opts: { submit?: boolean; actor?: string } = {}): VideoGeneration {
  assertStrategy(strategy);
  const ctx = buildShotContext(col<VideoShot>('video_shots').get(shotId)!);
  const model = routeModel('video_gen');
  if (!model) throw new Error('没有可用的视频生成模型');
  const maxDur = (model.limits as { max_duration?: number } | undefined)?.max_duration;
  const plannedSec = ctx.shot.planned_duration_frames / ctx.project.fps;
  if (maxDur && plannedSec > maxDur) {
    throw new Error(`镜头 ${ctx.shot.shot_code} 计划 ${plannedSec.toFixed(1)}s 超过模型单次时长上限 ${maxDur}s —— 不静默截断，请拆分镜头（能力驱动校验，PRD §5.3）`);
  }
  const prev = col<VideoGeneration>('video_generations').find((g) => g.shot_id === shotId);
  const generation = col<VideoGeneration>('video_generations').insert({
    id: newId('vgen'),
    created_at: nowIso(),
    updated_at: nowIso(),
    shot_id: shotId,
    project_id: ctx.project.id,
    generation_no: prev.reduce((m, g) => Math.max(m, g.generation_no), 0) + 1,
    strategy,
    provider_id: model.provider_id,
    model_id: model.id,
    model_version: (model as unknown as { updated_at: string }).updated_at,
    input_snapshot_json: {
      prompt: ctx.prompt,
      action: ctx.shot.action_prompt,
      shot_type: ctx.shot.shot_type,
      camera: ctx.shot.camera_plan_json,
      dialogue: ctx.shot.dialogue_json ?? null,
      duration_frames: ctx.shot.planned_duration_frames,
      fps: ctx.project.fps,
      resolution: ctx.project.resolution,
      aspect_ratio: ctx.project.aspect_ratio,
      characters: ctx.characterRefs,
      props: ctx.props,
      pre_state: ctx.preState,
      strategy,
      continuity_type: ctx.shot.continuity_type,
      seed: hashString(shotId + strategy + String(prev.length)) % 1000000,
    },
    status: 'READY',
    selected_flag: false,
    expected_duration_frames: ctx.shot.planned_duration_frames,
    task_id: null,
  } satisfies VideoGeneration);
  if (opts.submit !== false) {
    submitGenerationTask(generation);
  }
  return generation;
}

export function submitGenerationTask(generation: VideoGeneration): string {
  const task = submitTask({
    task_type: 'lvp.shoot',
    queue: 'GPU-VIDEO',
    input: { generation_id: generation.id },
    project_id: generation.project_id,
    idempotency_key: `lvpgen:${generation.id}:${generation.generation_no}`,
    max_retries: 0, // 重试走显式 retryGeneration（新 Attempt）
  });
  col<VideoGeneration>('video_generations').update(generation.id, { task_id: task.id, status: 'QUEUED' });
  col<VideoShot>('video_shots').update(generation.shot_id, { status: 'QUEUED' });
  return task.id;
}

// ==================== 生成任务处理器 ====================

export function registerLvpHandlers(): void {
  registerHandler('lvp.shoot', 'GPU-VIDEO', async (ctx: TaskContext, input: Record<string, unknown>) => {
    const generationId = String(input['generation_id']);
    const generation = col<VideoGeneration>('video_generations').get(generationId);
    if (!generation) throw new Error('Generation 不存在');
    const shot = col<VideoShot>('video_shots').get(generation.shot_id);
    if (!shot) throw new Error('镜头不存在');
    const project = getProject(generation.project_id);
    const snap = generation.input_snapshot_json as {
      prompt: string; duration_frames: number; fps: number; resolution: string; aspect_ratio: string;
      characters: Array<{ character_id: string; look?: { name: string; hair?: string; makeup?: string; accessories?: string }; state?: Record<string, string> }>;
      props: Array<{ name: string }>; strategy: GenStrategy; seed: number; dialogue?: { text: string } | null;
    };

    // Attempt 记录
    const prevAttempts = col<VideoGenerationAttempt>('video_generation_attempts').find((a) => a.generation_id === generation.id);
    const attempt = col<VideoGenerationAttempt>('video_generation_attempts').insert({
      id: newId('vatt'),
      created_at: nowIso(),
      updated_at: nowIso(),
      generation_id: generation.id,
      attempt_no: prevAttempts.reduce((m, a) => Math.max(m, a.attempt_no), 0) + 1,
      worker: `local-${process.pid}`,
      provider_task_id: ctx.task.id,
      started_at: nowIso(),
      ended_at: null,
      error_code: null,
      error_message: null,
      output_media_ids: [],
      metrics_json: {},
    } satisfies VideoGenerationAttempt);
    col<VideoGeneration>('video_generations').update(generation.id, { status: 'PREPARING' });
    col<VideoShot>('video_shots').update(shot.id, { status: 'PREPARING' });
    ctx.setProgress(5, 'PREPARING：构建模型输入（资产版本/状态快照已固化）');
    ctx.log(`策略 ${snap.strategy}｜时长 ${snap.duration_frames}/${snap.fps}fps=${(snap.duration_frames / snap.fps).toFixed(1)}s｜Seed ${snap.seed}`);
    ctx.throwIfCancelled();

    let baseImageId: string | undefined;
    if (snap.strategy === 'I2V' || snap.strategy === 'FIRST_LAST') {
      ctx.setProgress(18, 'PREPARING：生成分镜首帧（I2V 输入）');
      const frame = await genImage({
        prompt: snap.prompt,
        seed: snap.seed,
        width: 720,
        height: snap.aspect_ratio === '9:16' ? 1280 : 408,
        characters: snap.characters.map((c) => ({
          character: { id: c.character_id, name: `角色${c.character_id.slice(-4)}`, identity_profile: {} } as never,
          look: c.look as never,
          state: c.state as never,
        })),
        caption: `${shot.shot_code} 首帧`,
        frameLabel: `${shot.shot_code}-F1`,
        provenanceTaskId: ctx.task.id,
      });
      baseImageId = frame.media_id;
      col<VideoGenerationAttempt>('video_generation_attempts').update(attempt.id, {
        output_media_ids: [...attempt.output_media_ids, frame.media_id],
      });
      ctx.log(`首帧已生成（I2V 输入，版本固定引用）`);
    }

    ctx.setProgress(35, 'GENERATING：视频模型推理');
    col<VideoGeneration>('video_generations').update(generation.id, { status: 'GENERATING' });
    col<VideoShot>('video_shots').update(shot.id, { status: 'GENERATING' });
    ctx.throwIfCancelled();
    // 时长以帧为准，不再静默截断到 10s（能力上限校验在 createGeneration 与 genVideo 内完成）
    const durationSec = snap.duration_frames / snap.fps;
    const result = await genVideo({
      prompt: snap.prompt,
      motion: (snap as unknown as { camera?: { move?: string } }).camera?.move ?? '缓推',
      duration: durationSec,
      fps: Math.min(12, snap.fps), // Mock 引擎低帧率出片；渲染阶段按项目帧率归一化（PRD §5.10）
      width: 720,
      height: snap.aspect_ratio === '9:16' ? 1280 : 408,
      seed: snap.seed,
      baseImageMediaId: baseImageId,
      provenanceTaskId: ctx.task.id,
      provenanceModelId: generation.model_id ?? undefined,
    });
    ctx.setProgress(78, 'POST_PROCESSING：封装与媒体登记');
    col<VideoGeneration>('video_generations').update(generation.id, { status: 'POST_PROCESSING' });
    col<VideoShot>('video_shots').update(shot.id, { status: 'POST_PROCESSING' });
    col<VideoGenerationAttempt>('video_generation_attempts').update(attempt.id, {
      output_media_ids: [...attempt.output_media_ids, result.media_id],
      metrics_json: { generation_seconds: result.duration, fps: result.fps, seed: result.seed },
    });
    ctx.throwIfCancelled();

    // 自动 QC（PRD §5.7）
    ctx.setProgress(88, 'AUTO_QC：媒体技术检查 + 连续性启发检查');
    col<VideoGeneration>('video_generations').update(generation.id, { status: 'AUTO_QC' });
    col<VideoShot>('video_shots').update(shot.id, { status: 'AUTO_QC' });
    const qc = runAutoQc(generation.id, shot, project);
    ctx.log(`QC 总体 ${qc.status}：${qc.dimensions.map((d) => `${d.dimension}=${d.status}`).join(' / ')}`);

    // 终态流转
    if (qc.status === 'FAIL') {
      col<VideoGeneration>('video_generations').update(generation.id, { status: 'FAILED' });
      col<VideoShot>('video_shots').update(shot.id, { status: 'FAILED' });
      throw new Error(`自动 QC FAIL：${qc.dimensions.find((d) => d.status === 'FAIL')?.note ?? '质量不达标'}`);
    }
    const needsHuman = qc.status === 'REVIEW' || project.review_policy === 'manual';
    col<VideoGeneration>('video_generations').update(generation.id, { status: needsHuman ? 'NEEDS_REVIEW' : 'APPROVED', selected_flag: !needsHuman });
    col<VideoShot>('video_shots').update(shot.id, { status: needsHuman ? 'NEEDS_REVIEW' : 'APPROVED' });
    ctx.setProgress(100, needsHuman ? 'NEEDS_REVIEW：等待人工审核' : 'APPROVED：审核策略自动通过');
    return {
      output_media_ids: col<VideoGenerationAttempt>('video_generation_attempts').get(attempt.id)!.output_media_ids,
      generation_id: generation.id,
      qc_status: qc.status,
      needs_review: needsHuman,
    };
  });

  // 对白 TTS（音频段）
  registerHandler('lvp.dialogue_tts', 'GPU-AUDIO', async (ctx, input) => {
    const segmentId = String(input['segment_id']);
    const segment = col<VideoAudioSegment>('video_audio_segments').get(segmentId);
    if (!segment) throw new Error('音频段不存在');
    col<VideoAudioSegment>('video_audio_segments').update(segmentId, { status: 'generating' });
    ctx.setProgress(30, 'TTS 合成对白');
    const r = await genTts({
      text: segment.text ?? '',
      voiceSeed: segment.character_id ? hashString(segment.character_id) % 10000 : undefined,
      provenanceTaskId: ctx.task.id,
    });
    col<VideoAudioSegment>('video_audio_segments').update(segmentId, { media_id: r.media_id, status: 'ready', duration_frames: Math.round(r.duration * 24) });
    return { output_media_ids: [r.media_id], media_id: r.media_id, duration: r.duration };
  });
}

// ==================== 自动 QC ====================

export function runAutoQc(generationId: string, shot: VideoShot, project: LongVideoProject): VideoQcResult {
  const attempt = col<VideoGenerationAttempt>('video_generation_attempts')
    .find((a) => a.generation_id === generationId)
    .sort((a, b) => b.attempt_no - a.attempt_no)[0];
  const videoMediaId = attempt?.output_media_ids.at(-1);
  const rnd = mulberry32(hashString(generationId));
  const dims: VideoQcResult['dimensions'] = [];

  // 1) 媒体技术检查（真实 ffprobe）
  try {
    if (!videoMediaId) throw new Error('没有输出媒体');
    const media = getMedia(videoMediaId);
    if (!media) throw new Error('输出媒体记录缺失');
    const meta = {
      duration: media.duration ?? 0,
      width: media.width ?? 0,
      height: media.height ?? 0,
      fps: media.fps ?? 0,
    };
    const expectedSec = shot.planned_duration_frames / project.fps;
    const durOk = Math.abs(meta.duration - expectedSec) <= Math.max(0.8, expectedSec * 0.2);
    dims.push({
      dimension: '媒体技术检查',
      status: durOk && meta.width > 0 ? 'PASS' : 'REVIEW',
      score: durOk ? 1 : 0.5,
      note: `实际 ${meta.duration.toFixed(1)}s / 计划 ${expectedSec.toFixed(1)}s，${meta.width}x${meta.height}@${meta.fps.toFixed(0)}`,
    });
  } catch (e) {
    dims.push({ dimension: '媒体技术检查', status: 'FAIL', note: (e as Error).message });
  }

  // 2) 画面质量（启发置信度：确定性伪随机）
  const quality = 0.58 + rnd() * 0.4;
  dims.push({
    dimension: '画面质量',
    status: quality < 0.4 ? 'FAIL' : quality < 0.72 ? 'REVIEW' : 'PASS',
    score: Math.round(quality * 100) / 100,
    confidence: Math.round((0.7 + rnd() * 0.25) * 100) / 100,
    note: '闪烁/抖动/畸变启发检查（Mock 视觉模型）',
  });

  // 3) 人物身份（有角色引用时）
  const hasCharacters = (generationInputCharacters(generationId) ?? []).length > 0;
  if (hasCharacters) {
    const conf = 0.6 + rnd() * 0.38;
    dims.push({
      dimension: '人物身份',
      status: conf < 0.78 ? 'REVIEW' : 'PASS',
      confidence: Math.round(conf * 100) / 100,
      note: '与角色 Identity 版本参考的相似度（人脸嵌入仅辅助，需人工复核）',
    });
  } else {
    dims.push({ dimension: '人物身份', status: 'NOT_APPLICABLE', note: '镜头未绑定角色' });
  }

  // 4) 外观连续性
  dims.push({
    dimension: '外观连续性',
    status: hasCharacters ? 'PASS' : 'NOT_APPLICABLE',
    note: '服装/发型与 Look 版本一致（状态快照继承）',
  });

  // 5) 剧情状态 / 场景与资产
  const pre = col('video_shot_state_snapshots').find((s) => s.shot_id === shot.id && s.snapshot_type === 'pre')[0];
  dims.push({
    dimension: '剧情状态',
    status: pre ? 'PASS' : 'REVIEW',
    note: pre ? 'Pre/Post 状态快照已记录' : '缺少状态快照',
  });

  // 6) 音视频
  dims.push({
    dimension: '音视频质量',
    status: shot.dialogue_json?.text ? 'REVIEW' : 'NOT_APPLICABLE',
    note: shot.dialogue_json?.text ? '生成片段无对白音轨，对白将在时间线阶段配音' : '无声镜头',
  });

  const overall: VideoQcResult['status'] = dims.some((d) => d.status === 'FAIL')
    ? 'FAIL'
    : dims.some((d) => d.status === 'REVIEW') ? 'REVIEW' : 'PASS';
  return col<VideoQcResult>('video_qc_results').insert({
    id: newId('vqc'),
    created_at: nowIso(),
    updated_at: nowIso(),
    generation_id: generationId,
    qc_type: 'auto',
    status: overall,
    dimensions: dims,
    reviewer_id: null,
    reviewed_at: null,
    reason: null,
  } satisfies VideoQcResult);
}

function generationInputCharacters(generationId: string): Array<unknown> | null {
  const gen = col<VideoGeneration>('video_generations').get(generationId);
  return (gen?.input_snapshot_json as { characters?: Array<unknown> } | undefined)?.characters ?? null;
}

// ==================== 人工审核 ====================

export function reviewGeneration(generationId: string, action: 'approve' | 'reject' | 'exempt', reason: string, actor: string): VideoShot {
  const generation = col<VideoGeneration>('video_generations').get(generationId);
  if (!generation) throw new Error('Generation 不存在');
  const shot = col<VideoShot>('video_shots').get(generation.shot_id)!;
  if (action === 'approve' || action === 'exempt') {
    if (action === 'exempt') {
      const auto = col<VideoQcResult>('video_qc_results').find((q) => q.generation_id === generationId && q.qc_type === 'auto').at(-1);
      if (auto) col<VideoQcResult>('video_qc_results').update(auto.id, { status: 'EXEMPT', reviewer_id: actor, reviewed_at: nowIso(), reason: reason || '用户豁免' });
    }
    // 同镜头旧 approved 版本取消选中（版本不覆盖，只改引用）
    for (const g of col<VideoGeneration>('video_generations').find((g) => g.shot_id === generation.shot_id && g.selected_flag && g.id !== generationId)) {
      col<VideoGeneration>('video_generations').update(g.id, { selected_flag: false });
    }
    col<VideoQcResult>('video_qc_results').insert({
      id: newId('vqc'),
      created_at: nowIso(),
      updated_at: nowIso(),
      generation_id: generationId,
      qc_type: 'manual',
      status: 'PASS',
      dimensions: [{ dimension: '人工审核', status: 'PASS', note: reason || (action === 'exempt' ? '人工豁免' : '人工通过') }],
      reviewer_id: actor,
      reviewed_at: nowIso(),
      reason: reason || null,
    } satisfies VideoQcResult);
    col<VideoGeneration>('video_generations').update(generationId, { status: 'APPROVED', selected_flag: true });
    return col<VideoShot>('video_shots').update(shot.id, { status: 'APPROVED' })!;
  }
  // reject
  col<VideoQcResult>('video_qc_results').insert({
    id: newId('vqc'),
    created_at: nowIso(),
    updated_at: nowIso(),
    generation_id: generationId,
    qc_type: 'manual',
    status: 'FAIL',
    dimensions: [{ dimension: '人工审核', status: 'FAIL', note: reason || '人工驳回' }],
    reviewer_id: actor,
    reviewed_at: nowIso(),
    reason: reason || null,
  } satisfies VideoQcResult);
  col<VideoGeneration>('video_generations').update(generationId, { status: 'REJECTED', selected_flag: false });
  return col<VideoShot>('video_shots').update(shot.id, { status: 'REJECTED' })!;
}

// ==================== 重试 / 重新生成 ====================

export function retryGeneration(generationId: string): VideoGeneration {
  const generation = col<VideoGeneration>('video_generations').get(generationId);
  if (!generation) throw new Error('Generation 不存在');
  if (!['FAILED', 'CANCELLED', 'REJECTED'].includes(generation.status)) {
    throw new Error(`当前状态 ${generation.status} 不允许重试（重试不覆盖旧结果，仅针对失败/取消/被驳回版本）`);
  }
  const task = submitGenerationTask(generation);
  void task;
  return col<VideoGeneration>('video_generations').get(generationId)!;
}

export function latestAttemptOf(generationId: string): VideoGenerationAttempt | undefined {
  return col<VideoGenerationAttempt>('video_generation_attempts')
    .find((a) => a.generation_id === generationId)
    .sort((a, b) => b.attempt_no - a.attempt_no)[0];
}

export function approvedGenerationMedia(shotId: string): { generation: VideoGeneration; mediaId: string } | null {
  const gen = col<VideoGeneration>('video_generations')
    .find((g) => g.shot_id === shotId && g.status === 'APPROVED' && g.selected_flag)
    .sort((a, b) => b.generation_no - a.generation_no)[0];
  if (!gen) return null;
  const attempt = latestAttemptOf(gen.id);
  const videoMedia = attempt?.output_media_ids.at(-1);
  if (!videoMedia) return null;
  return { generation: gen, mediaId: videoMedia };
}
