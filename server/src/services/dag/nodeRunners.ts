/**
 * 画布节点白名单执行器。
 * 每个节点类型一个 handler：收集上游端口输入 -> 执行 -> 声明输出。
 * 不执行任何来自用户/模型的可执行代码。
 */
import { nodeDef, type NodeExecutorContext, type NodeExecResult, type PortType } from './dag.js';
import { hashString } from '../media/png.js';
import { gen3dObject, genImage, genTts, genVideo, assemblePrompt, type PromptParts } from '../gen/genRuntime.js';
import { getMedia, withMediaFile, extractFrames, saveMediaBuffer, saveMediaFile, defaultWorkspaceId, renderTimeline, probeVideo } from '../media/mediaService.js';
import { resolveLLM, resolveVideoModel, alignDurationToModel, assertVideoCapability } from '../models/registry.js';
import { referenceMediaIds } from '../character/characterKit.js';
import fs from 'node:fs';
import path from 'node:path';
import { TMP_DIR } from '../../config.js';
import type { CanvasNode, Character, CharacterLook, Scene, SceneVersion, Asset, Shot, StoryboardTake } from '../../domain/types.js';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';

type UpstreamValue = { type: PortType; value: unknown };

function firstText(upstream: Record<string, UpstreamValue[]>): string {
  for (const v of upstream.text ?? []) if (typeof v.value === 'string') return v.value;
  return '';
}

function firstByType(upstream: Record<string, UpstreamValue[]>, type: PortType): unknown {
  for (const arr of Object.values(upstream)) {
    for (const v of arr) if (v.type === type) return v.value;
  }
  return undefined;
}

function mediaRefs(upstream: Record<string, UpstreamValue[]>): string[] {
  const ids: string[] = [];
  for (const arr of Object.values(upstream)) {
    for (const v of arr) {
      if (v.type === 'image' && typeof v.value === 'object' && v.value !== null && 'media_id' in (v.value as object)) {
        ids.push((v.value as { media_id: string }).media_id);
      }
    }
  }
  return ids;
}

/** 收集上游 shotlist 端口的镜头 ID（可多端口合并去重） */
function collectShotIds(upstream: Record<string, UpstreamValue[]>): string[] {
  const ids: string[] = [];
  for (const arr of Object.values(upstream)) {
    for (const v of arr) {
      if (v.type !== 'shotlist' || !v.value || typeof v.value !== 'object') continue;
      const val = v.value as { shot_ids?: string[]; count?: number };
      if (Array.isArray(val.shot_ids)) ids.push(...val.shot_ids);
    }
  }
  return [...new Set(ids)];
}

/** 已锁定（或已选定）的首/尾帧媒体 */
function lockedFrameOf(shotId: string, frameType: 'first' | 'last'): string | undefined {
  const takes = col<StoryboardTake>('storyboard_takes')
    .find((t) => t.shot_id === shotId && t.frame_type === frameType && (t.approval_status === 'locked' || t.approval_status === 'selected') && t.image_media_id != null);
  const locked = takes.find((t) => t.approval_status === 'locked');
  return (locked ?? takes[0])?.image_media_id ?? undefined;
}

interface CharacterPayload {
  character_id: string;
  name: string;
  identity: Character['identity_profile'];
  look?: { name: string; hair?: string; makeup?: string; accessories?: string };
  state?: Shot['character_refs'][number]['state_json'];
  /** 角色身份参考图（多视角标准图 + 表情图）——用于保持人物一致性 */
  identityRefs?: string[];
}

async function charPayloads(upstream: Record<string, UpstreamValue[]>): Promise<CharacterPayload[]> {
  const out: CharacterPayload[] = [];
  for (const arr of Object.values(upstream)) {
    for (const v of arr) {
      if (v.type === 'character' && typeof v.value === 'object' && v.value !== null) {
        out.push(v.value as CharacterPayload);
      }
    }
  }
  return out;
}

function toPromptParts(chars: CharacterPayload[], scene?: { name: string; mode: string; camera?: string }, assets: Array<{ name: string; asset_type: string; role?: string }> = [], style?: string, shotLang?: Shot['shot_language_json']): PromptParts {
  const characterCol = col<Character>('characters');
  return {
    characters: chars.map((c) => ({
      character: characterCol.get(c.character_id) ?? ({ id: c.character_id, name: c.name, identity_profile: c.identity } as unknown as Character),
      look: c.look ? ({ id: '', character_id: c.character_id, name: c.look.name, hair: c.look.hair, makeup: c.look.makeup, accessories: c.look.accessories, reference_media_ids: [] } as unknown as CharacterLook) : undefined,
      state: c.state,
    })),
    scene,
    assets,
    style,
    shotLanguage: shotLang,
  };
}

export async function runNode(
  node: CanvasNode,
  upstream: Record<string, UpstreamValue[]>,
  ctx: NodeExecutorContext,
  preferredModelIds: Record<string, string | undefined>,
): Promise<NodeExecResult> {
  const def = nodeDef(node.node_type);
  if (!def) throw new Error(`未知节点类型: ${node.node_type}`);
  const media_ids: string[] = [];
  const outputs: Record<string, { type: PortType; value: unknown }> = {};
  let text: string | undefined;
  let note: string | undefined;

  switch (node.node_type) {
    // ---------- 输入 ----------
    case 'input.text': {
      const t = String(node.config.text ?? '');
      outputs.text = { type: 'text', value: t };
      text = t;
      break;
    }
    case 'input.image':
    case 'input.video': {
      const mediaId = String(node.config.media_id ?? '');
      const media = getMedia(mediaId);
      if (!media) throw new Error(`节点 ${node.id} 引用的媒体不存在（${mediaId}）`);
      const portType: PortType = node.node_type === 'input.image' ? 'image' : 'video';
      outputs[def.outputs[0].name] = { type: portType, value: { media_id: media.id, filename: media.filename, width: media.width, height: media.height, duration: media.duration } };
      media_ids.push(media.id);
      break;
    }
    case 'input.character': {
      const characterId = String(node.config.character_id ?? '');
      const character = col<Character>('characters').get(characterId);
      if (!character) throw new Error(`节点 ${node.id} 引用的角色不存在（${characterId}）`);
      const look = col<CharacterLook>('character_looks').all().find((l) => l.character_id === character.id) ?? undefined;
      const payload: CharacterPayload = {
        character_id: character.id,
        name: character.name,
        identity: character.identity_profile,
        look: look ? { name: look.name, hair: look.hair, makeup: look.makeup, accessories: look.accessories } : undefined,
        // 角色身份参考图（多视角标准图）随角色节点传递，供生成节点注入
        identityRefs: referenceMediaIds(character.id, { lookId: look?.id ?? null }),
      };
      outputs.character = { type: 'character', value: payload };
      text = `角色「${character.name}」`;
      break;
    }
    case 'input.scene': {
      const sceneId = String(node.config.scene_id ?? '');
      const scene = col<Scene>('scenes').get(sceneId);
      if (!scene) throw new Error(`节点 ${node.id} 引用的场景不存在（${sceneId}）`);
      const version = scene.active_version_id
        ? col<SceneVersion>('scene_versions').get(scene.active_version_id)
        : col<SceneVersion>('scene_versions').find((v) => v.scene_id === scene.id).at(-1);
      const cam = version?.scene_graph_json.cameras.find((c) => c.id === node.config.camera_id) ?? version?.scene_graph_json.cameras[0];
      outputs.scene = { type: 'scene', value: { scene_id: scene.id, name: scene.name, mode: scene.scene_mode, scene_version_id: version?.id, camera_id: cam?.id, camera: cam } };
      text = `场景「${scene.name}」`;
      break;
    }
    case 'input.asset': {
      const assetId = String(node.config.asset_id ?? '');
      const asset = col<Asset>('assets').get(assetId);
      if (!asset) throw new Error(`节点 ${node.id} 引用的资产不存在（${assetId}）`);
      outputs.asset = { type: 'asset', value: { asset_id: asset.id, name: asset.name, asset_type: asset.asset_type } };
      text = `资产「${asset.name}」`;
      break;
    }
    case 'input.shotlist': {
      // 镜头列表：按场次筛选（可选）+ 显式 ID（可选），输出 shotlist 端口
      const sceneId = String(node.config.story_scene_id ?? '').trim();
      const rawIds = String(node.config.shot_ids ?? '').trim();
      const limit = Number(node.config.limit ?? 0);
      let list = col<Shot>('shots').all();
      if (sceneId) list = list.filter((s) => s.story_scene_id === sceneId);
      if (rawIds) {
        const ids = rawIds.split(',').map((x) => x.trim()).filter(Boolean);
        const set = new Set(ids);
        list = list.filter((s) => set.has(s.id));
      }
      list = list.sort((a, b) => a.order_no - b.order_no);
      if (limit > 0) list = list.slice(0, limit);
      if (!list.length) throw new Error(`镜头列表节点 ${node.id} 未解析到任何镜头`);
      const shotIds = list.map((s) => s.id);
      outputs.shotlist = { type: 'shotlist', value: { shot_ids: shotIds, count: shotIds.length } };
      text = `镜头列表：${shotIds.length} 个镜头`;
      note = `共 ${shotIds.length} 个镜头`;
      break;
    }
    // ---------- 生成 ----------
    case 'gen.llm': {
      const chars = await charPayloads(upstream);
      const sceneVal = firstByType(upstream, 'scene') as { name: string; mode: string; camera_id?: string } | undefined;
      const assetVals: Array<{ name: string; asset_type: string }> = [];
      for (const arr of Object.values(upstream)) for (const v of arr) if (v.type === 'asset' && v.value && typeof v.value === 'object') assetVals.push(v.value as { name: string; asset_type: string });
      const instruction = String(node.config.instruction ?? '根据上游信息生成文本');
      const upstreamText = firstText(upstream);
      const { adapter } = await resolveLLM(preferredModelIds.text);
      ctx.throwIfCancelled();
      const promptAssembled = assemblePrompt(toPromptParts(chars, sceneVal, assetVals));
      const composed = `${instruction}${upstreamText ? `\n\n上游文本：\n${upstreamText}` : ''}${promptAssembled ? `\n\n绑定信息：${promptAssembled}` : ''}`;
      const generated = await adapter.chatText('你是影视创作助手，输出结构清晰、可直接使用的中文内容。', composed);
      outputs.text = { type: 'text', value: generated };
      text = generated;
      note = adapter.kind === 'mock' ? 'MockLLM（未配置真实模型）' : undefined;
      break;
    }
    case 'gen.image': {
      const chars = await charPayloads(upstream);
      const sceneVal = firstByType(upstream, 'scene') as { name: string; mode: string; scene_version_id?: string; camera_id?: string; camera?: { id?: string; name?: string; position: [number, number, number]; target: [number, number, number]; fov: number } } | undefined;
      const assetVals: Array<{ name: string; asset_type: string }> = [];
      for (const arr of Object.values(upstream)) for (const v of arr) if (v.type === 'asset' && v.value && typeof v.value === 'object') assetVals.push(v.value as { name: string; asset_type: string });
      const prompt = String(node.config.prompt ?? '') || firstText(upstream) || '影视画面';
      const seed = node.config.seed ? parseInt(String(node.config.seed), 10) || undefined : undefined;
      const width = Math.min(1600, Math.max(320, parseInt(String(node.config.width ?? 960), 10) || 960));
      const height = Math.min(1600, Math.max(320, parseInt(String(node.config.height ?? 540), 10) || 540));
      // 角色身份参考图（多视角标准图 + 表情）注入，保持人物一致
      const identityRefs = [...new Set(chars.flatMap((c) => c.identityRefs ?? []))];
      if (identityRefs.length) ctx.log(`注入角色身份参考图 ${identityRefs.length} 张`);
      let sceneVersion: SceneVersion | undefined;
      if (sceneVal?.scene_version_id) sceneVersion = col<SceneVersion>('scene_versions').get(sceneVal.scene_version_id);
      const result = await genImage({
        prompt,
        seed,
        width,
        height,
        negativePrompt: String(node.config.negative_prompt ?? ''),
        characters: toPromptParts(chars).characters,
        referenceImageMediaIds: identityRefs,
        sceneVersion,
        camera: sceneVersion ? sceneVal?.camera : undefined,
        caption: prompt,
        frameLabel: 'CANVAS-IMG',
        provenancePrompt: prompt,
        provenanceModelId: preferredModelIds.image,
        styleTags: String(node.config.style ?? ''),
      });
      media_ids.push(result.media_id);
      outputs.image = { type: 'image', value: { media_id: result.media_id, seed: result.seed, width, height } };
      break;
    }
    case 'gen.video': {
      const chars = await charPayloads(upstream);
      const imgVal = (upstream['image']?.[0] ?? firstByType(upstream, 'image')) as { media_id?: string } | undefined;
      const lastImgVal = upstream['last_image']?.[0] as { media_id?: string } | undefined;
      const motion = String(node.config.motion ?? '缓推');
      const upstreamText = firstText(upstream);
      const prompt = upstreamText || assemblePrompt(toPromptParts(chars));
      const seed = node.config.seed ? parseInt(String(node.config.seed), 10) || undefined : undefined;
      // 能力校验：时长受模型能力上限约束，超限显式报错而非静默截断（PRD FR-H2/FR-H3）
      const videoModel = resolveVideoModel(preferredModelIds.video);
      const requested = Number(node.config.duration ?? 4);
      const aligned = alignDurationToModel(videoModel, requested);
      assertVideoCapability(videoModel, {
        durationSec: aligned.durationSec,
        needFirstFrame: !!imgVal?.media_id,
        needLastFrame: !!lastImgVal?.media_id,
      });
      if (aligned.adjusted) ctx.log(`时长按模型档位对齐：${requested}s → ${aligned.durationSec}s（${aligned.reason ?? ''}）`);
      const duration = aligned.durationSec;
      const fps = Math.min(24, Math.max(8, Number(node.config.fps ?? 12)));
      // 角色身份参考图（不占首/尾帧位）
      const identityRefs = [...new Set(chars.flatMap((c) => c.identityRefs ?? []))];
      if (identityRefs.length) ctx.log(`注入角色身份参考图 ${identityRefs.length} 张`);
      const result = await genVideo({
        prompt,
        motion,
        duration,
        fps,
        seed,
        baseImageMediaId: imgVal?.media_id,
        lastImageMediaId: lastImgVal?.media_id,
        identityReferenceMediaIds: identityRefs,
        provenanceModelId: preferredModelIds.video,
      });
      media_ids.push(result.media_id);
      outputs.video = { type: 'video', value: { media_id: result.media_id, duration: result.duration, fps: result.fps, width: result.width, height: result.height } };
      break;
    }
    case 'gen.tts': {
      const t = firstText(upstream);
      if (!t) throw new Error('TTS 节点缺少上游文本输入');
      const chars = await charPayloads(upstream);
      const voiceSeed = chars[0] ? hashString(chars[0].character_id) : undefined;
      const result = await genTts({ text: t, voiceSeed, provenanceModelId: preferredModelIds.tts });
      media_ids.push(result.media_id);
      outputs.audio = { type: 'audio', value: { media_id: result.media_id, duration: result.duration } };
      break;
    }
    case 'gen.3d': {
      const name = String(node.config.name ?? '生成物件');
      const result = await gen3dObject(name);
      media_ids.push(result.media_id);
      outputs.model = { type: 'model', value: { media_id: result.media_id, name } };
      break;
    }
    // ---------- 镜头（复合节点）----------
    case 'gen.shot': {
      const shotId = String(node.config.shot_id ?? '');
      const shot = shotId ? col<Shot>('shots').get(shotId) : undefined;
      if (!shot) throw new Error(`镜头节点 ${node.id} 未配置有效镜头（${shotId || '空'}）`);
      const frameMode = String(node.config.frame_mode ?? 'first_last') as 'first_last' | 'first_only' | 'key';
      const videoMode = String(node.config.video_mode ?? 'first_last') as 'first_last' | 'i2v' | 't2v';
      const chars = await charPayloads(upstream);
      const sceneVal = firstByType(upstream, 'scene') as { name?: string } | undefined;

      // 1) 首帧 / 尾帧
      const frameTypes: Array<'first' | 'last'> = frameMode === 'first_last' ? ['first', 'last'] : ['first'];
      const frameMedia: Record<string, string> = {};
      // 角色身份参考图：镜头引用角色的多视角标准图 + 选中的表情图
      const shotIdentityRefs = [...new Set(shot.character_refs.flatMap((ref) => referenceMediaIds(ref.character_id, {
        lookId: ref.look_id ?? null,
        expressionId: ref.state_json?.expression_id ?? null,
      })))];
      if (shotIdentityRefs.length) ctx.log(`注入角色身份参考图 ${shotIdentityRefs.length} 张`);
      for (const frameType of frameTypes) {
        const basePrompt = frameType === 'last'
          ? (shot.last_frame_prompt ?? shot.first_frame_prompt ?? '')
          : (shot.first_frame_prompt ?? '');
        const prompt = [basePrompt, sceneVal?.name, assemblePrompt(toPromptParts(chars))].filter(Boolean).join('；');
        const result = await genImage({
          prompt,
          characters: toPromptParts(chars).characters,
          referenceImageMediaIds: shotIdentityRefs,
          shotSize: shot.shot_language_json?.shot_size,
          lighting: shot.shot_language_json?.lighting,
          caption: `${shot.shot_language_json?.shot_size ?? ''}｜${shot.title ?? ''}`,
          frameLabel: `SHOT ${shot.order_no}${frameType === 'last' ? '-LAST' : '-FIRST'}`,
          provenancePrompt: basePrompt,
          provenanceModelId: preferredModelIds.image,
        });
        media_ids.push(result.media_id);
        frameMedia[frameType] = result.media_id;
        // 落 take 记录：画布产出的分镜图同样可在导演台查看/选定/锁定
        const take = col<StoryboardTake>('storyboard_takes').insert({
          id: newId('take'),
          created_at: nowIso(),
          updated_at: nowIso(),
          shot_id: shot.id,
          frame_type: frameType,
          prompt: basePrompt,
          image_media_id: result.media_id,
          seed: result.seed,
          model_id: preferredModelIds.image ?? null,
          approval_status: 'candidate',
        } as StoryboardTake);
        outputs.image = { type: 'image', value: { media_id: result.media_id, seed: result.seed, take_id: take.id } };
      }

      // 2) 视频（时长取镜头预算，受模型能力上限约束）
      const videoModel = resolveVideoModel(preferredModelIds.video);
      const fps = shot.fps || 24;
      const sec = shot.duration_frames / fps;
      const aligned = alignDurationToModel(videoModel, sec);
      assertVideoCapability(videoModel, {
        durationSec: aligned.durationSec,
        needFirstFrame: videoMode !== 't2v',
        needLastFrame: videoMode === 'first_last',
      });
      if (aligned.adjusted) ctx.log(`镜头「${shot.title ?? shot.id}」时长按模型档位对齐：${sec.toFixed(1)}s → ${aligned.durationSec}s`);
      const video = await genVideo({
        prompt: [shot.motion_prompt ?? shot.first_frame_prompt ?? shot.title ?? '', assemblePrompt(toPromptParts(chars))].filter(Boolean).join('；'),
        motion: shot.motion_prompt ?? shot.shot_language_json?.camera_move,
        duration: aligned.durationSec,
        fps,
        baseImageMediaId: frameMedia['first'],
        lastImageMediaId: videoMode === 'first_last' ? frameMedia['last'] : undefined,
        identityReferenceMediaIds: shotIdentityRefs,
        provenanceModelId: preferredModelIds.video,
      });
      media_ids.push(video.media_id);
      outputs.video = { type: 'video', value: { media_id: video.media_id, duration: video.duration, fps: video.fps, width: video.width, height: video.height } };
      note = `镜头 ${shot.order_no}｜${aligned.durationSec}s`;
      break;
    }
    // ---------- 批量（镜头列表驱动） ----------
    case 'gen.storyboard': {
      const shotIds = collectShotIds(upstream);
      if (!shotIds.length) throw new Error('批量分镜图节点缺少上游镜头列表');
      const frameMode = String(node.config.frame_mode ?? 'first_last') as 'first_last' | 'first_only' | 'key';
      const firstCount = Math.min(6, Math.max(1, Number(node.config.first_count ?? 1)));
      const lastCount = Math.min(6, Math.max(1, Number(node.config.last_count ?? 1)));
      const frameTypes: Array<'first' | 'last' | 'key'> = frameMode === 'first_last' ? ['first', 'last'] : [frameMode === 'key' ? 'key' : 'first'];
      const counts: Record<string, number> = { first: firstCount, last: lastCount, key: 1 };
      const produced: Array<{ media_id: string }> = [];

      for (const shotId of shotIds) {
        const shot = col<Shot>('shots').get(shotId);
        if (!shot) { ctx.log(`镜头 ${shotId} 不存在，跳过`, 'warn'); continue; }
        for (const frameType of frameTypes) {
          const count = counts[frameType] ?? 1;
          for (let k = 0; k < count; k++) {
            ctx.throwIfCancelled();
            const basePrompt = frameType === 'last'
              ? (shot.last_frame_prompt ?? shot.first_frame_prompt ?? '')
              : (shot.first_frame_prompt ?? '');
            const chars = await charPayloads(upstream);
            // 尾帧以首帧为参考图派生（图生图），保证连续性（PRD FR-G2）；并叠加角色身份参考图
            const referenceImageMediaId = frameType === 'last'
              ? (lockedFrameOf(shot.id, 'first') ?? shot.first_frame_media_id ?? undefined)
              : undefined;
            const shotIdentityRefs = [...new Set(shot.character_refs.flatMap((ref) => referenceMediaIds(ref.character_id, {
              lookId: ref.look_id ?? null,
              expressionId: ref.state_json?.expression_id ?? null,
            })))];
            const result = await genImage({
              prompt: [basePrompt, assemblePrompt(toPromptParts(chars))].filter(Boolean).join('；'),
              characters: toPromptParts(chars).characters,
              referenceImageMediaId,
              referenceImageMediaIds: shotIdentityRefs,
              shotSize: shot.shot_language_json?.shot_size,
              lighting: shot.shot_language_json?.lighting,
              caption: `${shot.shot_language_json?.shot_size ?? ''}｜${shot.title ?? ''}`,
              frameLabel: `SHOT ${shot.order_no}${frameType === 'last' ? '-LAST' : frameType === 'key' ? '-KEY' : '-FIRST'}`,
              provenancePrompt: basePrompt,
              provenanceModelId: preferredModelIds.image,
            });
            media_ids.push(result.media_id);
            produced.push({ media_id: result.media_id });
            // 落 take，导演台可直接查看/选定/锁定
            col<StoryboardTake>('storyboard_takes').insert({
              id: newId('take'),
              created_at: nowIso(),
              updated_at: nowIso(),
              shot_id: shot.id,
              frame_type: frameType,
              prompt: basePrompt,
              image_media_id: result.media_id,
              seed: result.seed,
              model_id: preferredModelIds.image ?? null,
              approval_status: 'candidate',
            } as StoryboardTake);
          }
        }
        ctx.log(`镜头「${shot.title ?? shot.id}」分镜候选已生成（${frameTypes.length} 类）`);
      }
      outputs.image = { type: 'image', value: { media_ids: produced.map((p) => p.media_id) } };
      note = `${shotIds.length} 个镜头 × ${frameTypes.length} 类帧`;
      break;
    }
    case 'gen.shotvideo': {
      const shotIds = collectShotIds(upstream);
      if (!shotIds.length) throw new Error('批量镜头视频节点缺少上游镜头列表');
      const videoMode = String(node.config.video_mode ?? 'first_last') as 'first_last' | 'i2v' | 't2v';
      const videoModel = resolveVideoModel(preferredModelIds.video);
      const produced: Array<{ media_id: string; duration: number }> = [];

      for (const shotId of shotIds) {
        const shot = col<Shot>('shots').get(shotId);
        if (!shot) { ctx.log(`镜头 ${shotId} 不存在，跳过`, 'warn'); continue; }
        ctx.throwIfCancelled();
        const fps = shot.fps || 24;
        const sec = shot.duration_frames / fps;
        const aligned = alignDurationToModel(videoModel, sec);
        const first = lockedFrameOf(shot.id, 'first');
        const last = videoMode === 'first_last' ? lockedFrameOf(shot.id, 'last') : undefined;
        if (videoMode !== 't2v' && !first) throw new Error(`镜头「${shot.title ?? shot.id}」缺少已锁定的首帧`);
        if (videoMode === 'first_last' && !last) throw new Error(`镜头「${shot.title ?? shot.id}」缺少已锁定的尾帧`);
        assertVideoCapability(videoModel, {
          durationSec: aligned.durationSec,
          needFirstFrame: videoMode !== 't2v',
          needLastFrame: videoMode === 'first_last',
        });
        const chars = await charPayloads(upstream);
        const video = await genVideo({
          prompt: [shot.motion_prompt ?? shot.first_frame_prompt ?? shot.title ?? '', assemblePrompt(toPromptParts(chars))].filter(Boolean).join('；'),
          motion: shot.motion_prompt ?? shot.shot_language_json?.camera_move,
          duration: aligned.durationSec,
          fps,
          baseImageMediaId: first,
          lastImageMediaId: last,
          provenanceModelId: preferredModelIds.video,
        });
        media_ids.push(video.media_id);
        produced.push({ media_id: video.media_id, duration: video.duration });
        ctx.log(`镜头「${shot.title ?? shot.id}」视频完成（${video.duration}s）`);
      }
      outputs.video = { type: 'video', value: { media_ids: produced.map((p) => p.media_id) } };
      note = `${produced.length} 个镜头视频`;
      break;
    }
    // ---------- 处理 ----------
    case 'proc.frames': {
      const vid = firstByType(upstream, 'video') as { media_id?: string } | undefined;
      if (!vid?.media_id) throw new Error('抽帧节点缺少上游视频');
      const media = getMedia(vid.media_id);
      if (!media) throw new Error('视频媒体不存在');
      const interval = Math.max(0.5, Number(node.config.interval ?? 1));
      ctx.throwIfCancelled();
      const outDir = path.join(TMP_DIR, `frames_${Date.now()}`);
      const framePaths = await withMediaFile(media.storage_uri, (inputPath) => extractFrames(inputPath, outDir, interval, 16));
      const frameIds: string[] = [];
      for (const fp of framePaths) {
        const m = await saveMediaBuffer(defaultWorkspaceId(), path.basename(fp), fs.readFileSync(fp), { provenance: { prompt: '视频抽帧' } });
        frameIds.push(m.id);
        media_ids.push(m.id);
      }
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      outputs.image = { type: 'image', value: { media_ids: frameIds } };
      note = `抽取 ${frameIds.length} 帧`;
      break;
    }
    case 'proc.concat': {
      const vids: Array<{ media_id: string }> = [];
      for (const arr of Object.values(upstream)) {
        for (const v of arr) {
          if (v.type !== 'video' || !v.value || typeof v.value !== 'object') continue;
          const val = v.value as { media_id?: string; media_ids?: string[] };
          // 兼容两种形态：单条 {media_id} 与透传批量 {media_ids:[...]}
          if (typeof val.media_id === 'string') vids.push({ media_id: val.media_id });
          else if (Array.isArray(val.media_ids)) for (const id of val.media_ids) vids.push({ media_id: id });
        }
      }
      if (vids.length === 0) throw new Error('拼接节点缺少上游视频');
      const title = String(node.config.title ?? '拼接成片');
      const clips = vids.map((v) => {
        const m = getMedia(v.media_id);
        if (!m) throw new Error('拼接输入媒体不存在');
        return { storageUri: m.storage_uri, sourceIn: 0, sourceOut: m.duration ?? 3 };
      });
      const outPath = path.join(TMP_DIR, `concat_${Date.now()}.mp4`);
      ctx.throwIfCancelled();
      await renderTimeline(clips, outPath);
      // probe output metadata (duration/resolution/fps) so the editor shows correct info
      let meta: { width?: number; height?: number; duration?: number; fps?: number } = {};
      try {
        const probed = await probeVideo(outPath);
        meta = { width: probed.width, height: probed.height, duration: Math.round(probed.duration * 100) / 100, fps: probed.fps };
      } catch { /* ignore */ }
      const m = await saveMediaFile(defaultWorkspaceId(), `${title}.mp4`, outPath, {
        ...meta,
        provenance: { prompt: `拼接 ${clips.length} 个片段` } });
      try { fs.unlinkSync(outPath); } catch { /* ignore */ }
      media_ids.push(m.id);
      outputs.video = { type: 'video', value: { media_id: m.id } };
      note = `拼接 ${clips.length} 段`;
      break;
    }
    // ---------- 控制 ----------
    case 'review.approve': {
      const count = mediaRefs(upstream).length;
      const t = firstText(upstream);
      // 视频透传：支持「镜头 -> 审核 -> 拼接」的串联链路
      const vids: Array<{ media_id: string }> = [];
      for (const arr of Object.values(upstream)) {
        for (const v of arr) if (v.type === 'video' && v.value && typeof v.value === 'object') vids.push(v.value as { media_id: string });
      }
      outputs.result = { type: 'text', value: t || `审核通过（${count} 个媒体自动放行，MVP 模式）` };
      text = outputs.result.value as string;
      if (vids.length) {
        outputs.video = { type: 'video', value: { media_ids: vids.map((v) => v.media_id) } };
      }
      note = 'MVP 自动放行';
      break;
    }
    default:
      throw new Error(`节点类型 ${node.node_type} 没有实现执行器`);
  }

  return {
    cache_key: '',
    outputs,
    media_ids,
    text,
    note,
  };
}
