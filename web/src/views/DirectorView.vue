<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type {
  Asset, Character, DirectorShot, ModelConfig, ProductionProfile, ProfileResolution, Scene, Script, ScriptReference, StoryScene,
} from '@/api/types';
import { useProjectStore } from '@/stores/project';
import ScreenplayEditor from '@/components/director/ScreenplayEditor.vue';
import DirectorShotList from '@/components/director/DirectorShotList.vue';
import DirectorShotEditor from '@/components/director/DirectorShotEditor.vue';
import TimelineAssemblyDialog from '@/components/director/TimelineAssemblyDialog.vue';
import { followDirectorTask, isPending } from '@/components/director/directorTask';

type ShotList = { scenes: StoryScene[]; shots: DirectorShot[]; split_task_id?: string };
type Draft = { title: string; description: string; text: string; references: ScriptReference[] };
type DraftTarget = 'description' | 'body';
const router = useRouter();
const projectStore = useProjectStore();
const projectId = computed(() => projectStore.current?.id ?? '');
const scripts = ref<Script[]>([]);
const scriptId = ref('');
const script = computed(() => scripts.value.find((item) => item.id === scriptId.value));
const draft = reactive<Draft>(draftFromScript());
const unsavedDrafts = new Map<string, Draft>();
const editor = ref<InstanceType<typeof ScreenplayEditor>>();
const models = ref<ModelConfig[]>([]);
const characters = ref<Character[]>([]);
const sceneLibrary = ref<Scene[]>([]);
const assets = ref<Asset[]>([]);
const resolution = ref<ProfileResolution>();
const settings = reactive({ video_model_id: '', text_model_id: '', max_shot_duration_sec: 10, avg_shot_duration_sec: 4 });
const shotList = ref<ShotList>({ scenes: [], shots: [] });
const activeSceneId = ref('');
const shotEditorId = ref('');
const tab = ref<'script' | 'shots'>('script');
const loading = ref(false);
const saving = ref(false);
const submittingSplit = ref(false);
const splitTaskId = ref('');
const splitStage = ref('');
const splitError = ref('');
const videoSubmissions = ref<string[]>([]);
const assemblyDialog = ref(false);
const aiDialog = ref(false);
const aiTarget = ref<DraftTarget>('body');
const aiBrief = ref('');
const useCurrentText = ref(true);
const aiWriting = ref(false);
const advancedTask = ref(false);
const extractDialog = ref(false);
const elements = ref<Array<{ name: string; kind: 'characters' | 'environments' | 'props'; create: boolean }>>([]);
let projectRequest = 0;
let workbenchVersion = 0;
let lastShotRequest = 0;

const videoModels = computed(() => models.value.filter((item) => item.capability === 'video_gen' && item.enabled));
const textModels = computed(() => models.value.filter((item) => ['text', 'vision'].includes(item.capability) && item.enabled));
const videoModel = computed(() => videoModels.value.find((item) => item.id === (settings.video_model_id || resolution.value?.default_video_model_id)));
const textModel = computed(() => textModels.value.find((item) => item.id === (settings.text_model_id || resolution.value?.default_text_model_id)));
const videoMaximum = computed(() => Number(videoModel.value?.limits?.max_duration ?? 0));
const videoMinimum = computed(() => Number(videoModel.value?.limits?.min_duration ?? 1));
const videoTiers = computed(() => {
  const tiers = videoModel.value?.limits?.supported_durations;
  return Array.isArray(tiers) ? [...new Set(tiers.filter((value): value is number => typeof value === 'number' &&
    value <= videoMaximum.value && value >= videoMinimum.value))].sort((a, b) => a - b) : [];
});
const hasActiveVideo = computed(() => shotList.value.shots.some((shot) => isPending(shot.video_task?.status)));
const splitting = computed(() => submittingSplit.value || !!splitTaskId.value);
const busy = computed(() => saving.value || aiWriting.value || splitting.value || advancedTask.value);
const savedDraft = computed(() => draftFromScript(script.value));
const contentChanged = computed(() => draft.text !== savedDraft.value.text || JSON.stringify(draft.references) !== JSON.stringify(savedDraft.value.references));
const dirty = computed(() => contentChanged.value || draft.title !== savedDraft.value.title || draft.description !== savedDraft.value.description);
const canWrite = computed(() => !!(aiBrief.value.trim() || draft.title.trim() || draft.description.trim() || (useCurrentText.value && draft.text.trim())));
const staleList = computed(() => shotList.value.shots.length > 0 && (
  contentChanged.value || (script.value?.shot_plan_version !== undefined && script.value.shot_plan_version !== script.value.version)
  || shotList.value.shots.some((shot) => shot.model_id && videoModel.value && shot.model_id !== videoModel.value.id)
  || shotList.value.shots.some((shot) => (shot.generation_duration_sec ?? shot.duration) > Math.min(settings.max_shot_duration_sec, videoMaximum.value || Infinity))
));
const activeScene = computed(() => shotList.value.scenes.find((scene) => scene.id === activeSceneId.value) ?? shotList.value.scenes[0]);

function draftFromScript(item?: Script): Draft {
  if (!item) return { title: '', description: '', text: '', references: [] };
  const episodes = item.structured_content.episodes?.flatMap((episode) => [
    episode.title, ...episode.story_scenes.map((scene) => [
      [scene.title, scene.environment, scene.time_of_day].filter(Boolean).join(' · '), scene.summary,
    ].filter(Boolean).join('\n')),
  ]).join('\n\n');
  return {
    title: item.title,
    description: item.description ?? (item.structured_content.synopsis?.trim() || item.logline || ''),
    text: item.content_text ?? (episodes || item.structured_content.synopsis || item.source_brief || ''),
    references: item.references ?? [],
  };
}

function setScript(item: Script) {
  const index = scripts.value.findIndex((value) => value.id === item.id);
  if (index >= 0) scripts.value[index] = item;
  else scripts.value.unshift(item);
}

function cacheDraft() {
  if (projectId.value && dirty.value) {
    unsavedDrafts.set(projectId.value + ':' + scriptId.value, { ...draft });
  }
}

function error(err: unknown) { ElMessage.error((err as Error).message); }

function useProfile(result: ProfileResolution) {
  resolution.value = result;
  Object.assign(settings, {
    video_model_id: result.profile.video_model_id ?? '',
    text_model_id: result.profile.text_model_id ?? '',
    max_shot_duration_sec: result.profile.max_shot_duration_sec,
    avg_shot_duration_sec: result.profile.avg_shot_duration_sec,
  });
}

async function refreshShotList() {
  const id = scriptId.value;
  if (!id) return;
  const version = workbenchVersion;
  const request = ++lastShotRequest;
  const result = await api.get<ShotList>('/scripts/' + id + '/shot-list');
  if (version !== workbenchVersion || id !== scriptId.value || request !== lastShotRequest) return;
  shotList.value = result;
  if (!result.scenes.some((item) => item.id === activeSceneId.value)) activeSceneId.value = '';
  if (result.split_task_id && !splitTaskId.value) void monitorSplit(result.split_task_id, id, version);
}

async function openScript(id: string, project: string) {
  const version = ++workbenchVersion;
  scriptId.value = id;
  Object.assign(draft, unsavedDrafts.get(project + ':' + id) ?? draftFromScript(script.value));
  void nextTick(() => { if (version === workbenchVersion) editor.value?.resetHistory(); });
  tab.value = 'script';
  activeSceneId.value = '';
  shotEditorId.value = '';
  shotList.value = { scenes: [], shots: [] };
  assemblyDialog.value = false;
  aiDialog.value = false;
  aiWriting.value = false;
  advancedTask.value = false;
  extractDialog.value = false;
  submittingSplit.value = false;
  splitTaskId.value = '';
  splitStage.value = '';
  splitError.value = '';
  videoSubmissions.value = [];
  resolution.value = undefined;
  if (!project) return;
  loading.value = true;
  try {
    const query = '?project_id=' + project + (id ? '&script_id=' + id : '');
    const [profile] = await Promise.all([api.get<ProfileResolution>('/production-profiles/resolve' + query), refreshShotList()]);
    if (version === workbenchVersion) useProfile(profile);
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally { if (version === workbenchVersion) loading.value = false; }
}

async function changeScript(id: string) {
  if (id === scriptId.value) {
    if (!id) {
      tab.value = 'script';
      await nextTick(() => editor.value?.focus());
    }
    return;
  }
  cacheDraft();
  await openScript(id, projectId.value);
  if (!id) await nextTick(() => editor.value?.focus());
}

watch(projectId, async (project, previous) => {
  if (previous && dirty.value) unsavedDrafts.set(previous + ':' + scriptId.value, { ...draft });
  const request = ++projectRequest;
  workbenchVersion++;
  if (!project) {
    await openScript('', '');
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const query = '?project_id=' + project;
    const [scriptResult, charResult, sceneResult, assetResult, modelResult] = await Promise.all([
      api.get<ListResult<Script>>('/scripts' + query), api.get<ListResult<Character>>('/characters' + query),
      api.get<ListResult<Scene>>('/scenes' + query), api.get<ListResult<Asset>>('/assets' + query),
      api.get<ListResult<ModelConfig>>('/models'),
    ]);
    if (request !== projectRequest) return;
    scripts.value = scriptResult.items.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    characters.value = charResult.items;
    sceneLibrary.value = sceneResult.items;
    assets.value = assetResult.items;
    models.value = modelResult.items;
    await openScript(scripts.value[0]?.id ?? '', project);
  } catch (err) { if (request === projectRequest) error(err); }
  finally { if (request === projectRequest) loading.value = false; }
}, { immediate: true });

watch([hasActiveVideo, scriptId], ([active], _, onCleanup) => {
  if (!active) return;
  const interval = window.setInterval(() => { void refreshShotList().catch(() => {}); }, 2000);
  onCleanup(() => window.clearInterval(interval));
});
onBeforeUnmount(() => { workbenchVersion++; projectRequest++; });

async function persistDraft() {
  const project = projectId.value;
  const version = workbenchVersion;
  const current = script.value;
  const payload = {
    title: draft.title.trim() || '未命名剧本', description: draft.description.trim(), content_text: draft.text, references: draft.references,
  };
  const result = current
    ? await api.patch<Script>('/scripts/' + current.id, { ...payload, expected_version: current.version })
    : await api.post<Script>('/scripts', { ...payload, project_id: project });
  if (version !== workbenchVersion) return;
  unsavedDrafts.delete(project + ':' + scriptId.value);
  setScript(result);
  scriptId.value = result.id;
  Object.assign(draft, draftFromScript(result));
  return result;
}

async function saveProfile(id: string) {
  const current = resolution.value?.profile;
  if (!current) throw new Error('制作配置还未加载，请重新打开剧本');
  const data = { ...settings, video_model_id: settings.video_model_id || null, text_model_id: settings.text_model_id || null };
  if (current.script_id === id) {
    if (Object.entries(data).every(([field, value]) => (current[field as keyof ProductionProfile] ?? null) === value)) return current;
    return api.patch<ProductionProfile>('/production-profiles/' + current.id, data);
  }
  const { id: _, created_at, updated_at, ...inherited } = current;
  return api.post<ProductionProfile>('/production-profiles', { ...inherited, ...data, script_id: id });
}

async function saveDraft() {
  saving.value = true;
  const version = workbenchVersion;
  try {
    const item = await persistDraft();
    if (!item) return;
    if (resolution.value) {
      const profile = await saveProfile(item.id);
      if (version !== workbenchVersion) return;
      resolution.value = { ...resolution.value, profile };
    }
    ElMessage.success('剧本已保存');
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally { saving.value = false; }
}

async function importText(content: string) {
  const version = workbenchVersion;
  if (draft.text.trim() && !await ElMessageBox.confirm('导入会替换编辑器中的正文。', '导入文本', {
    confirmButtonText: '替换正文', cancelButtonText: '取消', type: 'warning',
  }).then(() => true).catch(() => false)) return;
  if (version !== workbenchVersion) return;
  draft.text = content;
  splitError.value = '';
  await nextTick(() => editor.value?.focus());
}

function showAiDialog(target: DraftTarget) {
  aiTarget.value = target;
  aiBrief.value = '';
  useCurrentText.value = !!draft.text.trim();
  aiDialog.value = true;
}

async function writeWithAI() {
  const version = workbenchVersion;
  const target = aiTarget.value;
  aiWriting.value = true;
  try {
    const content = useCurrentText.value ? draft.text : '';
    const result = await api.post<{ task_id: string }>('/scripts/draft', {
      project_id: projectId.value, target, title: draft.title, description: draft.description, brief: aiBrief.value,
      content_text: content, references: useCurrentText.value ? draft.references : [],
      text_model_id: settings.text_model_id || undefined,
    });
    const task = await followDirectorTask(result.task_id, () => version === workbenchVersion);
    if (!task) return;
    const generated = task.result as { description?: string; content_text?: string; references?: ScriptReference[] };
    if (target === 'description') {
      if (!generated?.description) throw new Error('文本模型没有返回剧本描述');
      draft.description = generated.description;
    } else {
      if (!generated?.content_text) throw new Error('文本模型没有返回剧本正文');
      const references = new Map(draft.references.map((item) => [item.label, item]));
      for (const item of generated.references ?? []) references.set(item.label, item);
      draft.text = generated.content_text;
      draft.references = [...references.values()];
      splitError.value = '';
    }
    aiDialog.value = false;
    ElMessage.success(target === 'description' ? '剧本描述已生成' : '剧本正文已生成');
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally { if (version === workbenchVersion) aiWriting.value = false; }
}

async function monitorSplit(taskId: string, id: string, version: number) {
  splitTaskId.value = taskId;
  splitStage.value = '等待 AI 拆镜';
  splitError.value = '';
  const active = () => version === workbenchVersion;
  try {
    const task = await followDirectorTask(taskId, active, (item) => { splitStage.value = item.stage || '等待 AI 拆镜'; });
    if (!task) return;
    const fresh = await api.get<Script>('/scripts/' + id);
    if (!active()) return;
    setScript(fresh);
    await refreshShotList();
    if (!active()) return;
    activeSceneId.value = '';
    tab.value = 'shots';
    ElMessage.success('已生成 ' + shotList.value.shots.length + ' 个镜头');
  } catch (err) {
    if (active()) {
      splitError.value = (err as Error).message;
      tab.value = 'script';
      error(err);
    }
  } finally {
    if (active()) {
      splitTaskId.value = '';
      splitStage.value = '';
    }
  }
}

async function splitScreenplay() {
  if (!draft.text.trim() || !videoMaximum.value || splitting.value) return;
  const version = workbenchVersion;
  if (shotList.value.shots.length && !await ElMessageBox.confirm(
    '重新拆镜会替换当前镜头清单。已生成的视频仍可在素材库和已建立的剪辑草稿中使用。',
    '重新拆镜', { type: 'warning', confirmButtonText: '重新拆镜', cancelButtonText: '取消' },
  ).then(() => true).catch(() => false)) return;
  if (version !== workbenchVersion) return;
  submittingSplit.value = true;
  splitError.value = '';
  try {
    const item = await persistDraft();
    if (!item) return;
    const profile = await saveProfile(item.id);
    if (version !== workbenchVersion) return;
    if (resolution.value) resolution.value = { ...resolution.value, profile };
    const result = await api.post<{ task_id: string }>('/scripts/' + item.id + '/generate_shots', {
      screenplay: true, profile_id: profile.id, video_model_id: settings.video_model_id || undefined,
      text_model_id: settings.text_model_id || undefined,
    });
    if (version === workbenchVersion) void monitorSplit(result.task_id, item.id, version);
  } catch (err) {
    if (version === workbenchVersion) {
      splitError.value = (err as Error).message;
      error(err);
    }
  } finally { if (version === workbenchVersion) submittingSplit.value = false; }
}

async function generateVideo(shot: DirectorShot, modifications?: {
  model_id?: string;
  modification_prompt: string;
  reference_image_media_ids: string[];
  source_video_media_id?: string;
  uploaded_video_media_id?: string;
}, done?: () => void) {
  const version = workbenchVersion;
  videoSubmissions.value = [...videoSubmissions.value, shot.id];
  try {
    await api.post<{ task_id: string }>('/shots/' + shot.id + '/generate_video', {
      mode: 'auto', model_id: shot.model_id || videoModel.value?.id,
      ...modifications,
    });
    if (version === workbenchVersion) {
      await refreshShotList();
      if (modifications) ElMessage.success('修改视频任务已提交，完成后会加入视频版本');
    }
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally {
    done?.();
    if (version === workbenchVersion) videoSubmissions.value = videoSubmissions.value.filter((id) => id !== shot.id);
  }
}

async function batchVideos() {
  const shots = shotList.value.shots.filter((item) => (!activeSceneId.value || item.story_scene_id === activeSceneId.value)
    && !item.videos.length && !isPending(item.video_task?.status) && !videoSubmissions.value.includes(item.id));
  if (!shots.length) {
    ElMessage.info('当前场次没有待生成视频的镜头');
    return;
  }
  await Promise.all(shots.map((shot) => generateVideo(shot)));
}

async function selectVideo(shotId: string, mediaId: string | null, done: () => void) {
  try {
    await api.post('/shots/' + shotId + '/video-selection', { media_id: mediaId });
    await refreshShotList();
    ElMessage.success(mediaId ? '已选用此视频进行剪辑' : '已恢复自动选片');
  } catch (err) { error(err); }
  finally { done(); }
}

async function locateShot(sceneId: string, shotId?: string) {
  activeSceneId.value = sceneId;
  tab.value = 'shots';
  await nextTick();
  if (shotId) document.getElementById(shotId)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function openTimeline(id: string) {
  void router.push({ name: 'editor', query: { timeline_id: id } });
}

function changeVideoModel(id: string) {
  settings.video_model_id = id;
  if (videoMaximum.value > 0) settings.max_shot_duration_sec = videoMaximum.value;
}

async function addScene() {
  if (!scriptId.value) return;
  const { value } = await ElMessageBox.prompt('填写场次名称', '添加场次', {
    inputValidator: (text) => !!text?.trim() || '请输入场次名称',
  }).catch(() => ({ value: '' }));
  if (!value) return;
  try {
    await api.post('/story-scenes', { project_id: projectId.value, script_id: scriptId.value, title: value.trim() });
    await refreshShotList();
  } catch (err) { error(err); }
}

async function bindScene(id: string) {
  if (!activeScene.value) return;
  try {
    await api.patch('/story-scenes/' + activeScene.value.id, { scene_id: id || null });
    await refreshShotList();
  } catch (err) { error(err); }
}

async function addShot() {
  if (!activeScene.value) return;
  try {
    const shot = await api.post<DirectorShot>('/shots', { story_scene_id: activeScene.value.id, project_id: projectId.value });
    await refreshShotList();
    shotEditorId.value = shot.id;
  } catch (err) { error(err); }
}

async function sendToCanvas() {
  try {
    const result = await api.post<{ graph_id: string }>('/workflow-graphs/from-script', { script_id: scriptId.value, layout: 'column', with_review: true });
    void router.push({ name: 'canvas', query: { graph_id: result.graph_id } });
  } catch (err) { error(err); }
}

async function batchFrames() {
  const version = workbenchVersion;
  const shots = shotList.value.shots.filter((item) => !activeSceneId.value || item.story_scene_id === activeSceneId.value);
  advancedTask.value = true;
  try {
    const result = await api.post<{ task_id: string }>('/shots/batch-storyboards', {
      shot_ids: shots.map((item) => item.id), profile_id: resolution.value?.profile.id,
      frame_mode: resolution.value?.profile.frame_mode ?? 'first_last',
    });
    const task = await followDirectorTask(result.task_id, () => version === workbenchVersion);
    if (task) ElMessage.success('参考帧任务完成');
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally { if (version === workbenchVersion) advancedTask.value = false; }
}

async function extractElements() {
  const version = workbenchVersion;
  advancedTask.value = true;
  try {
    const result = await api.post<{ task_id: string }>('/scripts/' + scriptId.value + '/extract');
    const task = await followDirectorTask(result.task_id, () => version === workbenchVersion);
    if (!task) return;
    const candidates = task.result?.candidates as Record<typeof elements.value[number]['kind'], string[]>;
    elements.value = (['characters', 'environments', 'props'] as const).flatMap((kind) =>
      (candidates?.[kind] ?? []).map((name) => ({ name, kind, create: false })));
    extractDialog.value = true;
  } catch (err) { if (version === workbenchVersion) error(err); }
  finally { advancedTask.value = false; }
}

async function confirmElements() {
  const version = workbenchVersion;
  const query = '?project_id=' + projectId.value;
  try {
    const kinds = ['characters', 'environments', 'props'] as const;
    await api.post('/scripts/' + scriptId.value + '/confirm_elements', Object.fromEntries(kinds.map((kind) =>
      [kind, elements.value.filter((item) => item.kind === kind && item.create)])));
    const [charResult, sceneResult, assetResult] = await Promise.all([
      api.get<ListResult<Character>>('/characters' + query), api.get<ListResult<Scene>>('/scenes' + query), api.get<ListResult<Asset>>('/assets' + query),
    ]);
    if (version !== workbenchVersion) return;
    characters.value = charResult.items;
    sceneLibrary.value = sceneResult.items;
    assets.value = assetResult.items;
    extractDialog.value = false;
    ElMessage.success('已添加所选元素');
  } catch (err) { error(err); }
}
</script>

<template>
  <div v-loading="loading" class="director">
    <header class="director-heading">
      <h1>导演台</h1>
      <div v-if="projectId" class="heading-actions">
        <el-select :model-value="scriptId" placeholder="选择剧本" aria-label="切换剧本" filterable
          :disabled="busy || loading" class="script-picker" @change="changeScript">
          <el-option label="未保存的新剧本" value="" />
          <el-option v-for="item in scripts" :key="item.id" :label="item.title" :value="item.id" />
        </el-select>
        <el-button :disabled="busy || loading" @click="changeScript('')"><el-icon><Plus /></el-icon>新建剧本</el-button>
      </div>
    </header>

    <el-empty v-if="!projectId" description="请选择项目后编写剧本">
      <el-button type="primary" @click="router.push({ name: 'projects' })">前往项目管理</el-button>
    </el-empty>
    <template v-else>
      <div class="workspace-tabs">
        <el-radio-group v-model="tab">
          <el-radio-button value="script"><el-icon><EditPen /></el-icon>剧本</el-radio-button>
          <el-radio-button value="shots"><el-icon><Film /></el-icon>镜头清单<span v-if="shotList.shots.length" class="tab-count">{{ shotList.shots.length }}</span></el-radio-button>
        </el-radio-group>
        <el-button :disabled="!shotList.shots.length || splitting" @click="assemblyDialog = true"><el-icon><VideoCamera /></el-icon>装配到剪辑台</el-button>
      </div>

      <div v-show="tab === 'script'" class="editor-layout">
        <section class="director-panel script-panel">
          <div class="script-field">
            <label for="screenplay-title">剧本标题</label>
            <el-input id="screenplay-title" v-model="draft.title" placeholder="输入剧本标题" :disabled="busy" />
          </div>
          <div class="script-field">
            <div class="field-heading">
              <label for="screenplay-description">剧本描述</label>
              <el-button size="small" type="primary" plain :disabled="busy || !resolution" @click="showAiDialog('description')">
                <el-icon><MagicStick /></el-icon>AI 生成描述
              </el-button>
            </div>
            <el-input id="screenplay-description" v-model="draft.description" type="textarea" :autosize="{ minRows: 2, maxRows: 5 }"
              placeholder="概括故事背景、主要人物和核心冲突" :disabled="busy" />
          </div>
          <ScreenplayEditor ref="editor" v-model="draft.text" v-model:references="draft.references"
            :characters="characters" :scenes="sceneLibrary" :disabled="busy" :ai-disabled="!resolution"
            @imported="importText" @generate="showAiDialog('body')" />
          <el-alert v-if="splitError" :title="splitError" type="error" :closable="false" show-icon />
          <footer class="editor-footer">
            <span role="status">{{ splitStage || (dirty ? '有未保存的编辑' : script ? '已保存 · V' + script.version : '') }}</span>
            <div class="footer-actions">
              <el-button :loading="saving" :disabled="busy || (!draft.title.trim() && !draft.description.trim() && !draft.text.trim())" @click="saveDraft">保存剧本</el-button>
              <el-button type="primary" :loading="splitting" :disabled="busy || hasActiveVideo || !resolution || !draft.text.trim() || !videoMaximum"
                @click="splitScreenplay">{{ shotList.shots.length ? '保存并重新拆镜' : '完成编辑并拆镜' }}</el-button>
            </div>
          </footer>
        </section>

        <aside class="director-panel settings-panel">
          <h2>生成设置</h2>
          <el-form label-position="top" :disabled="busy || !resolution">
            <el-form-item label="文本模型">
              <el-select v-model="settings.text_model_id" aria-label="文本模型" :empty-values="[null, undefined]" filterable>
                <el-option :label="settings.text_model_id ? '项目默认' : (textModel?.display_name || '项目默认') + '（自动）'" value="" />
                <el-option v-for="item in textModels" :key="item.id" :value="item.id" :label="item.display_name" />
              </el-select>
            </el-form-item>
            <el-form-item label="视频模型">
              <el-select :model-value="settings.video_model_id" aria-label="视频模型" :empty-values="[null, undefined]" filterable @change="changeVideoModel">
                <el-option :label="settings.video_model_id ? '项目默认' : (videoModel?.display_name || '项目默认') + '（自动）'" value="" />
                <el-option v-for="item in videoModels" :key="item.id" :value="item.id" :label="item.display_name" />
              </el-select>
            </el-form-item>
          </el-form>
          <div v-if="videoMaximum" class="model-limits">
            <span>模型单次最长</span><strong>{{ videoMaximum }} 秒</strong>
            <span v-if="videoTiers.length">支持时长</span><span v-if="videoTiers.length">{{ videoTiers.join(' / ') }} 秒</span>
            <span v-else>最短时长</span><span v-if="!videoTiers.length">{{ videoMinimum }} 秒</span>
          </div>
          <el-alert v-else-if="resolution" title="请选择已配置最大时长的视频模型" type="warning" :closable="false" show-icon />
          <details v-if="videoMaximum" class="extra-settings">
            <summary>拆镜设置</summary>
            <el-form label-position="top" size="small" :disabled="busy">
              <el-form-item label="单镜时长上限（秒）">
                <el-input-number v-model="settings.max_shot_duration_sec" :min="videoMinimum" :max="videoMaximum" :step="0.5" />
              </el-form-item>
              <el-form-item label="期望镜头节奏（秒）">
                <el-input-number v-model="settings.avg_shot_duration_sec" :min="videoMinimum" :max="videoMaximum" :step="0.5" />
              </el-form-item>
            </el-form>
          </details>
          <el-button v-if="script" link :disabled="busy" @click="extractElements">从已保存的剧本提取元素</el-button>
        </aside>
      </div>

      <section v-show="tab === 'shots'" class="director-panel board-panel">
        <el-alert v-if="staleList" title="剧本或模型设置有更新。保存并重新拆镜可更新镜头清单。"
          type="info" :closable="false" show-icon />
        <DirectorShotList v-model:scene-id="activeSceneId" :shots="shotList.shots" :scenes="shotList.scenes"
          :scene-library="sceneLibrary" :characters="characters" :models="models" :video-model-id="videoModel?.id"
          :workspace-id="projectStore.current?.workspace_id" :submitting="videoSubmissions"
          :splitting="splitting" :text-model-id="settings.text_model_id" @generate="generateVideo" @edit="shotEditorId = $event.id"
          @select="selectVideo" @refresh="refreshShotList().catch(error)" />
        <details v-if="scriptId" class="extra-settings">
          <summary>制作工具</summary>
          <div class="extra-actions">
            <el-button size="small" :disabled="busy" @click="addScene">添加场次</el-button>
            <el-select v-if="activeScene" :model-value="activeScene.scene_id || ''" placeholder="关联项目场景" size="small"
              aria-label="关联项目场景" :empty-values="[null, undefined]" :disabled="busy" @change="bindScene">
              <el-option label="未关联场景" value="" />
              <el-option v-for="scene in sceneLibrary" :key="scene.id" :label="scene.name" :value="scene.id" />
            </el-select>
            <el-button size="small" :disabled="busy || !activeScene" @click="addShot">手动添加镜头</el-button>
            <el-button size="small" :loading="advancedTask" :disabled="busy || !shotList.shots.length" @click="batchFrames">批量生成参考帧</el-button>
            <el-button size="small" :disabled="busy || !shotList.shots.length || !!videoSubmissions.length" @click="batchVideos">批量生成待拍视频</el-button>
            <el-button size="small" :disabled="busy || !shotList.shots.length" @click="sendToCanvas">发送到画布</el-button>
          </div>
        </details>
      </section>
    </template>

    <TimelineAssemblyDialog v-model="assemblyDialog" :script-id="scriptId" @assembled="openTimeline" @locate="locateShot" />
    <DirectorShotEditor v-model="shotEditorId" :models="models" :characters="characters" :assets="assets" @updated="refreshShotList().catch(error)" />

    <el-dialog v-model="aiDialog" :title="aiTarget === 'description' ? 'AI 生成剧本描述' : 'AI 生成剧本正文'" width="min(600px, calc(100% - 32px))"
      :close-on-click-modal="!aiWriting" :close-on-press-escape="!aiWriting" :show-close="!aiWriting">
      <el-form label-position="top" :disabled="aiWriting">
        <el-form-item label="创作要求">
          <el-input v-model="aiBrief" type="textarea" :rows="5" :placeholder="aiTarget === 'description'
            ? '补充希望突出的人物、冲突或故事风格。' : '描述想写的情节和风格，或说明如何改编已导入的小说。'" />
        </el-form-item>
        <el-checkbox v-if="draft.text.trim()" v-model="useCurrentText">{{ aiTarget === 'description' ? '根据当前正文生成描述' : '使用当前正文作为改编原稿' }}</el-checkbox>
        <p v-if="aiTarget === 'description' ? draft.description.trim() : draft.text.trim()" class="ai-replacement">
          {{ aiTarget === 'description' ? '生成结果会替换当前描述。' : '生成结果会替换当前正文。' }}
        </p>
      </el-form>
      <template #footer>
        <el-button :disabled="aiWriting" @click="aiDialog = false">取消</el-button>
        <el-button type="primary" :loading="aiWriting" :disabled="!canWrite" @click="writeWithAI">{{ aiTarget === 'description' ? '生成描述' : '生成正文' }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="extractDialog" title="添加剧本中的元素" width="min(520px, calc(100% - 32px))">
      <div v-if="elements.length" class="extracted-elements">
        <el-checkbox v-for="(item, index) in elements" :key="index" v-model="item.create">
          {{ { characters: '角色', environments: '场景', props: '道具' }[item.kind] }} · {{ item.name }}
        </el-checkbox>
      </div>
      <el-empty v-else description="没有提取到可添加的元素" />
      <template #footer>
        <el-button @click="extractDialog = false">取消</el-button>
        <el-button type="primary" :disabled="!elements.some((item) => item.create)" @click="confirmElements">添加所选元素</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.director { display: grid; gap: 15px; max-width: 1500px; margin: 0 auto; min-width: 0; }
.director-heading, .workspace-tabs, .heading-actions, .field-heading, .editor-footer, .footer-actions, .extra-actions {
  display: flex; flex-wrap: wrap; align-items: center; gap: 9px;
}
.director-heading, .workspace-tabs, .editor-footer { justify-content: space-between; }
.director-heading h1 { margin: 0; font-size: 24px; color: var(--wb-text-strong); }
.director .el-button + .el-button { margin: 0; }
.director .el-button > span > .el-icon, .workspace-tabs .el-icon { margin-right: 5px; }
.script-picker { width: min(240px, 42vw); }
.tab-count { margin-left: 5px; font-size: 11px; }
.workspace-tabs { border-bottom: 1px solid var(--wb-border); padding: 1px 0 12px; }
.editor-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(190px, 255px); align-items: start; gap: 14px; }
.director-panel {
  display: grid; gap: 14px; min-width: 0;
  background: var(--wb-card-bg); border: 1px solid var(--wb-border);
  border-radius: var(--wb-radius); padding: 16px;
}
.script-field { display: grid; min-width: 0; gap: 7px; }
.script-field label { color: var(--wb-text); font-size: 13px; font-weight: 600; }
.script-field .el-input { --el-input-height: 37px; }
.field-heading { justify-content: space-between; }
.ai-replacement { margin: 8px 0 0; color: var(--wb-text-dim); font-size: 12px; }
.editor-footer { border-top: 1px solid var(--wb-border); padding-top: 13px; min-height: 45px; }
.editor-footer > span { color: var(--wb-text-dim); font-size: 12px; }
.footer-actions { margin-left: auto; }
.settings-panel h2 { margin: 0; color: var(--wb-text-strong); font-size: 15px; }
.settings-panel .el-form-item:last-child { margin-bottom: 0; }
.settings-panel .el-select { width: 100%; }
.model-limits { display: grid; grid-template-columns: auto 1fr; gap: 7px 8px; font-size: 12px; color: var(--wb-text-dim); padding: 10px; border-radius: 7px; background: var(--wb-bg-soft); }
.model-limits > :nth-child(even) { text-align: right; color: var(--wb-text); }
.extra-settings { border-top: 1px solid var(--wb-border); padding-top: 11px; }
.extra-settings summary { color: var(--wb-text-dim); cursor: pointer; font-size: 12px; }
.extra-settings .el-form, .extra-actions { margin-top: 10px; }
.extra-actions .el-select { width: 145px; }
.extracted-elements { display: grid; }
@media (max-width: 840px) {
  .editor-layout { grid-template-columns: 1fr; }
}
</style>
