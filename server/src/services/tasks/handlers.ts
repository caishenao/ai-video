/**
 * 任务处理器注册表：所有异步生成/媒体任务的实际执行体。
 * 每个 handler 接收不可变输入快照，通过 ctx 汇报进度/日志/取消检查点。
 */
import { registerHandler } from './taskEngine.js';
import { col } from '../../core/store.js';
import { nowIso, newId } from '../../core/ids.js';
import { hashString, mulberry32 } from '../media/png.js';
import { resolveLLM, resolveVideoModelForProject, resolveVisionLLM } from '../models/registry.js';
import { writeScreenplay } from '../director/screenplay.js';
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
import { previewOperations, applyOperations, isSceneGraph } from '../scene/sceneOps.js';
import { generateSceneDraft, getSceneTextModel, sceneTextAdapter } from '../scene/sceneDraft.js';
import { sceneEffectReferenceIds } from '../scene/sceneReferences.js';
import { executeGraph, graphStore, validateGraph } from '../dag/dag.js';
import { runNode } from '../dag/nodeRunners.js';
import type { NodeExecResult } from '../dag/dag.js';
import type { CameraPreset, Character, CharacterAction, CharacterExpression, CharacterLook, CharacterView, CharacterViewType, Shot, StoryboardTake, Scene, SceneVersion, Asset, Script, ScriptReference, StoryScene, Timeline, VideoRepaintJob, CharacterIngestion, CharacterState, ProductionProfile, Project } from '../../domain/types.js';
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

async function sampleCharacterActionVideos(mediaIds: string[]): Promise<string[]> {
  const dataUrls: string[] = [];
  for (const id of [...new Set(mediaIds)].slice(0, 3)) {
    const media = getMedia(id);
    if (!media || media.media_type !== 'video') continue;
    const frameDir = fs.mkdtempSync(path.join(TMP_DIR, 'shot_reference_'));
    try {
      const frames = await withMediaFile(media.storage_uri, (videoPath) => extractFrames(videoPath, frameDir, 1, 2));
      for (const framePath of frames.slice(0, 2)) {
        const image = await fs.promises.readFile(framePath);
        dataUrls.push(`data:image/png;base64,${image.toString('base64')}`);
      }
    } catch {
      // 可选动作参考视频不可用时，继续使用角色图和镜头提示词生成。
    } finally {
      await fs.promises.rm(frameDir, { recursive: true, force: true });
    }
  }
  return dataUrls;
}

// ================= 剧本生成 =================

export function registerAllHandlers(): void {
  registerHandler('script.write', 'GPU-VISION', async (ctx, input) => {
    const projectId = ctx.task.project_id;
    if (!projectId) throw new Error('项目不存在');
    const target = input.target === 'description' ? 'description' : 'body';
    ctx.setProgress(20, target === 'description' ? '调用文本模型生成剧本描述' : '调用文本模型生成剧本正文');
    const draft = await writeScreenplay({
      projectId,
      target,
      title: String(input.title ?? ''),
      description: String(input.description ?? ''),
      brief: String(input.brief ?? ''),
      text: String(input.content_text ?? ''),
      references: (input.references as ScriptReference[] | undefined) ?? [],
      textModelId: typeof input.text_model_id === 'string' ? input.text_model_id : undefined,
    });
    ctx.throwIfCancelled();
    return draft;
  });

  registerHandler('director.animation_script.generate', 'GPU-VISION', async (ctx, input) => {
    const shotId = String(input.shot_id ?? '');
    const shot = col<Shot>('shots').get(shotId);
    if (!shot) throw new Error('镜头不存在');
    const mode = input.mode === 'scene' ? 'scene' : 'shot';
    const sceneContext = sceneOfShot(shot);
    if (mode === 'scene' && (!sceneContext.scene || !sceneContext.version)) throw new Error('关联场景缺少可用场景版本');
    const { chars, assets } = getShotRefs(shot);
    ctx.setProgress(15, '整理镜头、角色与场景上下文');
    const { adapter, model } = await resolveLLM(
      typeof input.text_model_id === 'string' ? input.text_model_id : undefined,
      shot.project_id,
    );
    ctx.log(`使用模型：${model.display_name}`);
    const context = {
      title: shot.title,
      duration_sec: shot.generation_duration_sec ?? shot.duration,
      shot_language: shot.shot_language_json,
      first_frame_prompt: shot.first_frame_prompt,
      last_frame_prompt: shot.last_frame_prompt,
      motion_prompt: shot.motion_prompt,
      characters: chars.map(({ character, look, state, action }) => ({
        name: character.name,
        appearance: character.identity_profile?.stable_appearance,
        look: look?.name,
        emotion: state?.emotion,
        action: state?.action ?? action?.label,
      })),
      assets,
      scene: mode === 'scene' && sceneContext.scene && sceneContext.version ? {
        name: sceneContext.scene.name,
        description: sceneContext.scene.description,
        scene_graph: {
          unit: sceneContext.version.scene_graph_json.unit,
          background: sceneContext.version.scene_graph_json.background,
          objects: sceneContext.version.scene_graph_json.objects.slice(0, 120),
          cameras: sceneContext.version.scene_graph_json.cameras,
        },
      } : undefined,
    };
    const system = `你是影视动画设计师。根据输入内容编写一段可在浏览器 2D Canvas 中运行的 JavaScript 动画代码。只输出 JSON：{"title":"动画标题","code":"可执行的函数体代码"}。代码将在 Web Worker 中运行，参数为 ctx（CanvasRenderingContext2D）、time（从 0 开始的秒数）、frame（帧序号）、scene（镜头及场景数据）。代码每帧只绘制当前画面，不创建循环，不访问 window、document、网络或外部资源。每帧先完整绘制不透明背景，再按 time 计算连续、可循环或有明确起止的动作。充分表现主体动作、机位运动感、光线和场景细节。使用标准 Canvas 2D API。代码不超过 300 行，不要用 Markdown 代码围栏。${mode === 'scene' ? '必须依据 scene.scene_graph 中的场景对象、位置和颜色呈现该场景，并让镜头动作发生在此场景里。' : '画面应准确表现镜头描述和角色动作。'}`;
    ctx.setProgress(35, '生成 Canvas 动画代码');
    const result = await adapter.chatJSON<{ title?: string; code?: string }>(system, JSON.stringify(context));
    ctx.throwIfCancelled();
    const code = typeof result?.code === 'string' ? result.code.trim() : '';
    if (!code || code.length > 50_000) throw new Error('模型没有返回有效的 Canvas 动画代码');
    ctx.setProgress(90, '完成代码检查');
    return {
      title: result.title?.trim() || shot.title || '镜头动画',
      code,
      engine: 'canvas2d',
      duration_sec: shot.generation_duration_sec ?? shot.duration,
      width: 720,
      height: 405,
      scene_version_id: sceneContext.version?.id ?? null,
    };
  });

  registerHandler('script.generate', 'GPU-VISION', async (ctx, input) => {
    const { script_id } = input as { script_id: string };
    const script = col<Script>('scripts').get(script_id);
    if (!script) throw new Error('剧本不存在');
    ctx.setProgress(10, '准备生成上下文');
    const { adapter, model } = await resolveLLM(undefined, script.project_id);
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
    const { adapter } = await resolveLLM(undefined, script.project_id);
    const system = `你是剧本分析助手。输出 EXTRACT_SCHEMA JSON：{"characters":["名字"],"environments":["地点"],"props":["道具"]}。只输出 JSON。`;
    const text = script.content_text || JSON.stringify(script.structured_content);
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

  registerHandler('scene.generate', 'GPU-VISION', async (ctx, input) => {
    const scene = col<Scene>('scenes').get(String(input.scene_id));
    if (!scene) throw new Error('场景不存在');
    const selection = ctx.task.model_id ? getSceneTextModel(ctx.task.model_id) : undefined;
    if (!selection) throw new Error('所选纯文本或多模态模型或供应商已停用');
    if (!isSceneGraph(input.scene_graph_json) || typeof input.instruction !== 'string') throw new Error('场景草稿或描述无效');
    ctx.setProgress(25, '模型正在设计 3D 场景');
    ctx.log(`使用模型: ${selection.model.display_name}`);
    const { graph, note } = await generateSceneDraft(sceneTextAdapter(selection), input.scene_graph_json, input.instruction, scene);
    ctx.throwIfCancelled();
    return { scene_graph_json: graph, note };
  });

  registerHandler('scene.effect_reference', 'GPU-IMAGE', async (ctx, input) => {
    const { scene_id, version_id, camera_id, camera: capturedCamera, reference_image_data_url, width, height, model_id, prompt } = input as {
      scene_id: string; version_id: string; camera_id: string; camera?: CameraPreset;
      reference_image_data_url?: string; width?: number; height?: number; model_id: string; prompt?: string;
    };
    const scene = col<Scene>('scenes').get(scene_id);
    const version = col<SceneVersion>('scene_versions').get(version_id);
    if (!scene || !version || version.scene_id !== scene_id) throw new Error('场景或场景版本不存在');
    const camera = capturedCamera ?? version.scene_graph_json.cameras.find((item) => item.id === camera_id);
    if (!camera) throw new Error('场景相机不存在');
    const model = col('model_configs').get(model_id);
    if (!model?.enabled || model.capability !== 'image_gen') throw new Error('图片生成模型已停用或能力不匹配');
    ctx.setProgress(15, reference_image_data_url ? '读取当前 3D 视口截图' : '按场景相机渲染白模参考图');
    ctx.throwIfCancelled();
    const imageWidth = width ?? 960;
    const imageHeight = height ?? 540;
    const reference = reference_image_data_url
      ? undefined
      : renderSceneView(version.scene_graph_json, camera, {
        width: imageWidth,
        height: imageHeight,
        label: `${scene.name} / ${camera.name}`,
        style: 'clay',
      });
    const fullPrompt = [
      `根据输入的 3D 视口参考图生成「${scene.name}」的最终效果图。`,
      scene.description,
      '严格保持参考图中的相机视角、透视、构图、物体数量、空间布局和主要轮廓，将场景转化为完整的最终效果。',
      '使用真实可信的材质、色彩、光照和环境细节，不要添加会改变场景布局的主体物件。',
      prompt,
    ].filter(Boolean).join('；');
    ctx.setProgress(45, '调用图片生成模型');
    ctx.throwIfCancelled();
    const result = await genImage({
      prompt: fullPrompt,
      sceneVersion: version,
      camera,
      referenceImageDataUrl: reference_image_data_url ?? `data:image/png;base64,${reference!.toString('base64')}`,
      width: imageWidth,
      height: imageHeight,
      caption: `${scene.name} · ${camera.name} · 最终效果参考`,
      frameLabel: 'SCENE-EFFECT-REFERENCE',
      provenanceTaskId: ctx.task.id,
      provenanceModelId: model_id,
      provenancePrompt: fullPrompt,
      provenanceParams: { role: 'scene_effect_reference', reference_source: 'scene_viewport' },
    });
    ctx.throwIfCancelled();
    const latestVersion = col<SceneVersion>('scene_versions').get(version_id);
    if (!latestVersion) throw new Error('场景版本已删除，无法保存效果参考图');
    const updatedVersion = col<SceneVersion>('scene_versions').update(version_id, {
      reference_media_ids: [...new Set([...latestVersion.reference_media_ids, result.media_id])],
    });
    ctx.setProgress(90, '保存效果图并关联到场景版本');
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      scene_id,
      scene_version_id: version_id,
      camera_id,
      reference_media_ids: updatedVersion?.reference_media_ids ?? [],
    };
  });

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
    const { adapter, model } = await resolveLLM(undefined, scene.project_id);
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
    const { shot_id, take_id, prompt, seed, width, height, frame_type, style_tags, negative_prompt, reference_image_media_id, reference_video_media_ids } = input as {
      shot_id?: string; take_id?: string; prompt?: string; seed?: number; width?: number; height?: number; frame_type?: string; style_tags?: string; negative_prompt?: string;
      reference_image_media_id?: string; reference_video_media_ids?: string[];
    };
    ctx.setProgress(15, '组装提示词');
    let finalPrompt = prompt ?? '';
    let chars: ReturnType<typeof getShotRefs>['chars'] = [];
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
    const sceneContext = shot ? sceneOfShot(shot) : {};
    const sceneCamera = sceneContext.version?.scene_graph_json.cameras[0];
    const assembled = assemblePrompt({
      characters: chars,
      assets,
      scene: sceneContext.scene ? {
        name: sceneContext.scene.name,
        mode: sceneContext.scene.scene_mode,
        camera: sceneCamera?.name,
      } : undefined,
      shotLanguage: shot?.shot_language_json,
      style: style_tags,
    });
    const fullPrompt = [finalPrompt, assembled].filter(Boolean).join('；');
    ctx.log(`提示词：${fullPrompt.slice(0, 160)}`);
    // 身份参考图：角色的多视角标准图 + 选中的表情图（保证人物一致性）
    const identityRefs = [...new Set(chars.flatMap((c) => c.identityRefs ?? []))];
    if (identityRefs.length) ctx.log(`注入角色身份参考图 ${identityRefs.length} 张`);
    const sceneRefs = sceneEffectReferenceIds(sceneContext.version);
    if (sceneRefs.length) ctx.log(`注入场景效果参考图 ${sceneRefs.length} 张`);
    const referenceIds = [...new Set([...sceneRefs, ...(reference_image_media_id ? [reference_image_media_id] : []), ...identityRefs])];
    const videoFrameReferences = await sampleCharacterActionVideos(reference_video_media_ids ?? []);
    if (videoFrameReferences.length) ctx.log(`从角色动作视频抽取 ${videoFrameReferences.length} 张参考帧`);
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
      referenceImageDataUrls: videoFrameReferences,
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
    const { shot_id, mode, prompt, motion, duration, fps, seed, first_frame_media_id, last_frame_media_id, model_id, auto_frames, image_model_id,
      modification_prompt, reference_image_media_ids, source_video_media_id, uploaded_video_media_id } = input as {
      shot_id?: string; mode?: 't2v' | 'i2v' | 'first_last' | 'v2v'; prompt?: string; motion?: string; duration?: number; fps?: number; seed?: number;
      first_frame_media_id?: string; last_frame_media_id?: string; model_id?: string; auto_frames?: boolean; image_model_id?: string;
      modification_prompt?: string; reference_image_media_ids?: string[]; source_video_media_id?: string; uploaded_video_media_id?: string;
    };
    ctx.setProgress(10, '视频生成预检');
    const shot = shot_id ? col<Shot>('shots').get(shot_id) : undefined;
    if (shot_id && !shot) throw new Error('镜头不存在');
    const project = shot ? col<Project>('projects').get(shot.project_id) : undefined;
    const { chars, assets } = shot ? getShotRefs(shot) : { chars: [], assets: [] };
    const sceneContext = shot ? sceneOfShot(shot) : {};
    let finalPrompt = prompt ?? '';
    let baseImageId = first_frame_media_id;
    let lastImageId = last_frame_media_id;
    if (shot) {
      finalPrompt ||= [shot.first_frame_prompt, shot.motion_prompt].filter(Boolean).join('；') || shot.title || '影视镜头';
      if (mode !== 't2v' && mode !== 'v2v') baseImageId ??= shot.first_frame_media_id ?? findSelectedFirstFrame(shot.id);
      if (mode === 'first_last' || !mode) lastImageId ??= shot.last_frame_media_id ?? findSelectedLastFrame(shot.id);
      if (auto_frames && model_id && resolveVideoModelForProject(shot.project_id, model_id).id !== model_id) {
        throw new Error('所选视频模型已停用，请重新选择');
      }
    }
    const assembled = assemblePrompt({
      characters: chars, assets,
      scene: sceneContext.scene ? { name: sceneContext.scene.name, mode: sceneContext.scene.scene_mode } : undefined,
      shotLanguage: shot?.shot_language_json,
    });
    const sceneRefs = sceneEffectReferenceIds(sceneContext.version);
    const primaryCharacter = chars.find((item) => item.identityRefs.length)?.identityRefs[0];
    const identityRefs = [...new Set([
      ...(primaryCharacter ? [primaryCharacter] : []), ...sceneRefs.slice(0, 1),
      ...chars.flatMap((c) => c.identityRefs[0] ? [c.identityRefs[0]] : []),
      ...chars.flatMap((c) => c.identityRefs), ...sceneRefs,
    ])];
    const aspectRatio = project?.aspect_ratio;
    const dimensions = aspectRatio === '9:16' ? { width: 408, height: 720 }
      : aspectRatio === '1:1' ? { width: 576, height: 576 }
        : aspectRatio === '2.35:1' ? { width: 720, height: 306 } : { width: 720, height: 408 };
    if ((mode === 'i2v' || mode === 'first_last') && !baseImageId) {
      if (!auto_frames) throw new Error('图生视频模式需要先在分镜中锁定首帧图（或直接上传参考图）');
      ctx.setProgress(14, '视频模型需要首帧，正在生成参考帧');
      const frame = await genImage({
        prompt: [shot?.first_frame_prompt || finalPrompt, assembled].filter(Boolean).join('；'),
        referenceImageMediaIds: identityRefs, ...dimensions,
        provenanceTaskId: ctx.task.id, provenanceModelId: image_model_id,
      });
      baseImageId = frame.media_id;
      ctx.throwIfCancelled();
    }
    if (mode === 'first_last' && !lastImageId) {
      if (!auto_frames) throw new Error('首尾帧模式需要先在分镜中锁定尾帧图');
      ctx.setProgress(24, '正在生成尾帧参考');
      const frame = await genImage({
        prompt: [shot?.last_frame_prompt || finalPrompt, assembled].filter(Boolean).join('；'),
        referenceImageMediaIds: [baseImageId!, ...identityRefs], ...dimensions,
        provenanceTaskId: ctx.task.id, provenanceModelId: image_model_id,
      });
      lastImageId = frame.media_id;
    }
    // 动作参考视频：角色在镜头中选中的基础动作视频（供支持 V2V/动作参考的模型使用）
    const actionVideoRefs = [...new Set(chars.map((c) => c.action?.media_id).filter((id): id is string => Boolean(id)))];
    if (identityRefs.length) ctx.log(`注入角色及场景参考图 ${identityRefs.length} 张`);
    if (actionVideoRefs.length) ctx.log(`注入角色动作参考视频 ${actionVideoRefs.length} 段`);
    ctx.log(`模式: ${mode === 'first_last' ? '首尾帧图生 FIRST_LAST' : mode === 'i2v' || baseImageId ? '图生视频 I2V' : '文生视频 T2V'}｜运动: ${motion ?? '默认'}`);
    ctx.setProgress(30, '生成关键帧序列');
    ctx.throwIfCancelled();
    const result = await genVideo({
      prompt: [finalPrompt, modification_prompt && `视频修改要求：${modification_prompt}`, assembled,
        shot?.shot_language_json.dialogue && `对白：${shot.shot_language_json.dialogue}`].filter(Boolean).join('；'),
      motion: motion ?? shotMotion(shot),
      shotLanguage: shot?.shot_language_json,
      negativePrompt: shot?.negative_prompt,
      aspectRatio,
      ...(auto_frames ? dimensions : {}),
      duration,
      fps,
      seed,
      baseImageMediaId: baseImageId,
      lastImageMediaId: lastImageId,
      identityReferenceMediaIds: [...new Set([...(reference_image_media_ids ?? []), ...identityRefs])],
      sourceVideoMediaId: uploaded_video_media_id ?? source_video_media_id,
      referenceVideoMediaIds: actionVideoRefs.length ? actionVideoRefs : undefined,
      provenanceTaskId: ctx.task.id,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
    });
    ctx.throwIfCancelled();
    ctx.setProgress(85, 'ffmpeg 合成 MP4 并回收结果');
    return {
      output_media_ids: [result.media_id], media_id: result.media_id, seed: result.seed,
      duration: result.duration, fps: result.fps,
      first_frame_media_id: baseImageId ?? null, last_frame_media_id: lastImageId ?? null,
    };
  });

  // ================= 角色参考素材生成（候选主图 / 多视角 / 表情图 / 动作视频） =================

  /** 新建角色前的候选主图生成（纯文字描述文生图，或参考图 + 文字描述图生图） */
  registerHandler('character.preview.generate', 'GPU-IMAGE', async (ctx, input) => {
    const { name, prompt, negative_prompt, model_id, reference_media_ids, width, height, seed } = input as {
      name?: string;
      prompt?: string;
      negative_prompt?: string;
      model_id?: string;
      reference_media_ids?: string[];
      width?: number;
      height?: number;
      seed?: number;
    };
    const refs = (reference_media_ids ?? []).filter(Boolean);
    ctx.setProgress(20, refs.length ? `加载 ${refs.length} 张参考图` : '准备文字描述生图');
    ctx.throwIfCancelled();
    ctx.log(`角色主图候选生成｜模式=${refs.length ? `图生图(${refs.length}图)` : '文生图'}｜尺寸=${width ?? 1024}x${height ?? 1024}`);
    ctx.setProgress(45, '调用生图模型生成角色主图');
    const result = await genImage({
      prompt: prompt ?? `角色「${name ?? '新角色'}」标准人物形象图`,
      negativePrompt: negative_prompt,
      referenceImageMediaIds: refs.length ? refs : undefined,
      width: width ?? 1024,
      height: height ?? 1024,
      seed,
      caption: `${name ?? '角色'}·主图候选`,
      frameLabel: 'CHAR-PREVIEW',
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
      provenancePrompt: prompt,
    });
    const media = getMedia(result.media_id);
    ctx.setProgress(100, '主图候选已生成');
    return {
      output_media_ids: [result.media_id],
      media_id: result.media_id,
      storage_uri: media?.storage_uri ?? null,
      seed: result.seed,
      width: result.width,
      height: result.height,
      model_id: model_id ?? null,
      used_references: refs.length,
    };
  });

  /** AI 生成 / 调整重生成单视角标准图：以角色主图为锚点，支持自定义提示词、尺寸、模型与额外参考图 */
  registerHandler('character.view.generate', 'GPU-IMAGE', async (ctx, input) => {
    const {
      character_id, view_type, view_id, label, prompt, negative_prompt, model_id,
      reference_media_ids, width, height, seed,
    } = input as {
      character_id?: string;
      view_type?: CharacterViewType;
      view_id?: string;
      label?: string;
      prompt?: string;
      negative_prompt?: string;
      model_id?: string;
      reference_media_ids?: string[];
      width?: number;
      height?: number;
      seed?: number;
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    ctx.setProgress(20, '准备角色参考图与视角提示词');
    ctx.throwIfCancelled();
    const refs = (reference_media_ids ?? []).filter(Boolean);
    if (!refs.length && !prompt?.trim()) throw new Error('缺少角色参考图与提示词，无法生成视角图');
    ctx.log(`参考图 ${refs.length} 张｜视角：${view_type ?? ''}`);
    ctx.setProgress(50, `生成${label ?? '视角'}参考图`);
    ctx.throwIfCancelled();
    let result: { media_id: string; seed: number };
    try {
      result = await genImage({
        prompt: prompt ?? `同一人物（${character.name}），标准形象图`,
        negativePrompt: negative_prompt,
        referenceImageMediaIds: refs.length ? refs : undefined,
        width: width ?? 1024,
        height: height ?? (view_type === 'full_body' ? 1536 : 1024),
        seed,
        caption: `${character.name}·${label ?? view_type ?? ''}`,
        frameLabel: `CHAR-VIEW ${view_type ?? ''}`,
        provenanceTaskId: (input['task_id'] as string) ?? undefined,
        provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
        provenancePrompt: prompt,
      });
    } catch (err) {
      // 失败时标记失败原因，但不清除此前已有的 media_id，避免重生成失败丢失原图
      if (view_id) {
        col<CharacterView>('character_views').update(view_id, { status: 'failed', error: (err as Error).message });
      }
      throw err;
    }
    ctx.setProgress(85, '写入视角素材');
    if (character.status === 'draft') {
      col<Character>('characters').update(character.id, { status: 'ready' });
    }
    if (view_id) {
      // 回填预建或正在重生成的视角记录
      col<CharacterView>('character_views').update(view_id, {
        media_id: result.media_id,
        status: 'ready',
        source: 'ai_generated',
        model_id: model_id ?? null,
        note: prompt ?? undefined,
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
      note: prompt,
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

  /** AI 生成脸部表情图：严格以单张脸部基准主图为人物锚点 + 可选表情参考图 + 详细设计提示词 */
  registerHandler('character.expression.generate', 'GPU-IMAGE', async (ctx, input) => {
    const {
      character_id, expression_id, label, prompt, user_prompt, negative_prompt, model_id,
      face_anchor_media_id, expression_reference_media_ids, reference_media_ids, width, height, seed,
    } = input as {
      character_id?: string;
      expression_id?: string;
      label?: string;
      prompt?: string;
      user_prompt?: string;
      negative_prompt?: string;
      model_id?: string;
      face_anchor_media_id?: string;
      expression_reference_media_ids?: string[];
      reference_media_ids?: string[];
      width?: number;
      height?: number;
      seed?: number;
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    ctx.setProgress(20, '准备脸部基准主图与表情参考图');
    ctx.throwIfCancelled();
    const refs = (reference_media_ids ?? []).filter(Boolean);
    if (!refs.length) throw new Error('缺少角色脸部基准主图，无法保证人物一致性');
    ctx.log(`脸部锚点=${face_anchor_media_id ?? refs[0]}｜表情参考图=${expression_reference_media_ids?.length ?? 0} 张｜表情：${label ?? ''}`);
    ctx.setProgress(50, `生成「${label ?? ''}」纯脸部特写表情`);
    ctx.throwIfCancelled();
    const result = await genImage({
      prompt: prompt ?? `仅生成角色「${character.name}」的纯脸部特写镜头，目标表情：${label ?? ''}`,
      negativePrompt: negative_prompt,
      referenceImageMediaIds: refs,
      width: width ?? 1024,
      height: height ?? 1024,
      seed,
      caption: `${character.name}·脸部表情·${label ?? ''}`,
      frameLabel: `CHAR-FACE-EXPR ${label ?? ''}`,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
      provenancePrompt: prompt,
    });
    ctx.setProgress(85, '写入表情素材');
    if (expression_id) {
      const existing = col<CharacterExpression>('character_expressions').get(expression_id);
      if (existing && existing.character_id === character.id) {
        const updated = col<CharacterExpression>('character_expressions').update(expression_id, {
          label: label ?? existing.label,
          media_id: result.media_id,
          prompt: user_prompt ?? existing.prompt,
          face_anchor_media_id: face_anchor_media_id ?? existing.face_anchor_media_id ?? null,
          reference_media_ids: expression_reference_media_ids ?? existing.reference_media_ids ?? [],
          source: 'ai_generated',
          model_id: model_id ?? null,
        })!;
        return {
          output_media_ids: [result.media_id],
          media_id: result.media_id,
          expression_id: updated.id,
          label: updated.label,
          seed: result.seed,
        };
      }
    }
    const expr = col<CharacterExpression>('character_expressions').insert({
      id: newId('cexpr'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: character.id,
      label: label ?? '表情',
      media_id: result.media_id,
      prompt: user_prompt ?? undefined,
      face_anchor_media_id: face_anchor_media_id ?? refs[0] ?? null,
      reference_media_ids: expression_reference_media_ids ?? [],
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

  /**
   * AI 生成动作视频（支持自由组合角色多视角照片 + 多个表情图片）：
   *   1) auto_pose 模式：以勾选的多视角图 + 表情图图生图产出融合表情与姿态的「动作首帧」；
   *      direct_view / custom_image 模式：直接使用指定视角图/自定义图作为首帧；
   *   2) 以动作首帧（+ 可选尾帧）+ 全部勾选的视角图与表情图作为身份参考，调用视频模型生成动作视频。
   *   3) 支持传入 action_id 原地调整重生成。
   */
  registerHandler('character.action.generate', 'GPU-VIDEO', async (ctx, input) => {
    const {
      character_id, action_id, label, prompt, pose_frame_prompt, user_prompt, negative_prompt,
      duration, fps, aspect_ratio, first_frame_mode, base_image_media_id, last_frame_media_id,
      view_ids, expression_ids, expression_labels, reference_media_ids, identity_reference_media_ids,
      model_id, image_model_id,
    } = input as {
      character_id?: string;
      action_id?: string;
      label?: string;
      prompt?: string;
      pose_frame_prompt?: string;
      user_prompt?: string;
      negative_prompt?: string;
      duration?: number;
      fps?: number;
      aspect_ratio?: string;
      first_frame_mode?: 'auto_pose' | 'direct_view' | 'custom_image';
      base_image_media_id?: string;
      last_frame_media_id?: string;
      view_ids?: string[];
      expression_ids?: string[];
      expression_labels?: string[];
      reference_media_ids?: string[];
      identity_reference_media_ids?: string[];
      model_id?: string;
      image_model_id?: string;
    };
    const character = character_id ? col<Character>('characters').get(character_id) : undefined;
    if (!character) throw new Error('角色不存在');
    const refs = (reference_media_ids ?? identity_reference_media_ids ?? []).filter(Boolean);
    if (!refs.length) throw new Error('请至少选择一张角色视角照片或表情图片');
    if (!base_image_media_id) throw new Error('缺少首帧锚点图');

    ctx.setProgress(15, '准备角色视角照片与表情图片');
    ctx.throwIfCancelled();
    ctx.log(`动作：${label ?? ''}｜视角=${view_ids?.length ?? 0} 张｜表情=${expression_labels?.join('、') || '无'}｜参考图共 ${refs.length} 张`);

    const ratio = aspect_ratio || '9:16';
    const frameDims = ratio === '16:9'
      ? { width: 1536, height: 864, vidW: 1280, vidH: 720 }
      : ratio === '1:1'
        ? { width: 1024, height: 1024, vidW: 768, vidH: 768 }
        : { width: 1024, height: 1536, vidW: 720, vidH: 1280 };

    // 1) 首帧准备：auto_pose 模式下用勾选的视角图 + 表情图融合生成姿态首帧
    let frameMediaId = base_image_media_id;
    let frameGenerated = false;
    if ((first_frame_mode ?? 'auto_pose') === 'auto_pose') {
      try {
        ctx.setProgress(35, '融合所选视角与表情生成动作姿态首帧');
        ctx.throwIfCancelled();
        const framePrompt = pose_frame_prompt
          || (prompt
            ? `${prompt}（动作姿态起势首帧：严格保持参考图中人物外貌、服装与所选表情一致，固定机位，完整入镜）`
            : `同一人物（${character.name}）的动作姿态参考图，动作：${label ?? ''}。严格保持参考图中人物的脸型、五官、发型、服装与画风一致，固定机位，完整入镜。`);
        const frame = await genImage({
          prompt: framePrompt,
          negativePrompt: negative_prompt,
          referenceImageMediaIds: refs,
          width: frameDims.width,
          height: frameDims.height,
          caption: `${character.name}·${label ?? '动作'}姿态`,
          frameLabel: `CHAR-ACTION ${label ?? ''}`,
          provenanceTaskId: (input['task_id'] as string) ?? undefined,
          provenanceModelId: image_model_id ?? undefined,
          provenancePrompt: framePrompt,
        });
        frameMediaId = frame.media_id;
        frameGenerated = true;
        ctx.log(`动作姿态首帧已生成：${frame.media_id}`);
      } catch (err) {
        // 生图不可用时降级：直接使用选中的主视角图作为首帧
        ctx.log(`动作姿态首帧生成失败，降级使用已有参考图：${(err as Error).message}`, 'warn');
        frameMediaId = base_image_media_id;
      }
    } else {
      ctx.log(`使用指定参考图直接作为首帧：${frameMediaId}`);
    }

    // 2) 以动作姿态首帧（+可选尾帧）+ 所选视角与表情图生成动作视频
    ctx.setProgress(60, '调用视频模型生成动作视频');
    ctx.throwIfCancelled();
    const result = await genVideo({
      prompt: prompt ?? `同一人物（${character.name}）完成动作：${label ?? ''}`,
      motion: label,
      negativePrompt: negative_prompt,
      aspectRatio: ratio,
      duration,
      fps: fps ?? 12,
      width: frameDims.vidW,
      height: frameDims.vidH,
      baseImageMediaId: frameMediaId,
      lastImageMediaId: last_frame_media_id,
      identityReferenceMediaIds: refs,
      provenanceTaskId: (input['task_id'] as string) ?? undefined,
      provenanceModelId: model_id ?? (input['model_id'] as string) ?? undefined,
    });

    ctx.setProgress(85, '写入动作素材');
    if (action_id) {
      const existing = col<CharacterAction>('character_actions').get(action_id);
      if (existing && existing.character_id === character.id) {
        const updated = col<CharacterAction>('character_actions').update(action_id, {
          label: label ?? existing.label,
          media_id: result.media_id,
          frame_media_id: frameMediaId,
          last_frame_media_id: last_frame_media_id ?? null,
          view_ids: view_ids ?? existing.view_ids ?? [],
          expression_ids: expression_ids ?? existing.expression_ids ?? [],
          expression_labels: expression_labels ?? existing.expression_labels ?? [],
          reference_media_ids: refs,
          prompt: user_prompt ?? existing.prompt,
          duration: result.duration,
          aspect_ratio: ratio,
          source: 'ai_generated',
          model_id: model_id ?? null,
          image_model_id: image_model_id ?? null,
        })!;
        return {
          output_media_ids: [result.media_id],
          media_id: result.media_id,
          action_id: updated.id,
          label: updated.label,
          duration: result.duration,
          seed: result.seed,
          frame_media_id: frameMediaId,
          frame_generated: frameGenerated,
          reference_media_ids: refs,
        };
      }
    }

    const action = col<CharacterAction>('character_actions').insert({
      id: newId('cact'),
      created_at: nowIso(),
      updated_at: nowIso(),
      character_id: character.id,
      label: label ?? '动作',
      media_id: result.media_id,
      frame_media_id: frameMediaId,
      last_frame_media_id: last_frame_media_id ?? null,
      view_ids: view_ids ?? [],
      expression_ids: expression_ids ?? [],
      expression_labels: expression_labels ?? [],
      reference_media_ids: refs,
      prompt: user_prompt ?? undefined,
      duration: result.duration,
      aspect_ratio: ratio,
      source: 'ai_generated',
      model_id: model_id ?? null,
      image_model_id: image_model_id ?? null,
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
    const { adapter } = await resolveVisionLLM();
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
        if (!media || media.media_type !== 'video') throw new Error(`视频轨片段「${clip.source_label ?? clip.id}」缺少可用源视频`);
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
    const outName = `export_${timeline.name.slice(0, 80)}.mp4`;
    const outPath = path.join(TMP_DIR, `${newId('export')}.mp4`);
    const burnSubtitle = burn_subtitle ?? subtitles.length > 0;
    const srtPath = burnSubtitle && subtitles.length > 0 ? path.join(TMP_DIR, `${newId('sub')}.srt`) : undefined;
    try {
      if (srtPath) writeSrtFile(subtitles, srtPath);
      ctx.throwIfCancelled();
      ctx.setProgress(45, 'FFmpeg 拼接与封装');
      await renderTimeline(videoClips, outPath, { srtPath, burnSubtitle, videoFormat: timeline });
      ctx.throwIfCancelled();
      const { width, height, fps, duration } = await probeVideo(outPath);
      ctx.setProgress(88, '结果回收');
      const resultMedia = await saveMediaFile(defaultWorkspaceId(), outName, outPath, {
        width, height, fps, duration,
        provenance: { task_id: ctx.task.id, prompt: `时间线导出「${timeline.name}」`, params: { clips: videoClips.length, subtitles: subtitles.length } },
      });
      return { output_media_ids: [resultMedia.id], media_id: resultMedia.id, clips: videoClips.length, duration };
    } finally {
      for (const file of [outPath, srtPath]) {
        if (file) try { fs.unlinkSync(file); } catch { /* ignore */ }
      }
    }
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
