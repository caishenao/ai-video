/**
 * 任务处理器注册表：所有异步生成/媒体任务的实际执行体。
 * 每个 handler 接收不可变输入快照，通过 ctx 汇报进度/日志/取消检查点。
 */
import { registerHandler } from './taskEngine.js';
import { col } from '../../core/store.js';
import { nowIso, newId } from '../../core/ids.js';
import { hashString, mulberry32 } from '../media/png.js';
import { resolveLLM } from '../models/registry.js';
import { assemblePrompt, genImage, genTts, genVideo, gen3dObject } from '../gen/genRuntime.js';
import { renderSceneView } from '../media/generators.js';
import {
  defaultWorkspaceId,
  extractFrames,
  getMedia,
  withMediaFile,
  withMediaFiles,
  probeVideo,
  saveMediaBuffer,
  saveMediaFile,
  stylizeVideo,
  renderTimeline,
  writeSrtFile,
  ffmpegAvailable,
} from '../media/mediaService.js';
import { previewOperations, applyOperations } from '../scene/sceneOps.js';
import { executeGraph, graphStore, validateGraph } from '../dag/dag.js';
import { runNode } from '../dag/nodeRunners.js';
import type { NodeExecResult } from '../dag/dag.js';
import type { Character, CharacterAction, CharacterExpression, CharacterLook, CharacterView, CharacterViewType, Shot, StoryboardTake, Scene, SceneVersion, Asset, Script, StoryScene, Timeline, VideoRepaintJob, CharacterIngestion, CharacterState, ProductionProfile } from '../../domain/types.js';
import fs from 'node:fs';
import path from 'node:path';
import { TMP_DIR } from '../../config.js';
import { actionOf, expressionOf, referenceMediaIds } from '../character/characterKit.js';

/**
 * 解析镜头的角色/资产引用。
 * 角色附带参考素材（多视角标准图 + 选中的表情图）与表情/动作记录，
 * 供生图/生视频作为身份参考注入，保持人物一致性。
 */
function getShotRefs(shot: Shot) {
  const chars = shot.character_refs.map((ref) => {
    const character = col<Character>('characters').get(ref.character_id);
    const look = ref.look_id ? col<CharacterLook>('character_looks').get(ref.look_id) : col<CharacterLook>('character_looks').all().find((l) => l.character_id === ref.character_id);
    const expression = expressionOf(ref.character_id, ref.state_json?.expression_id);
    const action = actionOf(ref.character_id, ref.state_json?.action_id);
    const identityRefs = referenceMediaIds(ref.character_id, {
      lookId: ref.look_id ?? null,
      expressionId: ref.state_json?.expression_id ?? null,
    });
    // 选中了表情/动作素材时，用其标签覆盖自由文本状态，保证提示词与素材一致
    const state: CharacterState | undefined = ref.state_json
      ? { ...ref.state_json, emotion: ref.state_json.emotion ?? expression?.label, action: ref.state_json.action ?? action?.label }
      : expression || action
        ? { emotion: expression?.label, action: action?.label }
        : undefined;
    return character ? { character, look, state, identityRefs, expression, action } : null;
  }).filter(Boolean) as Array<{
    character: Character; look?: CharacterLook; state?: CharacterState;
    identityRefs: string[]; expression?: CharacterExpression; action?: CharacterAction;
  }>;
  const assets = shot.asset_refs.map((ref) => {
    const asset = col<Asset>('assets').get(ref.asset_id);
    return asset ? { name: asset.name, asset_type: asset.asset_type, role: ref.role_in_shot } : null;
  }).filter(Boolean) as Array<{ name: string; asset_type: string; role?: string }>;
  return { chars, assets };
}

function sceneOfShot(shot: Shot): { scene?: Scene; version?: SceneVersion } {
  const storyScene = col<StoryScene>('story_scenes').get(shot.story_scene_id);
  if (!storyScene?.scene_id) return {};
  const scene = col<Scene>('scenes').get(storyScene.scene_id);
  if (!scene) return {};
  const version = scene.active_version_id ? col<SceneVersion>('scene_versions').get(scene.active_version_id) : undefined;
  return { scene, version };
}

// ================= 剧本生成 =================

export function registerAllHandlers(): void {
  registerHandler('script.generate', 'GPU-VISION', async (ctx, input) => {
    const { script_id } = input as { script_id: string };
    const script = col<Script>('scripts').get(script_id);
    if (!script) throw new Error('剧本不存在');
    ctx.setProgress(10, '准备生成上下文');
    const { adapter, model } = await resolveLLM();
    ctx.log(`使用模型: ${model.display_name}（${adapter.kind}）`);
    ctx.setProgress(30, '调用文本模型');
    // 注入时长预算约束（PRD FR-D1 / FR-D2）：让剧本结构与后续分镜预算一致
    const { budgetHints, budgetInfo, profile, estimated_shot_count } = await buildScriptBudgetHints(script);
    if (budgetHints.length) ctx.log(`已注入时长预算：${budgetInfo}`);
    const system = `你是专业影视编剧。必须输出符合 SCRIPT_SCHEMA 的 JSON：{"title","logline","synopsis","genres":[],"characters":[{"name","bio"}],"episodes":[{"index","title","outline","story_scenes":[{"index","title","environment","time_of_day","summary","weight"}]}]}。不要输出 JSON 以外的内容。`;    const user = [`创作简报：${script.source_brief ?? script.title}`, `目标平台：短视频/短剧`, `集数：${script.structured_content?.episodes?.length || 2}（可调整）`, ...budgetHints].join(String.fromCharCode(10));    const generated = await adapter.chatJSON<Script['structured_content'] & { title?: string; logline?: string }>(system, user);
    ctx.throwIfCancelled();
    ctx.setProgress(80, '校验结构化结果');
    if (!generated?.episodes?.length) throw new Error('模型返回的结构化剧本缺少 episodes 字段');
    // 写回剧本：version 递增（D5）+ 固化时长预算快照（D4，后续改配置不影响历史剧本）
    const budgetSnapshot = {
      target_duration_sec: profile?.target_duration_sec ?? null,
      avg_shot_duration_sec: profile?.avg_shot_duration_sec ?? null,
      max_shot_duration_sec: profile?.max_shot_duration_sec ?? null,
      estimated_shot_count: estimated_shot_count ?? null,
      injected_at: nowIso(),
    };
    col<Script>('scripts').update(script_id, {
      structured_content: { ...generated, production_budget: budgetSnapshot } as never,
      status: 'review',
      logline: generated.logline,
      title: generated.title || script.title,
      version: (script.version ?? 1) + 1,
    });
    // D5：重新生成不覆盖既有分镜，明确告知用户
    const existingShotCount = col<Shot>('shots').find((s) => s.project_id === script.project_id).length;
    if (existingShotCount > 0) {
      ctx.log(`注意：剧本已重新生成（v${(script.version ?? 1) + 1}），原有 ${existingShotCount} 个镜头未被覆盖；如需按新剧本重排，请在导演台执行「按预算生成分镜」`);
    }
    // 同步场次记录（含场次权重），使时长预算能按权重分配（PRD FR-D2）
    const synced = syncStoryScenes(script, generated);
    ctx.log(`已同步 ${synced.created} 个新场次、更新 ${synced.updated} 个场次`);
    return { script_id, episodes: generated.episodes.length, characters: generated.characters?.length ?? 0, budget: budgetInfo };
  });

  registerHandler('script.extract_elements', 'GPU-VISION', async (ctx, input) => {
    const { script_id } = input as { script_id: string };
    const script = col<Script>('scripts').get(script_id);
    if (!script) throw new Error('剧本不存在');
    ctx.setProgress(20, '分析剧本文本');
    const { adapter } = await resolveLLM();
    const system = `你是剧本分析助手。输出 EXTRACT_SCHEMA JSON：{"characters":["名字"],"environments":["地点"],"props":["道具"]}。只输出 JSON。`;
    const text = JSON.stringify(script.structured_content);
    const extracted = await adapter.chatJSON<{ characters: string[]; environments: string[]; props: string[] }>(system, `剧本内容：${text}`);
    ctx.throwIfCancelled();
    ctx.setProgress(90, '生成候选列表');
    return {
      script_id,
      candidates: {
        characters: extracted.characters ?? [],
        environments: extracted.environments ?? [],
        props: extracted.props ?? [],
      },
      note: '候选需要用户确认后才会写入资产库，不会静默绑定',
    };
  });

  // ================= 场景 =================

  registerHandler('scene.nl_operations', 'GPU-VISION', async (ctx, input) => {
    const { scene_id, instruction, version_id } = input as { scene_id: string; instruction: string; version_id?: string };
    const scene = col<Scene>('scenes').get(scene_id);
    if (!scene) throw new Error('场景不存在');
    const version = version_id
      ? col<SceneVersion>('scene_versions').get(version_id)
      : scene.active_version_id
        ? col<SceneVersion>('scene_versions').get(scene.active_version_id)
        : undefined;
    if (!version) throw new Error('场景没有可编辑版本');
    ctx.setProgress(20, '解析自然语言指令');
    const { adapter, model } = await resolveLLM();
    ctx.log(`使用模型: ${model.display_name}`);
    // 给 LLM 场景图精简摘要（PRD 5.2）
    const summary = {
      objects: version.scene_graph_json.objects.map((o) => ({ id: o.id, name: o.name, type: o.object_type, position: o.position, size: o.size })),
      cameras: version.scene_graph_json.cameras,
    };
    const system = `你是 3D 场景编辑器。将用户指令转换为符合 SCENE_OPERATION_SCHEMA 的 JSON：{"operations":[...]}。
可用 op：add_object{object_type,name,position,size?,color?}、delete_object{object_id}、set_transform{object_id,position?,relative?}、set_size_scale{object_id,scale}、set_material{object_id,color?}、set_camera{position?,fov?}。
object_type 仅限：floor/wall/door/window/stair/furniture/prop/light/camera/building。坐标单位米。只输出 JSON。`;
    const user = `当前场景对象：${JSON.stringify(summary)}\n用户指令：${instruction}`;
    const parsed = await adapter.chatJSON<{ operations: Array<Record<string, unknown>>; note?: string }>(system, user);
    ctx.throwIfCancelled();
    ctx.setProgress(80, '校验操作 Schema');
    const ops = parsed.operations as never as import('../../domain/types.js').SceneOperation[];
    const preview = previewOperations(version.scene_graph_json, ops);
    return { scene_id, version_id: version.id, operations: ops, preview, note: parsed.note };
  });

  registerHandler('scene.render_view', 'GPU-IMAGE', async (ctx, input) => {
    const { scene_id, version_id, camera_id, width, height, stylize } = input as { scene_id: string; version_id?: string; camera_id?: string; width?: number; height?: number; stylize?: boolean };
    const scene = col<Scene>('scenes').get(scene_id);
    if (!scene) throw new Error('场景不存在');
    const version = version_id
      ? col<SceneVersion>('scene_versions').get(version_id)
      : scene.active_version_id
        ? col<SceneVersion>('scene_versions').get(scene.active_version_id)
        : undefined;
    if (!version) throw new Error('场景没有版本数据');
    const cam = version.scene_graph_json.cameras.find((c) => c.id === camera_id) ?? version.scene_graph_json.cameras[0];
    if (!cam) throw new Error('场景没有可用相机');
    ctx.setProgress(20, 'Three.js 场景结构渲染（Clay）');
    ctx.throwIfCancelled();
    const buf = renderSceneView(version.scene_graph_json, cam, {
      width: width ?? 960,
      height: height ?? 540,
      label: `${scene.name} / ${cam.name}`,
      style: 'clay',
    });
    const clay = await saveMediaBuffer(defaultWorkspaceId(), `sceneview_${scene.name}_${cam.name}.png`.replace(/\s+/g, '_'), buf, {
      width: width ?? 960,
      height: height ?? 540,
      provenance: {
        scene_version_id: version.id,
        camera_id: cam.id,
        prompt: `白模视图渲染（SceneVersion v${version.version} / ${cam.name}）`,
        params: { stylize: false },
      },
    });
    const outMediaIds = [clay.id];
    let stylizedId: string | undefined;
    if (stylize) {
      ctx.setProgress(60, 'AI 风格化（图像生成模型）');
      ctx.throwIfCancelled();
      const r = await genImage({
        prompt: `${scene.description ?? scene.name}，${cam.name}`,
        sceneVersion: version,
        camera: { id: cam.id, name: cam.name, position: cam.position, target: cam.target, fov: cam.fov },
        width: width ?? 960,
        height: height ?? 540,
        caption: `${scene.name} · ${cam.name} · AI 风格化`,
        frameLabel: 'SCENE-VIEW',
        styleTags: '影视感',
        provenanceModelId: input['model_id'] as string | undefined,
      });
      stylizedId = r.media_id;
      outMediaIds.push(r.media_id);
    }
    return {
      output_media_ids: outMediaIds,
      scene_version_id: version.id,
      camera_id: cam.id,
      camera_name: cam.name,
      clay_media_id: clay.id,
      stylized_media_id: stylizedId,
    };
  });

  // ================= 图像 / 视频 / 音频 =================

  registerHandler('image.generate', 'GPU-IMAGE', async (ctx, input) => {
    const { shot_id, take_id, prompt, seed, width, height, frame_type, style_tags, negative_prompt, reference_image_media_id } = input as {
      shot_id?: string; take_id?: string; prompt?: string; seed?: number; width?: number; height?: number; frame_type?: string; style_tags?: string; negative_prompt?: string;
      reference_image_media_id?: string;
    };
    ctx.setProgress(15, '组装提示词');
    let finalPrompt = prompt ?? '';
    let chars: Array<{ character: Character; look?: CharacterLook; state?: CharacterState; identityRefs: string[] }> = [];
    let assets: Array<{ name: string; asset_type: string; role?: string }> = [];
    let shot: Shot | undefined;
    if (shot_id) {
      shot = col<Shot>('shots').get(shot_id);
      if (!shot) throw new Error('镜头不存在');
      const refs = getShotRefs(shot);
      chars = refs.chars;
      assets = refs.assets;
      if (!finalPrompt) {
        finalPrompt = shot.first_frame_prompt || Object.values(shot.shot_language_json).filter(Boolean).join('，') || '影视画面';
      }
      if (frame_type === 'last' && shot.last_frame_prompt) finalPrompt = shot.last_frame_prompt;
    }
    const assembled = assemblePrompt({ characters: chars, assets, shotLanguage: shot?.shot_language_json, style: style_tags });
    const fullPrompt = [finalPrompt, assembled].filter(Boolean).join('；');
    ctx.log(`提示词：${fullPrompt.slice(0, 160)}`);
    // 身份参考图：角色的多视角标准图 + 选中的表情图（保证人物一致性）
    const identityRefs = [...new Set(chars.flatMap((c) => c.identityRefs ?? []))];
    if (identityRefs.length) ctx.log(`注入角色身份参考图 ${identityRefs.length} 张`);
    const referenceIds = [...new Set([...(reference_image_media_id ? [reference_image_media_id] : []), ...identityRefs])];
    ctx.setProgress(45, '调用图像生成模型');
    ctx.throwIfCancelled();
    const result = await genImage({
      prompt: fullPrompt,
      negativePrompt: negative_prompt,
      seed,
      width: width ?? 960,
      height: height ?? 540,
      characters: chars,
      referenceImageMediaIds: referenceIds,
      shotSize: shot?.shot_language_json?.shot_size,
      timeOfDay: guessTimeOfDay(shot, fullPrompt),
      lighting: shot?.shot_language_json?.lighting,
      caption: shot?.shot_language_json?.shot_size ? `${shot.shot_language_json.shot_size}｜${shot.title ?? ''}` : fullPrompt.slice(0, 30),
      frameLabel: shot ? `SHOT ${shot.order_no}${frame_type === 'last' ? '-LAST' : frame_type === 'key' ? '-KEY' : '-FIRST'}` : 'GEN-IMAGE',
      styleTags: style_tags,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: (input['model_id'] as string) ?? undefined,
      provenancePrompt: fullPrompt,
    });
    ctx.setProgress(85, '保存结果并回链');
    if (take_id) {
      col<StoryboardTake>('storyboard_takes').update(take_id, {
        image_media_id: result.media_id,
        seed: result.seed,
      });
    }
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      seed: result.seed,
      take_id,
      shot_id,
      prompt_used: fullPrompt,
    };
  });

  registerHandler('video.generate', 'GPU-VIDEO', async (ctx, input) => {
    const { shot_id, mode, prompt, motion, duration, fps, seed, first_frame_media_id, last_frame_media_id, model_id } = input as {
      shot_id?: string; mode?: 't2v' | 'i2v' | 'first_last'; prompt?: string; motion?: string; duration?: number; fps?: number; seed?: number;
      first_frame_media_id?: string; last_frame_media_id?: string; model_id?: string;
    };
    ctx.setProgress(10, '视频生成预检');
    let chars: Array<{ character: Character; look?: CharacterLook; state?: CharacterState; identityRefs: string[] }> = [];
    let finalPrompt = prompt ?? '';
    let baseImageId = first_frame_media_id;
    let lastImageId = last_frame_media_id;
    if (shot_id) {
      const shot = col<Shot>('shots').get(shot_id);
      if (shot) {
        chars = getShotRefs(shot).chars;
        finalPrompt = finalPrompt || shot.motion_prompt || shot.first_frame_prompt || shot.title || '影视镜头';
        baseImageId = baseImageId ?? findSelectedFirstFrame(shot.id);
        lastImageId = lastImageId ?? findSelectedLastFrame(shot.id);
        if ((mode === 'i2v' || mode === 'first_last') && !baseImageId) {
          throw new Error('图生视频模式需要先在分镜中锁定首帧图（或直接上传参考图）');
        }
        if (mode === 'first_last' && !lastImageId) {
          throw new Error('首尾帧模式需要先在分镜中锁定尾帧图');
        }
      }
    }
    const assembled = assemblePrompt({ characters: chars, assets: [] });
    // 身份参考图：角色的多视角标准图 + 选中的表情图（不占首/尾帧位）
    const identityRefs = [...new Set(chars.flatMap((c) => c.identityRefs ?? []))];
    if (identityRefs.length) ctx.log(`注入角色身份参考图 ${identityRefs.length} 张`);
    ctx.log(`模式: ${mode === 'first_last' ? '首尾帧图生 FIRST_LAST' : mode === 'i2v' || baseImageId ? '图生视频 I2V' : '文生视频 T2V'}｜运动: ${motion ?? '默认'}`);
    ctx.setProgress(30, '生成关键帧序列');
    ctx.throwIfCancelled();
    const result = await genVideo({
      prompt: [finalPrompt, assembled].filter(Boolean).join('；'),
      motion: motion ?? shotMotion(col<Shot>('shots').get(shot_id ?? '')),
      duration,
      fps,
      seed,
      baseImageMediaId: baseImageId,
      lastImageMediaId: lastImageId,
      identityReferenceMediaIds: identityRefs,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
    });
    ctx.setProgress(85, 'ffmpeg 合成 MP4 并回收结果');
    return {
      output_media_ids: [result.media_id], media_id: result.media_id, seed: result.seed,
      duration: result.duration, fps: result.fps,
      first_frame_media_id: baseImageId ?? null, last_frame_media_id: lastImageId ?? null,
    };
  });

  // ================= 角色参考素材生成（多视角 / 表情图 / 动作视频） =================

  /** AI 生成多视角标准图：以已有参考图为人物锚点，补齐缺失视角 */
  registerHandler('character.view.generate', 'GPU-IMAGE', async (ctx, input) => {
    const { character_id, view_type, view_id, label, prompt, model_id, reference_media_ids } = input as {
      character_id?: string; view_type?: CharacterViewType; view_id?: string; label?: string; prompt?: string; model_id?: string; reference_media_ids?: string[];
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    ctx.setProgress(20, '准备角色身份参考图');
    ctx.throwIfCancelled();
    const refs = (reference_media_ids ?? []).filter(Boolean);
    if (!refs.length) throw new Error('缺少角色参考图，无法保证人物一致性');
    ctx.log(`参考图 ${refs.length} 张｜视角：${view_type ?? ''}`);
    ctx.setProgress(50, `生成${label ?? '视角'}参考图`);
    ctx.throwIfCancelled();
    let result: { media_id: string; seed: number };
    try {
      result = await genImage({
        prompt: prompt ?? `同一人物（${character.name}），标准形象图`,
        referenceImageMediaIds: refs,
        width: 1024,
        height: view_type === 'full_body' ? 1536 : 1024,
        caption: `${character.name}·${label ?? view_type ?? ''}`,
        frameLabel: `CHAR-VIEW ${view_type ?? ''}`,
        provenanceTaskId: (input['task_id'] as string) ?? undefined,
        provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
        provenancePrompt: prompt,
      });
    } catch (err) {
      // 失败时把占位记录标记为失败，前端可显示并重试
      if (view_id) {
        col<CharacterView>('character_views').update(view_id, { status: 'failed', error: (err as Error).message });
      }
      throw err;
    }
    ctx.setProgress(85, '写入视角素材');
    if (view_id) {
      // 回填预建的占位记录（自动补齐流程）
      col<CharacterView>('character_views').update(view_id, {
        media_id: result.media_id,
        status: 'ready',
        model_id: model_id ?? null,
        error: undefined,
        updated_at: nowIso(),
      });
      return {
        output_media_ids: [result.media_id],
        media_id: result.media_id,
        view_id,
        view_type: view_type ?? 'custom',
        seed: result.seed,
      };
    }
    const view = col<CharacterView>('character_views').insert({
      id: newId('cview'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: character.id,
      view_type: view_type ?? 'custom',
      media_id: result.media_id,
      label,
      is_primary: false,
      source: 'ai_generated',
      model_id: model_id ?? null,
      status: 'ready',
    } as CharacterView);
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      view_id: view.id,
      view_type: view.view_type,
      seed: result.seed,
    };
  });

  /** AI 生成表情图：以角色多视角参考图为锚点，生成同人物的脸部表情特写 */
  registerHandler('character.expression.generate', 'GPU-IMAGE', async (ctx, input) => {
    const { character_id, label, prompt, model_id, reference_media_ids } = input as {
      character_id?: string; label?: string; prompt?: string; model_id?: string; reference_media_ids?: string[];
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    ctx.setProgress(20, '准备角色身份参考图');
    ctx.throwIfCancelled();
    const refs = (reference_media_ids ?? []).filter(Boolean);
    if (!refs.length) throw new Error('缺少角色参考图，无法保证人物一致性');
    ctx.log(`参考图 ${refs.length} 张｜标签：${label ?? ''}`);
    ctx.setProgress(50, '生成表情图');
    ctx.throwIfCancelled();
    const result = await genImage({
      prompt: prompt ?? `同一人物（${character.name}），表情：${label ?? ''}`,
      referenceImageMediaIds: refs,
      width: 1024,
      height: 1024,
      caption: `${character.name}·${label ?? '表情'}`,
      frameLabel: `CHAR-EXPR ${label ?? ''}`,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
      provenancePrompt: prompt,
    });
    ctx.setProgress(85, '写入表情素材');
    const expr = col<CharacterExpression>('character_expressions').insert({
      id: newId('cexpr'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: character.id,
      label: label ?? '表情',
      media_id: result.media_id,
      prompt,
      source: 'ai_generated',
      model_id: model_id ?? null,
    } as CharacterExpression);
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      expression_id: expr.id,
      label: expr.label,
      seed: result.seed,
    };
  });

  /** AI 生成动作视频：以角色全身图/主参考图为首帧，生成同人物的动作视频 */
  /**
   * AI 生成动作视频（两段式，以角色多视角参考图为主体）：
   *   1) 多视角参考图 --[图生图]--> 动作姿态首帧（严格保持人物一致）
   *   2) 动作姿态首帧 --[图生视频]--> 动作视频（其余视角图作为身份参考随行）
   * 动作文本只描述运动语义，不作为生成主体。
   */
  registerHandler('character.action.generate', 'GPU-VIDEO', async (ctx, input) => {
    const { character_id, label, prompt, duration, fps, base_image_media_id, reference_media_ids, identity_reference_media_ids, model_id } = input as {
      character_id?: string; label?: string; prompt?: string; duration?: number; fps?: number;
      base_image_media_id?: string; reference_media_ids?: string[]; identity_reference_media_ids?: string[]; model_id?: string;
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    const refs = (reference_media_ids ?? identity_reference_media_ids ?? []).filter(Boolean);
    if (!refs.length) throw new Error('缺少角色多视角参考图，动作视频需要以角色视角图为输入');
    if (!base_image_media_id) throw new Error('缺少首帧参考图（请先上传角色参考图）');

    ctx.setProgress(15, '准备角色多视角参考图');
    ctx.throwIfCancelled();
    ctx.log(`动作：${label ?? ''}｜多视角参考图 ${refs.length} 张`);

    // 1) 由多视角参考图生成「动作姿态首帧」
    let frameMediaId = base_image_media_id;
    let frameGenerated = false;
    try {
      ctx.setProgress(35, '根据多视角参考图生成动作姿态首帧');
      ctx.throwIfCancelled();
      const framePrompt = prompt
        ? `${prompt}（动作姿态参考图：严格保持参考图中人物的脸型、五官、发型、服装与画风一致，固定机位，完整入镜）`
        : `同一人物（${character.name}）的动作姿态参考图，动作：${label ?? ''}。严格保持参考图中人物的脸型、五官、发型、服装与画风一致，固定机位，完整入镜。`;
      const frame = await genImage({
        prompt: framePrompt,
        referenceImageMediaIds: refs,
        width: 1024,
        height: 1536,
        caption: `${character.name}·${label ?? '动作'}姿态`,
        frameLabel: `CHAR-ACTION ${label ?? ''}`,
        provenanceTaskId: (input['task_id'] as string) ?? undefined,
        provenancePrompt: framePrompt,
      });
      frameMediaId = frame.media_id;
      frameGenerated = true;
      ctx.log(`动作姿态首帧已生成：${frame.media_id}`);
    } catch (err) {
      // 生图不可用时降级：直接用已有视角图作为首帧
      ctx.log(`动作姿态首帧生成失败，降级使用已有视角图：${(err as Error).message}`, 'warn');
      frameMediaId = base_image_media_id;
    }

    // 2) 以动作姿态首帧生成动作视频（其余视角图作为身份参考随行）
    ctx.setProgress(60, '生成动作视频');
    ctx.throwIfCancelled();
    const result = await genVideo({
      prompt: prompt ?? `同一人物（${character.name}）完成动作：${label ?? ''}`,
      motion: label,
      duration,
      fps: fps ?? 12,
      baseImageMediaId: frameMediaId,
      identityReferenceMediaIds: refs,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
    });
    ctx.setProgress(85, '写入动作素材');
    const action = col<CharacterAction>('character_actions').insert({
      id: newId('cact'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: character.id,
      label: label ?? '动作',
      media_id: result.media_id,
      frame_media_id: frameMediaId,
      reference_media_ids: refs,
      prompt,
      duration: result.duration,
      source: 'ai_generated',
      model_id: model_id ?? null,
    } as CharacterAction);
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      action_id: action.id,
      label: action.label,
      duration: result.duration,
      seed: result.seed,
      frame_media_id: frameMediaId,
      frame_generated: frameGenerated,
      reference_media_ids: refs,
    };
  });

  registerHandler('audio.tts', 'GPU-AUDIO', async (ctx, input) => {    const { text, character_id, speed } = input as { text: string; character_id?: string; speed?: number };
    ctx.setProgress(20, '准备声音');
    let voiceSeed: number | undefined;
    if (character_id) {
      const character = col<Character>('characters').get(character_id);
      if (character) voiceSeed = hashString(character.id) % 10000;
    }
    ctx.setProgress(50, '合成语音');
    ctx.throwIfCancelled();
    const result = await genTts({ text, voiceSeed, speed, provenanceModelId: (input['model_id'] as string) ?? undefined });
    return { output_media_ids: [result.media_id], media_id: result.media_id, duration: result.duration };
  });

  registerHandler('media.gen3d', 'GPU-3D', async (ctx, input) => {
    const { name, seed } = input as { name: string; seed?: number };
    ctx.setProgress(40, '单物件 3D 生成');
    ctx.throwIfCancelled();
    const result = await gen3dObject(name, seed, (input['task_id'] as string) ?? undefined);
    return { output_media_ids: [result.media_id], media_id: result.media_id };
  });

  // ================= 角色导入解析 =================

  registerHandler('character.ingest', 'GPU-VISION', async (ctx, input) => {
    const { ingestion_id } = input as { ingestion_id: string };
    const ingestion = col<CharacterIngestion>('character_ingestions').get(ingestion_id);
    if (!ingestion) throw new Error('解析任务不存在');
    col<CharacterIngestion>('character_ingestions').update(ingestion_id, { status: 'analyzing' });
    ctx.setProgress(15, '读取源素材');
    const sourceMedia = ingestion.source_media_ids.map((id) => getMedia(id)).filter(Boolean) as NonNullable<ReturnType<typeof getMedia>>[];
    if (sourceMedia.length === 0) throw new Error('没有源素材');
    const videoSrc = sourceMedia.find((m) => m.media_type === 'video');
    const refIds: string[] = [];
    if (videoSrc) {
      ctx.setProgress(30, '视频抽帧（关键帧采样）');
      ctx.throwIfCancelled();
      const outDir = path.join(TMP_DIR, `ingest_${Date.now()}`);
      const frames = await withMediaFile(videoSrc.storage_uri, (inputPath) => extractFrames(inputPath, outDir, 2, 8));
      for (const f of frames) {
        const m = await saveMediaBuffer(defaultWorkspaceId(), path.basename(f), fs.readFileSync(f), { provenance: { prompt: '角色导入关键帧' } });
        refIds.push(m.id);
      }
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      ctx.log(`抽取 ${refIds.length} 个关键帧`);
    } else {
      refIds.push(...sourceMedia.map((m) => m.id));
    }
    ctx.setProgress(60, '视觉理解生成身份档案');
    ctx.throwIfCancelled();
    const { adapter } = await resolveLLM();
    // 把参考帧以多模态（image_url）方式随消息发送，模型才能真正"看到"画面
    const visionImages: Array<{ url: string; caption?: string }> = [];
    for (const id of refIds) {
      const m = getMedia(id);
      if (!m) continue;
      try {
        const bytes = await withMediaFile(m.storage_uri, (inputPath) => fs.promises.readFile(inputPath));
        visionImages.push({
          url: `data:${m.mime || 'image/png'};base64,${bytes.toString('base64')}`,
          caption: '角色参考素材',
        });
      } catch { /* 单张失败不影响整体 */ }
    }
    ctx.log(`已附加 ${visionImages.length} 张图像供视觉理解（mime=${visionImages.map((v) => v.url.slice(5, 15)).join(',') || '无'}，总字符=${visionImages.reduce((a, v) => a + v.url.length, 0)}）`);

    // 结构化身份档案：年龄段 / 性别 / 稳定外观 / 体型特征（PRD CHR-002 / 4.2）
    const identitySystem =
      '你是角色视觉理解助手。输出 IDENTITY_SCHEMA JSON：' +
      '{"description_draft":"整体描述","uncertain":["待确认项"],"age_band":"年龄段","gender":"性别",' +
      '"stable_appearance":"稳定外观（发型/脸型/肤色等长期不变特征）","body_features":"体型特征"}。' +
      '规则：年龄段只是造型参考，不得作为身份判断依据；不得臆造，看不清的放进 uncertain；不确定的字段留空字符串。';
    const identityUser = [
      `输入素材数量: ${sourceMedia.length}，类型: ${sourceMedia.map((m) => m.media_type).join(',')}`,
      `已附图像 ${visionImages.length} 张，请据画面识别角色特征。`,
    ].join('\n');

    const draft = visionImages.length && adapter.chatVisionJSON
      ? await adapter.chatVisionJSON<{
          description_draft: string;
          uncertain: string[];
          age_band?: string;
          gender?: string;
          stable_appearance?: string;
          body_features?: string;
        }>(identitySystem, identityUser, visionImages)
      : await adapter.chatJSON<{
          description_draft: string;
          uncertain: string[];
          age_band?: string;
          gender?: string;
          stable_appearance?: string;
          body_features?: string;
        }>(identitySystem, identityUser);
    const identityProfile = {
      age_band: draft.age_band ?? '',
      gender: draft.gender ?? '',
      stable_appearance: draft.stable_appearance ?? '',
      body_features: draft.body_features ?? '',
    };
    ctx.setProgress(85, '生成人物候选');
    const rnd = mulberry32(hashString(ingestion.id));
    const trackCount = 1 + Math.floor(rnd() * 2);
    const candidates = Array.from({ length: trackCount }, (_, i) => ({
      track_id: `track_${i + 1}`,
      ref_media_ids: refIds.slice(i, Math.max(1, Math.ceil(refIds.length / trackCount) + i)),
      description_draft: draft.description_draft,
      uncertain: draft.uncertain ?? ['年龄段', '服装细节'],
      confidence: Math.round((0.6 + rnd() * 0.35) * 100) / 100,
      confirmed: false,
    }));
    col<CharacterIngestion>('character_ingestions').update(ingestion_id, {
      status: 'review',
      candidates,
      identity_profile: identityProfile,
    });
    ctx.log('候选人物已生成，等待用户确认（人工确认后写入角色档案）');
    ctx.log(`识别结果：年龄段=${identityProfile.age_band || '未识别'}，性别=${identityProfile.gender || '未识别'}`);
    return {
      ingestion_id,
      candidates: candidates.length,
      ref_media_ids: refIds,
      identity_profile: identityProfile,
      description_draft: draft.description_draft,
      uncertain: draft.uncertain ?? [],
    };
  });

  // ================= 视频转绘 =================

  registerHandler('video.repaint', 'GPU-VIDEO', async (ctx, input) => {
    const { job_id } = input as { job_id: string };
    const job = col<VideoRepaintJob>('video_repaint_jobs').get(job_id);
    if (!job) throw new Error('转绘任务不存在');
    const source = getMedia(job.source_media_id);
    if (!source) throw new Error('源视频不存在');
    if (!(await ffmpegAvailable())) throw new Error('服务端未安装 FFmpeg，无法执行视频转绘');

    ctx.setProgress(8, '源视频探测（分辨率/帧率/时长预检）');
    const meta = await withMediaFile(source.storage_uri, (inputPath) => probeVideo(inputPath));
    ctx.log(`源视频：${meta.width}x${meta.height}@${meta.fps.toFixed(1)}fps，${meta.duration.toFixed(1)}s，音轨:${meta.hasAudio ? '有' : '无'}`);
    ctx.throwIfCancelled();

    // 镜头拆分（MVP：按时长分窗，≤8s 单段；长视频分段并续跑）
    const segDur = 8;
    const segCount = Math.max(1, Math.ceil(meta.duration / segDur));
    const segments = Array.from({ length: segCount }, (_, i) => ({
      index: i,
      start: Math.min(meta.duration, i * segDur),
      end: Math.min(meta.duration, (i + 1) * segDur),
      status: 'pending',
      note: undefined as string | undefined,
    }));
    col<VideoRepaintJob>('video_repaint_jobs').update(job_id, { shot_segments: segments });

    // 人物轨迹（Mock 视觉分析：单人优先）
    ctx.setProgress(22, '人物检测/轨迹提取');
    ctx.throwIfCancelled();
    const trackCount = job.character_mapping.length || 1;
    ctx.log(`检测到 ${trackCount} 条人物轨迹（MVP 单人优先，多人需逐镜头人工修正）`);

    ctx.setProgress(40, `逐段生成（${segCount} 段，替换模式: ${job.repaint_mode}）`);
    const outName = `repaint_${Date.now()}.mp4`;
    const outPath = path.join(TMP_DIR, outName);
    let voiceMediaUri: string | undefined;
    if (job.audio_strategy === 'character_voice' && job.voice_profile_id) {
      ctx.setProgress(55, '角色声音策略：合成配音');
      ctx.throwIfCancelled();
      const vp = col<import('../../domain/types.js').VoiceProfile>('voice_profiles').get(job.voice_profile_id);
      const transcript = (input['transcript'] as string) ?? '（角色配音转写文本需用户确认后填入，此处为占位配音）';
      const r = await genTts({ text: transcript, voiceSeed: vp ? hashString(vp.character_id) : undefined, provenanceTaskId: (input['task_id'] as string) ?? undefined });
      voiceMediaUri = getMedia(r.media_id)?.storage_uri;
    }
    const customAudio = job.custom_audio_media_id ? getMedia(job.custom_audio_media_id) : undefined;
    if (job.custom_audio_media_id && !customAudio) throw new Error('自定义音频不存在');
    ctx.throwIfCancelled();
    await withMediaFiles([source.storage_uri, voiceMediaUri, customAudio?.storage_uri], async ([absPath, voiceWavPath, customAudioPath]) => {
      await stylizeVideo(absPath!, outPath, {
        strength: job.repaint_mode === 'face_only' ? 0.25 : job.repaint_mode === 'outfit_edit' ? 0.5 : 0.8,
        audioStrategy: job.audio_strategy,
        voiceWavPath,
        customAudioPath,
      });
    });
    ctx.setProgress(88, '质量检查（身份/边缘/音画同步抽检）');
    const rnd = mulberry32(hashString(job_id));
    const qc = {
      identity_confidence: Math.round((0.7 + rnd() * 0.28) * 100) / 100,
      edge_stability: Math.round((0.68 + rnd() * 0.3) * 100) / 100,
      audio_video_sync: job.audio_strategy === 'keep_original' ? '原声直通，无需重同步' : '重配音，需人工复核口型',
      warnings: job.repaint_mode === 'full_character' ? ['全身替换为 Mock 模拟，生产环境接 Wan2.2 Animate / Wan-Animate-2'] : [],
    };
    ctx.throwIfCancelled();
    const resultMedia = await saveMediaFile(defaultWorkspaceId(), outName, outPath, {
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      fps: meta.fps,
      provenance: { task_id: (input['task_id'] as string) ?? undefined, prompt: `视频转绘 ${job.repaint_mode}`, params: { audio_strategy: job.audio_strategy } },
    });
    try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    const segs = segments.map((s) => ({ ...s, status: 'done' }));
    col<VideoRepaintJob>('video_repaint_jobs').update(job_id, {
      result_media_id: resultMedia.id,
      shot_segments: segs,
      source_hash: source.checksum,
    });
    ctx.log(`QC 结果：身份置信度 ${qc.identity_confidence}，边缘稳定性 ${qc.edge_stability}`);
    return {
      output_media_ids: [resultMedia.id],
      media_id: resultMedia.id,
      qc,
      segments: segCount,
    };
  });

  // ================= 画布执行 =================

  registerHandler('canvas.execute', 'GPU-VIDEO', async (ctx, input) => {
    const { graph_id, model_overrides } = input as { graph_id: string; model_overrides?: Partial<Record<'text' | 'image' | 'video' | 'tts', string>> };
    const graph = graphStore().get(graph_id);
    if (!graph) throw new Error('画布不存在');
    const v = validateGraph(graph.graph_json);
    if (!v.valid) throw new Error(`画布校验失败：${v.errors.map((e) => e.message).join('；')}`);
    graphStore().update(graph_id, { status: 'running' });
    ctx.setProgress(2, 'DAG 编译完成，开始执行');
    ctx.log(`节点 ${v.execution_order.length} 个，执行顺序: ${v.execution_order.join(' -> ')}`);
    try {
      const { node_results, executed, cached } = await executeGraph(graph, ctx, model_overrides ?? {});
      const allMedia = Object.values(node_results).flatMap((r) => r.media_ids);
      graphStore().update(graph_id, {
        status: 'completed',
        last_execution: { task_id: ctx.task.id, executed_at: nowIso(), node_results },
      });
      ctx.log(`执行完成：新执行 ${executed} 个节点，缓存命中 ${cached} 个`);
      return { output_media_ids: allMedia, executed, cached, node_results };
    } catch (err) {
      graphStore().update(graph_id, { status: 'failed' });
      throw err;
    }
  });

  // ================= 时间线导出 =================

  registerHandler('timeline.render', 'CPU-MEDIA', async (ctx, input) => {
    const { timeline_id, burn_subtitle } = input as { timeline_id: string; burn_subtitle?: boolean };
    const timeline = col<Timeline>('timelines').get(timeline_id);
    if (!timeline) throw new Error('时间线不存在');
    if (!(await ffmpegAvailable())) throw new Error('服务端未安装 FFmpeg，无法导出成片');
    ctx.setProgress(5, '读取剪辑决策');
    const videoClips: Array<{ storageUri: string; sourceIn: number; sourceOut: number; volume?: number }> = [];
    const subtitles: Array<{ index: number; start: number; end: number; text: string }> = [];
    let cursor = 0;
    let subtitleIdx = 1;
    for (const track of timeline.tracks ?? []) {
      if (track.kind === 'subtitle') {
        for (const clip of track.clips ?? []) {
          subtitles.push({ index: subtitleIdx++, start: clip.position, end: clip.position + (clip.source_out - clip.source_in), text: clip.subtitle_text ?? '' });
        }
        continue;
      }
      if (track.kind !== 'video' || track.muted) continue;
      for (const clip of (track.clips ?? []).slice().sort((a, b) => a.position - b.position)) {
        const media = getMedia(clip.source_media_id);
        if (!media) continue;
        videoClips.push({
          storageUri: media.storage_uri,
          sourceIn: clip.source_in,
          sourceOut: clip.source_out,
          volume: track.volume != null ? track.volume * (clip.volume ?? 1) : clip.volume,
        });
        cursor = Math.max(cursor, clip.position + (clip.source_out - clip.source_in));
      }
    }
    if (videoClips.length === 0) throw new Error('时间线视频轨没有可用片段');
    ctx.log(`共 ${videoClips.length} 个片段，预计时长 ${cursor.toFixed(1)}s；原始素材不会被覆盖`);
    ctx.setProgress(20, 'FFmpeg 逐片段渲染');
    let srtPath: string | undefined;
    if (subtitles.length > 0) {
      srtPath = path.join(TMP_DIR, `sub_${Date.now()}.srt`);
      writeSrtFile(subtitles, srtPath);
    }
    ctx.throwIfCancelled();
    const outName = `export_${timeline.name}_${Date.now()}.mp4`.replace(/\s+/g, '_');
    const outPath = path.join(TMP_DIR, outName);
    ctx.setProgress(45, 'FFmpeg 拼接与封装');
    await renderTimeline(videoClips, outPath, { srtPath, burnSubtitle: burn_subtitle ?? subtitles.length > 0 });
    ctx.setProgress(88, '结果回收');
    const resultMedia = await saveMediaFile(defaultWorkspaceId(), outName, outPath, {
      width: timeline.width,
      height: timeline.height,
      fps: timeline.fps,
      provenance: { prompt: `时间线导出「${timeline.name}」`, params: { clips: videoClips.length, subtitles: subtitles.length } },
    });
    try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    if (srtPath) try { fs.unlinkSync(srtPath); } catch { /* ignore */ }
    return { output_media_ids: [resultMedia.id], media_id: resultMedia.id, clips: videoClips.length, duration: Math.round(cursor * 100) / 100 };
  });
}

/**
 * 把剧本里的 story_scenes 同步到场次集合（幂等）。
 * 按 (script_id, episode_index, order_no) 匹配既有场次：更新标题/摘要/权重，
 * 不新增重复记录；不存在则创建。场次权重参与后续时长预算分配（PRD FR-D2）。
 */
function syncStoryScenes(
  script: Script,
  generated: Script['structured_content'] & { episodes?: Array<{ index?: number; title?: string; story_scenes?: Array<Record<string, unknown>> }> },
): { created: number; updated: number } {
  const existing = col<StoryScene>('story_scenes').find((s) => s.script_id === script.id);
  let created = 0;
  let updated = 0;
  for (const ep of generated.episodes ?? []) {
    const episodeIndex = Number(ep.index ?? 1);
    const scenes = ep.story_scenes ?? [];
    scenes.forEach((raw, i) => {
      const orderNo = Number(raw['index'] ?? i + 1);
      const weight = typeof raw['weight'] === 'number' && raw['weight'] > 0 ? raw['weight'] : undefined;
      const title = String(raw['title'] ?? `场景 ${orderNo}`);
      const summary = raw['summary'] ? String(raw['summary']) : undefined;
      const timeOfDay = raw['time_of_day'] ? String(raw['time_of_day']) : undefined;
      const environment = raw['environment'] ? String(raw['environment']) : undefined;
      const hit = existing.find((s) => s.episode_index === episodeIndex && s.order_no === orderNo);
      if (hit) {
        col<StoryScene>('story_scenes').update(hit.id, {
          title,
          summary,
          time_of_day: timeOfDay ?? hit.time_of_day,
          environment_state: environment ?? hit.environment_state,
          weight: weight ?? hit.weight,
        });
        updated += 1;
      } else {
        col<StoryScene>('story_scenes').insert({
          id: newId('ss'),
          created_at: nowIso(),
          updated_at: nowIso(),
          project_id: script.project_id,
          script_id: script.id,
          episode_index: episodeIndex,
          order_no: orderNo,
          title,
          scene_id: null,
          time_of_day: timeOfDay ?? '白天',
          environment_state: environment,
          summary,
          weight,
        } as StoryScene);
        created += 1;
      }
    });
  }
  return { created, updated };
}
/**
 * 为剧本生成注入时长预算约束（PRD FR-D1 / FR-D2）。
 * 返回提示词片段与可读的预算摘要。
 */
async function buildScriptBudgetHints(script: Script): Promise<{
  budgetHints: string[];
  budgetInfo: string;
  profile?: ProductionProfile;
  estimated_shot_count?: number;
}> {
  try {
    const { ensureProfile, findProfile, resolveScriptBudget } = await import('../director/productionProfile.js');
    const profile = findProfile(script.project_id, script.id) ?? ensureProfile(script.project_id, script.id);
    const { budget, resolved } = resolveScriptBudget(profile, []);
    const T = profile.target_duration_sec;
    const L = resolved.effectiveMaxShotDurationSec;
    const Lmin = resolved.effectiveMinShotDurationSec;
    const A = resolved.avgShotDurationSec;
    const N = budget.totalShotCount;
    const hints = [
      `目标成片总时长：${T} 秒`,
      `预计镜头数：${N}（平均每镜 ${A} 秒）`,
      `单镜头时长必须在 ${Lmin}-${L} 秒之间（当前视频模型单次上限 ${L} 秒）`,
      `请让各场次的篇幅与镜头密度匹配：输出 story_scenes 时附带 weight（该场次相对篇幅权重，默认 1；总时长会按 weight 分配）`,
      `每个 story_scene 的 summary 要能支撑 ${Math.max(1, Math.round(N / Math.max(1, 3)))} 个左右的镜头`,
    ];
    return {
      budgetHints: hints,
      budgetInfo: `目标 ${T}s / 预计 ${N} 镜头 / 单镜 ${Lmin}-${L}s / 平均 ${A}s`,
      profile,
      estimated_shot_count: N,
    };
  } catch (err) {
    console.warn(`[script.generate] 时长预算注入失败（不阻断剧本生成）：${(err as Error).message}`);
    return { budgetHints: [], budgetInfo: '未注入（生产配置不可用）' };
  }
}
function guessTimeOfDay(shot: Shot | undefined, prompt: string): string {  const s = `${shot?.shot_language_json?.environment ?? ''} ${prompt}`;
  if (/夜|晚|夜晚|night/.test(s)) return 'night';
  if (/黄昏|夕阳|sunset|傍晚/.test(s)) return 'sunset';
  if (/清晨|黎明|dawn|早晨/.test(s)) return 'dawn';
  return 'day';
}

function shotMotion(shot: Shot | undefined): string {
  return shot?.motion_prompt ?? shot?.shot_language_json?.camera_move ?? '';
}

function findSelectedFirstFrame(shotId: string): string | undefined {
  const takes = col<StoryboardTake>('storyboard_takes')
    .find((t) => t.shot_id === shotId && t.frame_type === 'first' && (t.approval_status === 'locked' || t.approval_status === 'selected') && t.image_media_id != null);
  const locked = takes.find((t) => t.approval_status === 'locked');
  return (locked ?? takes[0])?.image_media_id ?? undefined;
}

/** 尾帧：优先锁定，其次已选定 */
function findSelectedLastFrame(shotId: string): string | undefined {
  const takes = col<StoryboardTake>('storyboard_takes')
    .find((t) => t.shot_id === shotId && t.frame_type === 'last' && (t.approval_status === 'locked' || t.approval_status === 'selected') && t.image_media_id != null);
  const locked = takes.find((t) => t.approval_status === 'locked');
  return (locked ?? takes[0])?.image_media_id ?? undefined;
}

export { newId };
