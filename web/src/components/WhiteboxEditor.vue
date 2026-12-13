<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Aim, Back, Delete, Document } from '@element-plus/icons-vue';
import { api, mediaUrl, type ListResult } from '@/api/client';
import type { CameraPreset, GenerationTask, MediaAsset, ModelConfig, ModelProvider, SceneGraph, SceneObject, SceneVersion } from '@/api/types';
import MediaLightbox from '@/components/MediaLightbox.vue';
import SceneGenerationChat from '@/components/scenes/SceneGenerationChat.vue';
import SceneViewport from '@/components/scenes/SceneViewport.vue';
import { sceneSource } from '@/components/scenes/sceneThree';

const props = defineProps<{ sceneId: string; sceneName: string; preferredModelId?: string; initialInstruction?: string }>();
const emit = defineEmits<{ back: [] }>();
const viewport = ref<InstanceType<typeof SceneViewport>>();
const chat = ref<InstanceType<typeof SceneGenerationChat>>();
interface SceneViewCapture {
  imageDataUrl: string;
  width: number;
  height: number;
  camera: CameraPreset;
}

function emptyGraph(): SceneGraph {
  return { unit: 'meter', objects: [], cameras: [{ id: 'overview', name: '全景机位', position: [8, 6, 10], target: [0, 1, 0], fov: 55 }] };
}

const graph = shallowRef<SceneGraph>(emptyGraph());
const savedGraph = shallowRef<SceneGraph>(graph.value);
const selectedId = ref<string | null>(null);
const selected = computed(() => graph.value.objects.find((object) => object.id === selectedId.value));
const versions = shallowRef<SceneVersion[]>([]);
const versionId = ref('');
const currentVersion = computed(() => versions.value.find((v) => v.id === versionId.value));
const dirty = computed(() => savedGraph.value !== graph.value);
const loading = ref(true);
const loadError = ref('');
const saving = ref(false);
const generating = ref(false);
const generatingEffectReference = ref(false);
const locked = computed(() => loading.value || !!loadError.value || saving.value || generating.value || generatingEffectReference.value);

const models = shallowRef<ModelConfig[]>([]);
const modelId = ref('');
const loadingModels = ref(true);
const modelLoadError = ref('');
const generationStatus = ref('');
const generationError = ref('');
const messages = shallowRef<Array<
  { role: 'user'; content: string } | { role: 'assistant'; content: string; model: string; code: string }
>>([]);
const draftNotes = new WeakMap<SceneGraph, string>();
const code = ref('');
const codeOpen = ref(false);

const effectReferenceOpen = ref(false);
const capturedView = shallowRef<SceneViewCapture>();
const effectReferencePrompt = ref('');
const effectReferenceStatus = ref('');
const effectReferences = shallowRef<Array<{ id: string; url: string; filename: string; cameraName: string; prompt: string }>>([]);
const zoomImage = ref('');
let disposed = false;

function useVersion(version?: SceneVersion) {
  graph.value = version?.scene_graph_json ?? emptyGraph();
  savedGraph.value = graph.value;
  versionId.value = version?.id ?? '';
  selectedId.value = null;
}

async function frameScene() {
  await nextTick();
  viewport.value?.frameScene();
}

async function loadScene() {
  loading.value = true;
  loadError.value = '';
  try {
    const data = await api.get<{ versions: SceneVersion[]; active_version?: SceneVersion }>(`/scenes/${props.sceneId}`);
    versions.value = data.versions;
    useVersion(data.active_version ?? data.versions.at(-1));
    await Promise.all([frameScene(), loadEffectReferences()]);
  } catch (error) {
    loadError.value = (error as Error).message;
  } finally {
    loading.value = false;
  }
}

async function loadEffectReferences() {
  const selectedVersionId = versionId.value;
  const version = versions.value.find((item) => item.id === selectedVersionId);
  if (!version) {
    effectReferences.value = [];
    return;
  }
  const mediaIds = version.reference_media_ids ?? [];
  const mediaItems = await Promise.all(mediaIds.map(async (id) => {
    try {
      return await api.get<MediaAsset>(`/media/${id}`);
    } catch {
      return undefined;
    }
  }));
  if (versionId.value !== selectedVersionId) return;
  effectReferences.value = mediaItems
    .filter((media): media is MediaAsset => media?.provenance?.params?.['role'] === 'scene_effect_reference')
    .map((media) => ({
      id: media.id,
      url: mediaUrl(media.storage_uri) ?? '',
      filename: media.filename,
      cameraName: graph.value.cameras.find((camera) => camera.id === media.provenance?.camera_id)?.name ?? '当前视角',
      prompt: media.provenance?.prompt ?? '',
    }));
}

async function loadModels() {
  loadingModels.value = true;
  modelLoadError.value = '';
  try {
    const [modelsResult, providersResult] = await Promise.all([
      api.get<ListResult<ModelConfig>>('/models?page_size=500'),
      api.get<ListResult<ModelProvider>>('/models/providers'),
    ]);
    const providers = new Map(providersResult.items.filter((p) => p.enabled).map((p) => [p.id, p]));
    models.value = modelsResult.items.filter((m) => m.enabled && (m.capability === 'text' || m.capability === 'vision') && providers.has(m.provider_id));
    const real = models.value.filter((m) => providers.get(m.provider_id)?.provider_type !== 'mock');
    const candidate = models.value.find((m) => m.id === modelId.value)
      ?? models.value.find((m) => m.id === props.preferredModelId)
      ?? real.find((m) => m.is_default) ?? real[0] ?? models.value.find((m) => m.is_default) ?? models.value[0];
    modelId.value = candidate?.id ?? '';
  } catch (error) {
    modelLoadError.value = `模型加载失败。${(error as Error).message}`;
    modelId.value = '';
  } finally {
    loadingModels.value = false;
  }
}

function commit(next: SceneGraph) {
  const note = draftNotes.get(graph.value);
  if (note) draftNotes.set(next, note);
  graph.value = next;
}

function transformObject(id: string, transform: Pick<SceneObject, 'position' | 'rotation' | 'size'>) {
  if (!locked.value) commit({ ...graph.value, objects: graph.value.objects.map((o) => o.id === id ? { ...o, ...transform } : o) });
}

async function save() {
  if (locked.value || !dirty.value) return;
  saving.value = true;
  const snapshot = graph.value;
  try {
    const version = await api.post<SceneVersion>(`/scenes/${props.sceneId}/versions`, {
      scene_graph_json: snapshot,
      base_version_id: versionId.value || undefined,
      change_note: draftNotes.get(snapshot) ?? '3D 编辑器保存',
    });
    versionId.value = version.id;
    versions.value = [...versions.value, version];
    savedGraph.value = snapshot;
    draftNotes.delete(snapshot);
    await loadEffectReferences();
    ElMessage.success(`已保存版本 v${version.version}`);
  } catch (error) {
    ElMessage.error((error as Error).message);
  } finally {
    saving.value = false;
  }
}

async function confirmDiscard() {
  if (!dirty.value) return true;
  return ElMessageBox.confirm('当前场景草稿尚未保存。确定离开当前版本？', '未保存的场景', { type: 'warning' })
    .then(() => true).catch(() => false);
}

async function switchVersion(id: string) {
  const version = versions.value.find((v) => v.id === id);
  if (!version || id === versionId.value || locked.value || !(await confirmDiscard())) return;
  useVersion(version);
  await Promise.all([frameScene(), loadEffectReferences()]);
}

async function back() {
  if (!generating.value && !saving.value && await confirmDiscard()) emit('back');
}

async function waitTask(id: string, update?: (task: GenerationTask) => void): Promise<GenerationTask> {
  for (let attempt = 0; attempt < 180 && !disposed; attempt++) {
    const task = await api.get<GenerationTask>(`/tasks/${id}`);
    if (task.status === 'Succeeded') return task;
    if (task.status === 'Failed' || task.status === 'Cancelled' || task.status === 'PartialSucceeded') {
      throw new Error(task.error?.message ?? task.stage ?? '任务未完成');
    }
    update?.(task);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('等待任务超时，可在任务中心查看进度');
}

async function generate(instruction: string, saveAfterGeneration = false) {
  const model = models.value.find((m) => m.id === modelId.value);
  if (!model || locked.value) return;
  generating.value = true;
  let generated = false;
  generationError.value = '';
  generationStatus.value = '正在提交生成任务…';
  messages.value = [...messages.value, { role: 'user', content: instruction }];
  void chat.value?.scrollToLatest();
  try {
    const start = await api.post<{ task_id: string }>(`/scenes/${props.sceneId}/generate`, {
      model_id: model.id, instruction, scene_graph_json: graph.value,
    });
    const task = await waitTask(start.task_id, (task) => {
      generationStatus.value = task.stage ?? '正在生成场景…';
    });
    if (disposed) return;
    const result = task.result as { scene_graph_json: SceneGraph; note?: string } | undefined;
    if (!result?.scene_graph_json) throw new Error('生成任务没有返回场景数据');
    const draft = result.scene_graph_json;
    const view = draft.cameras[0];
    const cameraChanged = view && JSON.stringify(view) !== JSON.stringify(graph.value.cameras[0]);
    commit(draft);
    draftNotes.set(draft, `AI 生成 · ${instruction.slice(0, 36)}`);
    selectedId.value = null;
    messages.value = [...messages.value, { role: 'assistant', model: model.display_name,
      content: result.note ?? '场景已更新，可以在上方预览。', code: sceneSource(draft) }];
    generated = true;
    await nextTick();
    if (cameraChanged) viewport.value?.setView(view);
    else viewport.value?.frameScene();
  } catch (error) {
    if (!disposed) generationError.value = (error as Error).message;
  } finally {
    generating.value = false;
    void chat.value?.scrollToLatest();
  }
  if (generated && saveAfterGeneration && !disposed) await save();
}

function showCode(source: string) {
  code.value = source;
  codeOpen.value = true;
}

async function copyCode() {
  try {
    await navigator.clipboard.writeText(code.value);
    ElMessage.success('已复制 Three.js 代码');
  } catch {
    ElMessage.warning('无法访问剪贴板，可下载代码或手动复制');
  }
}

function downloadCode() {
  const url = URL.createObjectURL(new Blob([code.value], { type: 'text/javascript;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'three-scene.js';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openEffectReferences() {
  try {
    const capture = viewport.value?.captureView();
    if (!capture) throw new Error('3D 视口尚未就绪');
    capturedView.value = capture;
    effectReferenceOpen.value = true;
    void loadEffectReferences();
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

async function generateEffectReference() {
  const capture = capturedView.value;
  if (!versionId.value || !capture || dirty.value || generatingEffectReference.value) return;
  generatingEffectReference.value = true;
  effectReferenceStatus.value = '正在提交生成任务…';
  try {
    const start = await api.post<{ task_id: string }>(`/scenes/${props.sceneId}/effect-references`, {
      version_id: versionId.value,
      camera: capture.camera,
      reference_image_data_url: capture.imageDataUrl,
      width: capture.width,
      height: capture.height,
      prompt: effectReferencePrompt.value.trim() || undefined,
    });
    const task = await waitTask(start.task_id, (currentTask) => {
      effectReferenceStatus.value = currentTask.stage ?? '正在生成效果参考图…';
    });
    if (disposed) return;
    const result = task.result as { media_id?: string; output_media_ids?: string[]; reference_media_ids?: string[] } | undefined;
    const generatedIds = result?.media_id ? [result.media_id] : result?.output_media_ids ?? task.output_media_ids ?? [];
    const referenceIds = result?.reference_media_ids
      ?? [...new Set([...(currentVersion.value?.reference_media_ids ?? []), ...generatedIds])];
    versions.value = versions.value.map((version) => version.id === versionId.value
      ? { ...version, reference_media_ids: referenceIds }
      : version);
    await loadEffectReferences();
    ElMessage.success('效果参考图已生成并保存到当前场景版本');
  } catch (error) {
    if (!disposed) ElMessage.error((error as Error).message);
  } finally {
    generatingEffectReference.value = false;
    effectReferenceStatus.value = '';
  }
}

async function removeEffectReference(image: (typeof effectReferences.value)[number]) {
  if (generatingEffectReference.value) return;
  const confirmed = await ElMessageBox.confirm(
    `将「${image.filename}」从当前场景版本的效果参考中移除？`,
    '移除效果参考图',
    { type: 'warning', confirmButtonText: '移除', cancelButtonText: '取消' },
  ).then(() => true).catch(() => false);
  if (!confirmed || !versionId.value) return;
  try {
    const version = await api.delete<SceneVersion>(`/scenes/${props.sceneId}/versions/${versionId.value}/effect-references/${image.id}`);
    versions.value = versions.value.map((item) => item.id === version.id ? version : item);
    effectReferences.value = effectReferences.value.filter((item) => item.id !== image.id);
    ElMessage.success('已从当前场景版本移除效果参考图');
  } catch (error) {
    ElMessage.error((error as Error).message);
  }
}

onMounted(async () => {
  await Promise.all([loadScene(), loadModels()]);
  if (!disposed && props.initialInstruction && !loadError.value && modelId.value) {
    void generate(props.initialInstruction, true);
  }
});
onBeforeUnmount(() => { disposed = true; });
</script>

<template>
  <div class="scene-editor">
    <section class="scene-panel" aria-label="场景编辑器">
      <header class="scene-header">
        <div class="scene-title">
          <el-button text :icon="Back" :disabled="saving || generating || generatingEffectReference" @click="back">返回列表</el-button>
          <h1>{{ sceneName }}</h1>
          <span v-if="dirty" class="draft-state">未保存</span>
        </div>
        <div class="scene-actions">
          <el-dropdown v-if="currentVersion" :disabled="locked" trigger="click" placement="bottom-end" @command="switchVersion">
            <el-button size="small" aria-label="切换场景版本">v{{ currentVersion.version }}</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item v-for="version in [...versions].reverse()" :key="version.id" :command="version.id" :disabled="version.id === versionId">
                  v{{ version.version }} · {{ version.change_note || '场景版本' }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-button size="small" :disabled="locked || dirty || !versionId || !graph.objects.length" @click="openEffectReferences">
            最终效果参考<template v-if="effectReferences.length">（{{ effectReferences.length }}）</template>
          </el-button>
          <el-button size="small" type="primary" :loading="saving" :disabled="locked || !dirty" @click="save">保存版本</el-button>
        </div>
      </header>

      <div class="scene-stage" v-loading="loading">
        <SceneViewport ref="viewport" :graph="graph" :selected-id="selectedId" mode="translate" :locked="locked"
          @select="selectedId = $event" @transform="transformObject" />
        <div v-if="loadError" class="stage-message" role="alert">
          <span>{{ loadError }}</span><el-button size="small" @click="loadScene">重试</el-button>
        </div>
        <div v-else-if="!loading && !graph.objects.length" class="stage-message blank" aria-hidden="true">在下方描述场景以开始生成</div>
        <div class="view-tools">
          <el-button size="small" :icon="Aim" title="适应场景" aria-label="适应场景" @click="frameScene" />
          <el-button size="small" :icon="Document" title="查看当前 Three.js 代码" aria-label="查看当前 Three.js 代码"
            :disabled="loading || !!loadError" @click="showCode(sceneSource(graph))" />
        </div>
        <div class="stage-overlay">
          <SceneGenerationChat ref="chat" v-model:model-id="modelId" class="stage-chat" :models="models" :messages="messages"
            :loading-models="loadingModels" :model-load-error="modelLoadError" :disabled="loading || saving || !!loadError"
            :busy="generating" :status="generationStatus" :error="generationError"
            @submit="generate" @code="showCode" @reload-models="loadModels" />
          <div class="stage-status"><span>{{ selected ? `已选中 ${selected.name}` : '拖动旋转 · 滚轮缩放 · 点击选中' }}</span></div>
        </div>
      </div>
    </section>

    <el-dialog v-model="codeOpen" title="Three.js 场景代码" width="min(720px, 94vw)" destroy-on-close>
      <pre class="scene-code"><code>{{ code }}</code></pre>
      <template #footer>
        <el-button @click="downloadCode">下载代码</el-button>
        <el-button type="primary" @click="copyCode">复制代码</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="effectReferenceOpen" title="最终效果参考图" width="min(780px, 94vw)"
      :close-on-click-modal="!generatingEffectReference" :show-close="!generatingEffectReference">
      <div class="effect-reference-form">
        <div v-if="capturedView" class="effect-reference-source">
          <img :src="capturedView.imageDataUrl" alt="当前 3D 视口截图" />
          <div><strong>当前视角</strong><span>{{ capturedView.width }} × {{ capturedView.height }}</span></div>
        </div>
        <el-form-item label="生成提示词">
          <el-input v-model="effectReferencePrompt" type="textarea" :rows="3" maxlength="1000" show-word-limit
            placeholder="可选。描述希望呈现的材质、色彩或风格，生成时会参考当前视口截图。" />
        </el-form-item>
        <div class="effect-reference-submit">
          <span v-if="effectReferenceStatus" role="status">{{ effectReferenceStatus }}</span>
          <el-button type="primary" :loading="generatingEffectReference" :disabled="!capturedView || dirty"
            @click="generateEffectReference">生成效果参考图</el-button>
        </div>
      </div>

      <el-divider content-position="left">当前版本的效果参考图</el-divider>
      <div v-if="effectReferences.length" class="effect-reference-grid">
        <article v-for="image in effectReferences" :key="image.id" class="effect-reference-card">
          <button type="button" class="effect-reference-preview" :aria-label="`预览${image.cameraName}效果参考图`"
            @click="zoomImage = image.url">
            <img :src="image.url" :alt="`${image.cameraName}最终效果参考图`" />
          </button>
          <div class="effect-reference-details">
            <span>{{ image.cameraName }}</span>
            <el-button size="small" type="danger" text :icon="Delete" :disabled="generatingEffectReference"
              @click="removeEffectReference(image)">删除</el-button>
          </div>
          <p v-if="image.prompt" class="effect-reference-prompt" :title="image.prompt">{{ image.prompt }}</p>
        </article>
      </div>
      <el-empty v-else :image-size="60" description="还没有效果参考图。生成后会自动用于后续镜头画面生成。" />
    </el-dialog>
    <MediaLightbox :visible="!!zoomImage" :src="zoomImage" media-type="image" title="场景视图" @close="zoomImage = ''" />
  </div>
</template>

<style scoped>
.scene-editor { min-width: 0; }
.scene-panel { min-width: 0; overflow: hidden; border: 1px solid var(--wb-border); border-radius: 12px; background: var(--wb-panel); }
.scene-header { min-height: 53px; display: flex; align-items: center; justify-content: space-between; gap: 8px 14px; flex-wrap: wrap; padding: 8px 13px; }
.scene-title, .scene-actions { display: flex; align-items: center; gap: 8px; }
.scene-title { min-width: 0; }
.scene-title .el-button { padding: 0 6px; }
.scene-title h1 { color: var(--wb-text-strong); font-size: 16px; font-weight: 650; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scene-actions :deep(.el-button + .el-button) { margin-left: 0; }
.draft-state { color: var(--el-color-warning); font-size: 11px; white-space: nowrap; }
.scene-stage { position: relative; height: clamp(360px, calc(100dvh - 156px), 780px); background: #161b24; }
.view-tools { position: absolute; top: 12px; z-index: 1; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 5px; border: 1px solid #879ab144; border-radius: 9px; background: #111722bc; }
.view-tools { right: 12px; }
.view-tools .el-button + .el-button { margin-left: 0; }
.stage-overlay {
  position: absolute;
  z-index: 1;
  inset: auto 12px 10px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-height: calc(100% - 112px);
  pointer-events: none;
}
.stage-chat { width: min(100%, 430px); min-height: 0; pointer-events: auto; }
.stage-status { align-self: flex-start; flex: none; max-width: 100%; }
.stage-status span { display: block; padding: 5px 8px; border-radius: 6px; background: #101620bb; color: #d4deed; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stage-message { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); max-width: 80%; display: flex; align-items: center; gap: 10px; color: #e3eaf5; background: #111722bf; border-radius: 8px; padding: 7px 10px; font-size: 13px; }
.stage-message.blank { pointer-events: none; text-align: center; }
.scene-code { max-height: 60vh; margin: 0; padding: 14px 16px; overflow: auto; border: 1px solid var(--wb-border); border-radius: 8px; background: var(--wb-panel-2); color: var(--wb-text); white-space: pre; font-size: 12px; line-height: 1.6; tab-size: 2; }
.effect-reference-form :deep(.el-form-item) { margin-bottom: 14px; }
.effect-reference-source { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.effect-reference-source img { display: block; max-width: min(240px, 48%); max-height: 150px; border-radius: 8px; object-fit: contain; background: var(--wb-panel-2); }
.effect-reference-source div { display: grid; gap: 4px; color: var(--wb-text-strong); font-size: 13px; }
.effect-reference-source span { color: var(--wb-text-dim); font-size: 12px; }
.effect-reference-submit { display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: 10px; }
.effect-reference-submit > span { margin-right: auto; color: var(--wb-text-dim); font-size: 12px; }
.effect-reference-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 12px; }
.effect-reference-card { min-width: 0; padding: 7px; border: 1px solid var(--wb-border); border-radius: 9px; background: var(--wb-panel-2); }
.effect-reference-preview { display: block; width: 100%; padding: 0; overflow: hidden; border: 0; border-radius: 6px; background: #111722; cursor: zoom-in; }
.effect-reference-preview img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; }
.effect-reference-details { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 5px; color: var(--wb-text-strong); font-size: 12px; }
.effect-reference-details span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.effect-reference-details .el-button { margin-left: 0; }
.effect-reference-prompt { display: -webkit-box; max-height: 3.6em; margin: 3px 0 0; overflow: hidden; color: var(--wb-text-dim); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
@media (max-width: 620px) {
  .scene-header { padding-inline: 8px; }
  .view-tools { right: 8px; }
  .stage-overlay { inset-inline: 8px; }
}
</style>
