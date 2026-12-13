<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile } from '@/api/client';
import type { Character, DirectorShot, ModelConfig, Scene, StoryScene } from '@/api/types';
import type { MediaAsset, SceneGraph, SceneVersion, Shot, StoryboardTake } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';
import ShotCodeAnimationDialog from './ShotCodeAnimationDialog.vue';
import { followDirectorTask } from './directorTask';

const props = defineProps<{
  shots: DirectorShot[];
  scenes: StoryScene[];
  sceneLibrary: Scene[];
  characters: Character[];
  models: ModelConfig[];
  videoModelId?: string;
  workspaceId?: string;
  submitting: string[];
  splitting: boolean;
}>();
const sceneId = defineModel<string>('sceneId', { required: true });
const emit = defineEmits<{
  generate: [shot: DirectorShot, options?: {
    model_id?: string;
    modification_prompt: string;
    reference_image_media_ids: string[];
    source_video_media_id?: string;
    uploaded_video_media_id?: string;
  }, done?: () => void];
  edit: [shot: DirectorShot];
  select: [shotId: string, mediaId: string | null, done: () => void];
  refresh: [];
}>();

const versionShotId = ref('');
const selectedCandidate = ref('');
const versionModelId = ref('');
const modificationPrompt = ref('');
const versionReferences = ref<Array<{ id: string; filename: string; media_type: 'image' | 'video' }>>([]);
const uploadingReferences = ref(false);
const regeneratingVersion = ref(false);
const waitingForNewVersion = ref(false);
const existingVersionIds = ref(new Set<string>());
const versionFileInput = ref<HTMLInputElement>();
const saving = ref(false);
const frameDialog = ref(false);
const frameShot = ref<Shot>();
const frameType = ref<StoryboardTake['frame_type']>('first');
const frameTakes = ref<StoryboardTake[]>([]);
const frameMedia = ref<Record<string, MediaAsset>>({});
const generatingFrames = ref(false);
const animationDialog = ref(false);
const animationShot = ref<DirectorShot>();
const animationMode = ref<'shot' | 'scene'>('shot');
const animationSceneName = ref('');
const animationSceneGraph = ref<SceneGraph>();
const versionShot = computed(() => props.shots.find((shot) => shot.id === versionShotId.value));
const preview = computed(() => versionShot.value?.videos.find((item) => item.media_id === selectedCandidate.value));
const videoModels = computed(() => props.models.filter((model) => model.enabled && model.capability === 'video_gen'));
const versionModel = computed(() => props.models.find((model) => model.id === versionModelId.value));
const supportsVideoToVideo = computed(() => {
  const model = versionModel.value;
  const modes = model?.video_config?.supported_modes;
  return modes?.length ? modes.includes('v2v') : model?.feature_flags?.video_to_video === true;
});
const supportsImageReferences = computed(() => {
  const modes = versionModel.value?.video_config?.supported_modes;
  return modes?.length ? modes.includes('multi_ref') : versionModel.value?.feature_flags?.multi_reference === true;
});
const versionGenerating = computed(() => Boolean(versionShot.value && running(versionShot.value)));
const groups = computed(() => props.scenes
  .filter((scene) => !sceneId.value || sceneId.value === scene.id)
  .map((scene) => ({ scene, shots: props.shots.filter((shot) => shot.story_scene_id === scene.id) })));
const ready = computed(() => props.shots.filter((shot) => shot.videos.length).length);
const plannedDuration = computed(() => props.shots.reduce((sum, shot) => sum + (shot.generation_duration_sec ?? shot.duration), 0));
const running = (shot: DirectorShot) => ['Queued', 'Running', 'Validating'].includes(shot.video_task?.status ?? '');
const cast = (shot: DirectorShot) => [...new Set([
  ...shot.character_refs.map((ref) => props.characters.find((item) => item.id === ref.character_id)?.name).filter(Boolean),
  ...(shot.character_names ?? []),
])].join('、');
const location = (scene: StoryScene, shot: DirectorShot) =>
  props.sceneLibrary.find((item) => item.id === scene.scene_id)?.name ?? shot.shot_language_json.environment ?? scene.environment_state;
const videoMode = (shot: DirectorShot) => {
  const model = props.models.find((item) => item.id === shot.model_id);
  const modes = model?.video_config?.supported_modes ?? [];
  if (shot.first_frame_media_id && shot.last_frame_media_id
    && (modes.includes('first_last_frame') || model?.feature_flags?.last_frame)) return '将使用首尾帧';
  if (shot.first_frame_media_id && (modes.includes('i2v') || model?.feature_flags?.first_frame)) return '将使用首帧';
  return '自动选择生成模式';
};

function showVersions(shot: DirectorShot) {
  selectedCandidate.value = shot.selected_video_media_id ?? shot.videos[0]?.media_id ?? '';
  versionModelId.value = shot.model_id || props.videoModelId || videoModels.value[0]?.id || '';
  modificationPrompt.value = '';
  versionReferences.value = [];
  waitingForNewVersion.value = false;
  existingVersionIds.value = new Set(shot.videos.map((video) => video.media_id));
  versionShotId.value = shot.id;
}

async function uploadVersionReferences(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';
  if (!files.length) return;
  if (files.some((file) => !file.type.startsWith('image/') && !file.type.startsWith('video/'))) {
    ElMessage.warning('请上传图片或视频文件');
    return;
  }
  const incomingVideos = files.filter((file) => file.type.startsWith('video/')).length;
  const existingVideos = versionReferences.value.filter((item) => item.media_type === 'video').length;
  if (incomingVideos + existingVideos > 1) {
    ElMessage.warning('一次只能上传一个视频作为生成源');
    return;
  }
  uploadingReferences.value = true;
  try {
    const uploaded = await Promise.all(files.map(async (file) => {
      const media = await uploadFile(file, props.workspaceId);
      if (media.media_type !== 'image' && media.media_type !== 'video') throw new Error(`「${file.name}」不是图片或视频文件`);
      return { id: media.id, filename: media.filename, media_type: media.media_type as 'image' | 'video' };
    }));
    versionReferences.value = [...versionReferences.value, ...uploaded];
  } catch (err) { ElMessage.error((err as Error).message); }
  finally { uploadingReferences.value = false; }
}

function removeVersionReference(mediaId: string) {
  versionReferences.value = versionReferences.value.filter((item) => item.id !== mediaId);
}

function regenerateVersion() {
  const shot = versionShot.value;
  if (!shot || !preview.value || !modificationPrompt.value.trim() || regeneratingVersion.value) return;
  const uploadedVideo = versionReferences.value.find((item) => item.media_type === 'video');
  if (uploadedVideo && !supportsVideoToVideo.value) {
    ElMessage.warning('当前视频模型不支持视频生视频，请移除视频附件或更换支持 V2V 的模型');
    return;
  }
  const images = versionReferences.value.filter((item) => item.media_type === 'image').map((item) => item.id);
  if (images.length && !supportsImageReferences.value) {
    ElMessage.warning('当前视频模型未启用多参考图能力，请移除图片附件或更换支持多参考图的模型');
    return;
  }
  existingVersionIds.value = new Set(shot.videos.map((video) => video.media_id));
  waitingForNewVersion.value = true;
  regeneratingVersion.value = true;
  emit('generate', shot, {
    model_id: versionModelId.value || undefined,
    modification_prompt: modificationPrompt.value.trim(),
    reference_image_media_ids: images,
    source_video_media_id: uploadedVideo || !supportsVideoToVideo.value ? undefined : preview.value.media_id,
    uploaded_video_media_id: uploadedVideo?.id,
  }, () => { regeneratingVersion.value = false; });
}

function choose(mediaId: string | null) {
  if (!versionShot.value) return;
  saving.value = true;
  emit('select', versionShot.value.id, mediaId, () => { saving.value = false; });
}

async function loadFrameCandidates() {
  if (!frameShot.value) return;
  const id = frameShot.value.id;
  const result = await api.get<{ shot: Shot; takes: StoryboardTake[] }>('/shots/' + id);
  if (frameShot.value?.id !== id) return;
  frameShot.value = result.shot;
  frameTakes.value = result.takes.filter((take) => take.frame_type === frameType.value)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const ids = [...new Set(frameTakes.value.flatMap((take) => take.image_media_id ? [take.image_media_id] : []))];
  const files = await Promise.allSettled(ids.filter((mediaId) => !frameMedia.value[mediaId])
    .map((mediaId) => api.get<MediaAsset>('/media/' + mediaId)));
  for (const file of files) if (file.status === 'fulfilled') frameMedia.value[file.value.id] = file.value;
}

async function generateFrameCandidates() {
  if (!frameShot.value) return;
  const id = frameShot.value.id;
  generatingFrames.value = true;
  try {
    const result = await api.post<{ task_ids: string[] }>('/shots/' + id + '/storyboards/generate', {
      count: 2, frame_type: frameType.value,
    });
    await Promise.all(result.task_ids.map((taskId) => followDirectorTask(taskId, () => frameShot.value?.id === id)));
    if (frameShot.value?.id !== id) return;
    await loadFrameCandidates();
    emit('refresh');
    ElMessage.success(frameType.value === 'first' ? '首帧候选已生成' : '尾帧候选已生成');
  } catch (err) { if (frameShot.value?.id === id) ElMessage.error((err as Error).message); }
  finally { generatingFrames.value = false; }
}

function openFrameDialog(shot: DirectorShot, type: 'first' | 'last') {
  frameShot.value = shot;
  frameType.value = type;
  frameTakes.value = [];
  frameDialog.value = true;
  void loadFrameCandidates().catch((err) => ElMessage.error((err as Error).message));
  void generateFrameCandidates();
}

async function updateFrameApproval(take: StoryboardTake) {
  const accepted = take.approval_status === 'locked' || take.approval_status === 'selected';
  try {
    await api.post('/takes/' + take.id + '/select', { status: accepted ? 'candidate' : 'locked' });
    await loadFrameCandidates();
    emit('refresh');
    ElMessage.success(accepted ? '已取消采用该参考帧' : '参考帧已确认，生成视频时将优先使用');
  } catch (err) { ElMessage.error((err as Error).message); }
}

async function openAnimation(shot: DirectorShot, mode: 'shot' | 'scene', sceneId?: string | null) {
  animationShot.value = shot;
  animationMode.value = mode;
  animationSceneName.value = '';
  animationSceneGraph.value = undefined;
  if (mode === 'scene' && sceneId) {
    const scene = props.sceneLibrary.find((item) => item.id === sceneId);
    if (!scene) return;
    try {
      const result = await api.get<{ active_version?: SceneVersion }>('/scenes/' + scene.id);
      animationSceneName.value = scene.name;
      animationSceneGraph.value = result.active_version?.scene_graph_json;
    } catch (err) { ElMessage.error((err as Error).message); return; }
  }
  animationDialog.value = true;
}

watch(versionShot, (shot) => {
  if (versionShotId.value && !shot) versionShotId.value = '';
});

watch(() => versionShot.value?.videos.map((video) => video.media_id), (mediaIds) => {
  if (!waitingForNewVersion.value || !mediaIds || !versionShot.value) return;
  const newest = versionShot.value.videos.find((video) => !existingVersionIds.value.has(video.media_id));
  if (newest) {
    selectedCandidate.value = newest.media_id;
    waitingForNewVersion.value = false;
  }
});
</script>

<template>
  <section class="shot-list">
    <header class="list-header">
      <div>
        <h2>镜头清单</h2>
        <span v-if="shots.length" class="shot-summary">{{ scenes.length }} 个场次 · {{ shots.length }} 个镜头 · {{ plannedDuration.toFixed(1) }} 秒 · {{ ready }} 个已有视频</span>
      </div>
      <el-select v-if="scenes.length" v-model="sceneId" class="scene-filter" aria-label="筛选场次" :empty-values="[null, undefined]">
        <el-option label="全部场次" value="" />
        <el-option v-for="scene in scenes" :key="scene.id" :label="scene.title" :value="scene.id" />
      </el-select>
    </header>
    <div v-if="!groups.length" class="list-empty">
      <el-icon :size="30"><Film /></el-icon>
      <p>剧本编辑完成后，点击「完成编辑并拆镜」生成镜头清单。</p>
    </div>
    <section v-for="{ scene, shots: entries } in groups" :key="scene.id" class="scene-group">
      <div class="scene-heading">
        <el-icon><Location /></el-icon>
        <h3>{{ scene.title }}</h3>
        <span>{{ [scene.time_of_day, entries.length + ' 个镜头'].filter(Boolean).join(' · ') }}</span>
      </div>
      <div v-if="!entries.length" class="scene-empty">这个场次还没有镜头。</div>
      <article v-for="shot in entries" :id="shot.id" :key="shot.id" class="shot-card">
        <div class="shot-main">
          <div class="shot-title">
            <span class="shot-index">{{ String(shot.order_no).padStart(2, '0') }}</span>
            <h4>{{ shot.title || '镜头 ' + shot.order_no }}</h4>
            <span class="shot-duration">{{ shot.generation_duration_sec ?? shot.duration }} 秒</span>
          </div>
          <p v-if="shot.shot_language_json.subject_action" class="shot-action">{{ shot.shot_language_json.subject_action }}</p>
          <dl class="shot-details">
            <div v-if="cast(shot)"><dt>角色</dt><dd>{{ cast(shot) }}</dd></div>
            <div v-if="location(scene, shot)"><dt>场景</dt><dd>{{ location(scene, shot) }}</dd></div>
            <div v-if="shot.shot_language_json.camera_position || shot.shot_language_json.camera_angle || shot.shot_language_json.shot_size || shot.shot_language_json.camera_move">
              <dt>机位</dt><dd>{{ [shot.shot_language_json.camera_position, shot.shot_language_json.camera_angle, shot.shot_language_json.shot_size, shot.shot_language_json.camera_move].filter(Boolean).join(' · ') }}</dd>
            </div>
            <div v-if="shot.shot_language_json.dialogue"><dt>对白</dt><dd>{{ shot.shot_language_json.dialogue }}</dd></div>
          </dl>
          <div v-if="running(shot)" class="video-progress">
            <span>{{ shot.video_task?.status === 'Queued' ? '排队中' : shot.video_task?.stage || '视频生成中' }}</span>
            <el-progress :percentage="shot.video_task?.progress ?? 0" :stroke-width="5" />
          </div>
          <p v-else-if="shot.video_task?.status === 'Failed'" class="shot-error">{{ shot.video_task.error?.message || '视频生成失败，可再次生成。' }}</p>
          <div class="frame-status">
            <span :class="{ approved: shot.first_frame_media_id }">{{ shot.first_frame_media_id ? '首帧已确认' : '首帧待确认' }}</span>
            <span :class="{ approved: shot.last_frame_media_id }">{{ shot.last_frame_media_id ? '尾帧已确认' : '尾帧待确认' }}</span>
          </div>
        </div>
        <div class="shot-actions">
          <div class="frame-actions">
            <el-button size="small" :disabled="splitting" @click="openFrameDialog(shot, 'first')">首帧{{ shot.first_frame_media_id ? ' · 已确认' : '' }}</el-button>
            <el-button size="small" :disabled="splitting" @click="openFrameDialog(shot, 'last')">尾帧{{ shot.last_frame_media_id ? ' · 已确认' : '' }}</el-button>
          </div>
          <el-button type="primary" :loading="running(shot) || submitting.includes(shot.id)" :disabled="splitting"
            @click="emit('generate', shot)">{{ shot.videos.length ? '重新生成' : '生成视频' }}</el-button>
          <span class="generation-mode">{{ videoMode(shot) }}</span>
          <div class="shot-links">
            <el-button link @click="openAnimation(shot, 'shot')">代码动画</el-button>
            <el-button v-if="scene.scene_id" link @click="openAnimation(shot, 'scene', scene.scene_id)">场景动画</el-button>
            <el-button v-if="shot.videos.length" link type="primary" @click="showVersions(shot)">视频版本（{{ shot.videos.length }}）</el-button>
            <el-button link @click="emit('edit', shot)">镜头设置</el-button>
          </div>
          <span v-if="shot.selected_video_media_id" class="selected-mark"><el-icon><Check /></el-icon>已选作剪辑</span>
          <span v-else-if="shot.model_id" class="shot-model">{{ models.find((model) => model.id === shot.model_id)?.display_name }}</span>
        </div>
      </article>
    </section>
  </section>

  <el-dialog :model-value="!!versionShotId" title="镜头视频版本" width="min(640px, calc(100% - 32px))"
    @update:model-value="!$event && (versionShotId = '')">
    <div v-if="versionShot" class="version-dialog">
      <h3>{{ versionShot.title }}</h3>
      <el-select v-model="selectedCandidate" aria-label="视频版本" placeholder="选择一个视频版本">
        <el-option v-for="(video, index) in versionShot.videos" :key="video.media_id" :value="video.media_id"
          :label="'版本 ' + (versionShot.videos.length - index) + (video.duration ? ' · ' + video.duration.toFixed(1) + ' 秒' : '')
            + (video.media_id === versionShot.selected_video_media_id ? ' · 已选作剪辑' : '')" />
      </el-select>
      <MediaPreview v-if="preview" :key="preview.media_id" :storage-uri="preview.storage_uri" media-type="video" height="min(48vh, 350px)" />
      <div class="version-hint">{{ versionShot.selected_video_media_id ? '剪辑草稿将使用已选版本。' : '剪辑草稿默认使用最近可用的版本。' }}</div>
      <el-select v-model="versionModelId" aria-label="重新生成视频模型" placeholder="选择视频生成模型"
        :disabled="regeneratingVersion || uploadingReferences">
        <el-option v-for="model in videoModels" :key="model.id" :value="model.id"
          :label="model.display_name + ((model.video_config?.supported_modes?.length ? model.video_config.supported_modes.includes('v2v') : model.feature_flags?.video_to_video) ? ' · 支持 V2V' : '')" />
      </el-select>
      <el-input v-model="modificationPrompt" type="textarea" :rows="3" maxlength="1200" show-word-limit
        placeholder="描述希望如何修改这个视频，例如调整动作、镜头运动、光线或画面细节" aria-label="视频修改说明"
        :disabled="regeneratingVersion || uploadingReferences" />
      <div class="version-reference-row">
        <input ref="versionFileInput" class="version-file-input" type="file" accept="image/*,video/*" multiple
          :disabled="regeneratingVersion || uploadingReferences" @change="uploadVersionReferences" />
        <el-button :loading="uploadingReferences" :disabled="regeneratingVersion" @click="versionFileInput?.click()">上传图片或视频参考</el-button>
        <span class="version-hint">{{ supportsImageReferences ? '图片会作为参考图。' : '当前模型未启用多参考图。' }}{{ supportsVideoToVideo ? '视频可替代当前版本作为生成源视频。' : '当前模型不支持视频生视频，当前版本不会作为生成输入。' }}</span>
      </div>
      <div v-if="versionReferences.length" class="version-reference-list">
        <el-tag v-for="file in versionReferences" :key="file.id" closable :type="file.media_type === 'video' ? 'warning' : 'info'"
          @close="removeVersionReference(file.id)">{{ file.filename }} · {{ file.media_type === 'video' ? '视频源' : '参考图' }}</el-tag>
      </div>
    </div>
    <template #footer>
      <el-button v-if="versionShot?.selected_video_media_id" :disabled="saving" @click="choose(null)">恢复自动选片</el-button>
      <el-button :loading="regeneratingVersion || submitting.includes(versionShot?.id ?? '') || versionGenerating"
        :disabled="!preview || !modificationPrompt.trim() || uploadingReferences || submitting.includes(versionShot?.id ?? '') || versionGenerating"
        @click="regenerateVersion">修改并重新生成</el-button>
      <el-button type="primary" :loading="saving" :disabled="!preview || selectedCandidate === versionShot?.selected_video_media_id"
        @click="preview && choose(preview.media_id)">选用此版本剪辑</el-button>
    </template>
  </el-dialog>

  <el-dialog v-model="frameDialog" :title="frameType === 'first' ? '镜头首帧' : '镜头尾帧'" width="min(760px, calc(100% - 32px))">
    <div v-loading="generatingFrames" class="frame-dialog">
      <p v-if="frameShot" class="frame-caption">{{ frameShot.title || '镜头 ' + frameShot.order_no }} · {{ frameType === 'first' ? frameShot.first_frame_prompt || frameShot.shot_language_json.subject_action : frameShot.last_frame_prompt || frameShot.motion_prompt }}</p>
      <div v-if="frameTakes.length" class="frame-grid">
        <article v-for="take in frameTakes" :key="take.id" class="frame-take">
          <MediaPreview :storage-uri="take.image_media_id ? frameMedia[take.image_media_id]?.storage_uri : null" media-type="image" height="160px" />
          <div class="take-footer">
            <span>{{ take.approval_status === 'locked' || take.approval_status === 'selected' ? '已确认采用' : take.approval_status === 'rejected' ? '已排除' : '候选参考帧' }}</span>
            <el-button v-if="take.image_media_id" size="small" :type="take.approval_status === 'locked' || take.approval_status === 'selected' ? 'success' : 'primary'"
              @click="updateFrameApproval(take)">{{ take.approval_status === 'locked' || take.approval_status === 'selected' ? '取消采用' : '确认采用' }}</el-button>
            <el-tag v-else size="small">生成中</el-tag>
          </div>
        </article>
      </div>
      <el-empty v-else-if="!generatingFrames" description="还没有候选图，生成完成后会显示在这里" />
    </div>
    <template #footer>
      <el-button :loading="generatingFrames" @click="generateFrameCandidates">重新生成候选</el-button>
      <el-button @click="frameDialog = false">完成</el-button>
    </template>
  </el-dialog>

  <ShotCodeAnimationDialog v-if="animationDialog && animationShot" v-model="animationDialog" :shot="animationShot"
    :mode="animationMode" :scene-name="animationSceneName" :scene-graph="animationSceneGraph" @updated="emit('refresh')" />
</template>

<style scoped>
.shot-list { display: grid; gap: 17px; }
.list-header, .scene-heading, .shot-title, .shot-links { display: flex; align-items: center; gap: 9px; }
.list-header { justify-content: space-between; align-items: flex-start; }
.list-header h2 { margin: 0 0 4px; font-size: 20px; }
.shot-summary, .scene-heading span, .shot-model { color: var(--wb-text-dim); font-size: 12px; }
.scene-filter { max-width: 230px; }
.scene-group { display: grid; gap: 8px; min-width: 0; }
.scene-heading { min-width: 0; padding: 4px 0; color: var(--wb-text); }
.scene-heading h3 { margin: 0; font-size: 14px; font-weight: 650; }
.scene-heading span { margin-left: auto; text-align: right; }
.shot-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 14px;
  padding: 14px;
  scroll-margin-top: 16px;
  border: 1px solid var(--wb-border);
  background: var(--wb-panel);
  border-radius: var(--wb-radius-sm);
}
.shot-title h4 { margin: 0; font-size: 14px; min-width: 0; overflow-wrap: anywhere; }
.shot-index, .shot-duration { font-variant-numeric: tabular-nums; white-space: nowrap; }
.shot-index { color: var(--wb-text-dim); font-size: 12px; }
.shot-duration { color: var(--wb-accent); font-size: 12px; }
.shot-action { margin: 8px 0 3px; line-height: 1.6; overflow-wrap: anywhere; }
.shot-details { display: grid; gap: 5px; margin: 9px 0 0; font-size: 12px; }
.shot-details div { display: flex; gap: 8px; overflow-wrap: anywhere; }
.shot-details dt { color: var(--wb-text-dim); flex: 0 0 25px; }
.shot-details dd { margin: 0; }
.shot-actions { display: grid; align-content: start; justify-items: end; gap: 8px; }
.frame-actions { display: flex; gap: 5px; }
.frame-status { display: flex; gap: 8px; margin-top: 10px; color: var(--wb-text-dim); font-size: 11px; }
.frame-status .approved { color: var(--wb-success); }
.shot-links { flex-wrap: wrap; justify-content: end; }
.shot-links .el-button { margin: 0; }
.selected-mark { display: inline-flex; gap: 4px; align-items: center; color: var(--wb-success); font-size: 12px; }
.shot-error { color: var(--wb-danger); font-size: 12px; margin: 8px 0 0; }
.video-progress { margin-top: 10px; color: var(--wb-text-dim); font-size: 12px; }
.list-empty, .scene-empty { color: var(--wb-text-dim); background: var(--wb-bg-soft); border-radius: var(--wb-radius-sm); padding: 16px; }
.list-empty { display: grid; min-height: 210px; place-content: center; text-align: center; justify-items: center; }
.version-dialog { display: grid; gap: 12px; }
.version-dialog h3 { margin: 0; color: var(--wb-text); }
.version-hint { color: var(--wb-text-dim); }
.version-reference-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.version-file-input { display: none; }
.version-reference-list { display: flex; flex-wrap: wrap; gap: 6px; }
.frame-dialog { display: grid; gap: 12px; }
.frame-caption { margin: 0; color: var(--wb-text-dim); font-size: 12px; line-height: 1.6; }
.frame-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
.frame-take { display: grid; align-content: start; gap: 8px; min-width: 0; padding: 8px; border: 1px solid var(--wb-border); border-radius: var(--wb-radius-sm); }
.take-footer { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: var(--wb-text-dim); font-size: 12px; }
@media (max-width: 780px) {
  .shot-card { grid-template-columns: 1fr; }
  .shot-actions { display: flex; align-items: center; flex-wrap: wrap; }
  .list-header { flex-wrap: wrap; }
}
</style>
