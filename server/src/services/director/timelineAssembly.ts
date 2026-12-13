import { createHash } from 'node:crypto';
import { newId, nowIso } from '../../core/ids.js';
import { col } from '../../core/store.js';
import type { DirectorPipeline, GenerationTask, Id, Project, Script, Shot, StoryScene, Timeline, TimelineClip } from '../../domain/types.js';
import { getMedia, mediaStorageExists } from '../media/mediaService.js';

interface VideoCandidate { media_id: Id; duration?: number }

export function listScriptShots(script: Script) {
  const scenes = col<StoryScene>('story_scenes')
    .find((scene) => scene.script_id === script.id && scene.project_id === script.project_id)
    .sort((a, b) => a.episode_index - b.episode_index || a.order_no - b.order_no || a.id.localeCompare(b.id));
  const sceneIndex = new Map(scenes.map((scene, index) => [scene.id, index]));
  const shots = col<Shot>('shots')
    .find((shot) => shot.project_id === script.project_id && sceneIndex.has(shot.story_scene_id))
    .sort((a, b) => sceneIndex.get(a.story_scene_id)! - sceneIndex.get(b.story_scene_id)!
      || a.order_no - b.order_no || a.id.localeCompare(b.id));
  return { scenes, shots };
}

export function shotVideoCandidates(projectId: Id, shotIds: Id[]): Map<Id, VideoCandidate[]> {
  const candidates = new Map<Id, VideoCandidate[]>(shotIds.map((id) => [id, []]));
  for (const shotId of shotIds) {
    const shot = col<Shot>('shots').get(shotId);
    for (const exported of [...(shot?.code_animation_json?.exports ?? [])].reverse()) {
      addCandidate(shotId, exported.media_id, undefined);
    }
  }
  const tasks = col<GenerationTask>('generation_tasks').find((task) =>
    (!task.project_id || task.project_id === projectId) && ['Succeeded', 'PartialSucceeded'].includes(task.status),
  ).sort((a, b) => (b.finished_at ?? b.created_at).localeCompare(a.finished_at ?? a.created_at));

  function addCandidate(shotId: unknown, mediaId: unknown, duration: unknown) {
    if (typeof shotId !== 'string' || typeof mediaId !== 'string') return;
    const versions = candidates.get(shotId);
    if (!versions || versions.some((version) => version.media_id === mediaId)) return;
    versions.push({ media_id: mediaId, duration: typeof duration === 'number' ? duration : undefined });
  }

  for (const task of tasks) {
    if (task.task_type === 'video.generate') {
      addCandidate(task.input_snapshot.shot_id, task.result?.media_id ?? task.output_media_ids?.[0], task.result?.duration);
    } else if (task.task_type === 'director.batch_video' || (task.task_type === 'director.pipeline' && task.input_snapshot.stage === 'video')) {
      const perShot = task.result?.per_shot;
      if (Array.isArray(perShot)) {
        for (const result of perShot) {
          if (result && !result.error) addCandidate(result.shot_id, result.media_id, result.duration);
        }
      } else if (task.task_type === 'director.pipeline' && typeof task.input_snapshot.pipeline_id === 'string') {
        // 旧流水线仅在每个镜头都恰好生成一条视频时保留了可还原的顺序。
        const pipeline = col<DirectorPipeline>('director_pipelines').get(task.input_snapshot.pipeline_id);
        const outputs = task.output_media_ids ?? [];
        if (pipeline?.project_id === projectId && pipeline.stage === 'video' && pipeline.task_ids.at(-1) === task.id
          && outputs.length === pipeline.shot_ids.length && task.result?.succeeded === outputs.length && task.result.failed === 0) {
          pipeline.shot_ids.forEach((id, index) => addCandidate(id, outputs[index], undefined));
        }
      }
    }
  }
  return candidates;
}

export async function findUsableShotVideo(workspaceId: Id, candidates: VideoCandidate[]) {
  for (const candidate of candidates) {
    const media = getMedia(candidate.media_id);
    if (!media || media.media_type !== 'video' || media.workspace_id !== workspaceId) continue;
    const duration = media.duration && media.duration > 0 ? media.duration : candidate.duration;
    if (duration == null || !Number.isFinite(duration) || duration <= 0) continue;
    if (await mediaStorageExists(media.storage_uri)) return { media_id: media.id, duration };
  }
  return null;
}

class AssemblyConflict extends Error {
  readonly status = 409;
}

const aspectSizes = new Map<string, [number, number]>([
  ['16:9', [1920, 1080]],
  ['9:16', [1080, 1920]],
  ['1:1', [1080, 1080]],
  ['2.35:1', [1920, 818]],
]);

export async function prepareTimelineAssembly(script: Script, project: Project, shotIds?: Id[]) {
  const { scenes, shots } = listScriptShots(script);
  const requested = shotIds && new Set(shotIds);
  const selected = requested ? shots.filter((shot) => requested.has(shot.id)) : shots;
  if (requested && selected.length !== requested.size) throw new AssemblyConflict('选中的镜头已删除或不属于当前剧本');
  const sceneById = new Map(scenes.map((scene) => [scene.id, scene]));
  const candidates = shotVideoCandidates(project.id, selected.map((shot) => shot.id));
  const entries = await Promise.all(selected.map(async (shot) => {
    const versions = candidates.get(shot.id) ?? [];
    const choices = shot.selected_video_media_id
      ? versions.filter((version) => version.media_id === shot.selected_video_media_id)
      : versions;
    const video = await findUsableShotVideo(project.workspace_id, choices);
    return {
      shot_id: shot.id,
      scene_id: shot.story_scene_id,
      scene_title: sceneById.get(shot.story_scene_id)!.title,
      order_no: shot.order_no,
      title: shot.title || `镜头 ${shot.order_no}`,
      status: video ? 'ready' as const : versions.length || shot.selected_video_media_id ? 'unavailable_video' as const : 'missing_video' as const,
      video,
    };
  }));
  const scenesWithShots = new Set(shots.map((shot) => shot.story_scene_id));
  const emptyScenes = shotIds ? [] : scenes.filter((scene) => !scenesWithShots.has(scene.id));
  const dimensions = aspectSizes.get(project.aspect_ratio) ?? [1920, 1080];
  const scale = project.quality_target === '720p' ? 2 / 3 : project.quality_target === '4K' ? 2 : 1;
  const [width, height] = dimensions.map((size) => 2 * Math.round(size * scale / 2));
  const payload = {
    script_id: script.id,
    script_title: script.title,
    project_id: project.id,
    width,
    height,
    fps: project.fps || 24,
    shots: entries,
    empty_scenes: emptyScenes.map((scene) => ({ id: scene.id, title: scene.title })),
    ready_count: entries.filter((entry) => entry.video).length,
    duration: entries.reduce((sum, entry) => sum + (entry.video?.duration ?? 0), 0),
  };
  const previewId = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { ...payload, preview_id: previewId };
}

type AssemblyPreview = Awaited<ReturnType<typeof prepareTimelineAssembly>>;

export function assembleScriptTimeline(preview: AssemblyPreview, options: { allowPartial?: boolean; previewId?: string } = {}) {
  if (options.previewId !== undefined && options.previewId !== preview.preview_id) {
    throw new AssemblyConflict('镜头或素材已更新，请核对新的装配预览');
  }
  if (!preview.shots.length) throw new AssemblyConflict('当前剧本还没有镜头');
  if (!preview.ready_count) throw new AssemblyConflict('当前剧本还没有可用的镜头视频');
  const partial = preview.ready_count < preview.shots.length || preview.empty_scenes.length > 0;
  if (partial && !options.allowPartial) throw new AssemblyConflict('还有镜头或视频未就绪，请补齐后装配，或选择仅装配已就绪镜头');

  const timelines = col<Timeline>('timelines');
  const existing = timelines.find((timeline) => timeline.project_id === preview.project_id
    && timeline.source?.script_id === preview.script_id && timeline.source.preview_id === preview.preview_id)[0];
  if (existing) return { timeline: existing, reused: true };

  const clips: TimelineClip[] = [];
  let position = 0;
  for (const shot of preview.shots) {
    if (!shot.video) continue;
    clips.push({
      id: newId('clip'),
      source_media_id: shot.video.media_id,
      source_in: 0,
      source_out: shot.video.duration,
      source_label: `${shot.scene_title} · ${shot.order_no}. ${shot.title}`,
      source_shot_id: shot.shot_id,
      position,
    });
    position += shot.video.duration;
  }
  const timestamp = nowIso();
  const timeline = timelines.insert({
    id: newId('tl'),
    created_at: timestamp,
    updated_at: timestamp,
    project_id: preview.project_id,
    name: `${preview.script_title} · ${partial ? '片段草稿' : '剪辑草稿'}`,
    fps: preview.fps,
    width: preview.width,
    height: preview.height,
    source: { script_id: preview.script_id, preview_id: preview.preview_id },
    tracks: [
      { id: newId('trk'), kind: 'video', name: '镜头', clips },
      { id: newId('trk'), kind: 'subtitle', name: '字幕轨', clips: [] },
    ],
  });
  return { timeline, reused: false };
}
