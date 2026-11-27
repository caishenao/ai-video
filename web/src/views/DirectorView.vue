<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type {
  Asset, Character, DirectorPipeline, GenerationTask, MediaAsset, ModelConfig,
  ProfileResolution, ProductionProfile, Scene, Script, Shot, StoryboardTake, StoryScene,
} from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

// ---------- 基础数据 ----------
// 当前项目来自全局项目 store（顶栏切换器），角色/场景/资产等元素库按项目过滤
const projectStore = useProjectStore();
const projects = computed(() => projectStore.projects);
const projectId = computed(() => projectStore.currentId);
const scripts = ref<Script[]>([]);
const scriptId = ref('');
const storyScenes = ref<StoryScene[]>([]);
const scenesLib = ref<Scene[]>([]);
const characters = ref<Character[]>([]);
const assets = ref<Asset[]>([]);
const mediaMap = ref<Record<string, MediaAsset>>({});
const activeSceneId = ref('');
const shots = ref<Shot[]>([]);
const shotDetail = ref<{ shot: Shot; takes: StoryboardTake[] } | null>(null);
const loading = ref(false);

// 剧本生成
const scriptDialog = ref(false);
const scriptForm = reactive({ title: '', source_brief: '' });
const generating = ref(false);

// 元素抽取
const extractDialog = ref(false);
const extractCandidates = ref<{ characters: Array<{ name: string; create: boolean }>; environments: Array<{ name: string; create: boolean; template: string }>; props: Array<{ name: string; create: boolean }> } | null>(null);

// 镜头生成
const genShotsDialog = ref(false);
const genShotsCount = ref(4);
const genShotsLoading = ref(false);

// 镜头表单
const shotDialog = ref(false);
const shotForm = reactive({
  title: '', duration: 3, shot_size: '', camera_angle: '', camera_move: '', composition: '',
  subject_action: '', dialogue: '', environment: '', lighting: '',
  first_frame_prompt: '', last_frame_prompt: '', motion_prompt: '', negative_prompt: '',
});
const shotRefs = reactive<{
  characters: Array<{
    character_id: string; look_id?: string;
    state_emotion?: string; state_action?: string;
    expression_id?: string; action_id?: string;
  }>;
  assets: Array<{ asset_id: string; role_in_shot?: string }>;
}>({ characters: [], assets: [] });
const frameType = ref<'first' | 'last' | 'key'>('first');
const takeCount = ref(2);
const genVideoLoading = ref(false);
const shotGenerations = ref<GenerationTask[]>([]);

const looksMap = ref<Record<string, Array<{ id: string; name: string }>>>({});
/** 角色的表情库 / 动作库（镜头里可选用作表情参考与动作参考） */
const exprMap = ref<Record<string, Array<{ id: string; label: string }>>>({});
const actMap = ref<Record<string, Array<{ id: string; label: string }>>>({});
const router = useRouter();

// ---------- 生产配置（时长驱动） ----------
const profile = ref<ProductionProfile | null>(null);
const resolution = ref<ProfileResolution | null>(null);
const videoModels = ref<ModelConfig[]>([]);
const textModels = ref<ModelConfig[]>([]);
const profileSaving = ref(false);
const budgetWarnings = ref<string[]>([]);
const pipeline = ref<DirectorPipeline | null>(null);
const pipelineLoading = ref(false);
const batchLoading = ref(false);
const importing = ref(false);
const importForm = reactive({ title: '', content: '', format: 'plain' as 'plain' | 'markdown' | 'fountain' });
const importDialog = ref(false);
const graphDialog = ref(false);
const graphName = ref('');

async function loadModels() {
  const res = await api.get<ListResult<ModelConfig>>('/models?page_size=200');
  videoModels.value = res.items.filter((m) => m.capability === 'video_gen' && m.enabled);
  textModels.value = res.items.filter((m) => m.capability === 'text' && m.enabled);
}

async function loadProfile() {
  if (!projectId.value) return;
  await loadModels();
  const res = await api.get<ProfileResolution>(
    `/production-profiles/resolve?project_id=${projectId.value}${scriptId.value ? `&script_id=${scriptId.value}` : ''}`,
  );
  profile.value = res.profile;
  resolution.value = res;
  budgetWarnings.value = res.warnings ?? [];
}

async function saveProfile(patch: Partial<ProductionProfile>) {
  if (!profile.value) return;
  profileSaving.value = true;
  try {
    await api.patch(`/production-profiles/${profile.value.id}`, patch);
    await loadProfile();
    ElMessage.success('生产配置已保存（预算已重算）');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    profileSaving.value = false;
  }
}

/** 按预算生成全片分镜（异步任务） */
async function generateShotsByBudget() {
  if (!scriptId.value) return;
  batchLoading.value = true;
  try {
    const r = await api.post<{ task_id: string }>(`/scripts/${scriptId.value}/generate_shots`, {
      mode: 'replace',
      profile_id: profile.value?.id,
    });
    ElMessage.info('分镜生成任务已启动（按生产配置预算）');
    await watchTask(r.task_id, async () => {
      await loadShots();
      await loadProfile();
    });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    batchLoading.value = false;
  }
}

/** 批量生成首尾帧 */
async function batchStoryboards() {
  if (!shots.value.length) return;
  batchLoading.value = true;
  try {
    const r = await api.post<{ task_id: string; shot_count: number }>('/shots/batch-storyboards', {
      shot_ids: shots.value.map((s) => s.id),
      frame_mode: profile.value?.frame_mode ?? 'first_last',
      first_count: 2,
      last_count: 1,
    });
    ElMessage.info(`已提交 ${r.shot_count} 个镜头的首尾帧批量生成任务`);
    await watchTask(r.task_id, () => { void openShotIfAny(); });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    batchLoading.value = false;
  }
}

/** 批量生成镜头视频 */
async function batchVideos() {
  if (!shots.value.length) return;
  batchLoading.value = true;
  try {
    const r = await api.post<{ task_id: string; shot_count: number; model: string }>('/shots/batch-video', {
      shot_ids: shots.value.map((s) => s.id),
      mode: profile.value?.video_mode ?? 'first_last',
      model_id: profile.value?.video_model_id ?? undefined,
    });
    ElMessage.info(`已提交 ${r.shot_count} 个镜头的视频批量生成任务（模型 ${r.model}）`);
    await watchTask(r.task_id, async () => {
      await loadMediaMap();
      if (shotDetail.value) await openShot(shotDetail.value.shot);
    });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    batchLoading.value = false;
  }
}

/** 启动一键流水线 */
async function runPipeline(stage: 'shots' | 'storyboard' | 'video' | 'assemble') {
  if (!scriptId.value) return;
  pipelineLoading.value = true;
  try {
    const r = await api.post<{ pipeline_id: string; task_id: string }>(`/scripts/${scriptId.value}/pipeline`, {
      stage,
      profile_id: profile.value?.id,
    });
    ElMessage.info('流水线已启动');
    await watchTask(r.task_id, async () => {
      const p = await api.get<DirectorPipeline>(`/director-pipelines/${r.pipeline_id}`);
      pipeline.value = p;
      await loadShots();
      await loadMediaMap();
    });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    pipelineLoading.value = false;
  }
}

/** 流水线：暂停 / 恢复 / 重跑 / 取消（PRD FR-J3） */
async function pausePipeline() {
  if (!pipeline.value) return;
  try {
    pipeline.value = await api.post<DirectorPipeline>(`/director-pipelines/${pipeline.value.id}/pause`, {});
    ElMessage.info('流水线已暂停（处理器将在当前镜头边界挂起）');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function resumePipeline() {
  if (!pipeline.value) return;
  try {
    const r = await api.post<DirectorPipeline & { resumed_in_place?: boolean; task_id?: string }>(
      `/director-pipelines/${pipeline.value.id}/resume`, {},
    );
    pipeline.value = r;
    ElMessage.success(r.resumed_in_place ? '已原地恢复，继续执行剩余镜头' : '已重新提交任务继续执行');
    if (r.task_id) {
      void watchTask(r.task_id, async () => {
        pipeline.value = await api.get<DirectorPipeline>(`/director-pipelines/${pipeline.value!.id}`);
        await loadShots();
      });
    }
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function retryPipeline() {
  if (!pipeline.value) return;
  try {
    const r = await api.post<DirectorPipeline & { task_id: string }>(
      `/director-pipelines/${pipeline.value.id}/retry`, { stage: pipeline.value.stage },
    );
    pipeline.value = r;
    ElMessage.info('已重跑当前阶段（已有产物会幂等跳过）');
    void watchTask(r.task_id, async () => {
      pipeline.value = await api.get<DirectorPipeline>(`/director-pipelines/${pipeline.value!.id}`);
      await loadShots();
      await loadMediaMap();
    });
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function cancelPipeline() {
  if (!pipeline.value) return;
  try {
    pipeline.value = await api.post<DirectorPipeline>(`/director-pipelines/${pipeline.value.id}/cancel`, {});
    ElMessage.info('流水线已取消');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}
/** 轮询任务直到结束 */
async function watchTask(taskId: string, onDone?: () => void | Promise<void>) {  for (let i = 0; i < 240; i++) {
    await new Promise((s) => setTimeout(s, 1500));
    const t = await api.get<GenerationTask>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed', 'Cancelled', 'PartialSucceeded'].includes(t.status)) {
      if (t.status === 'Failed') ElMessage.error(t.error?.message ?? '任务失败');
      else if (t.status === 'Succeeded') ElMessage.success('任务完成');
      await onDone?.();
      return;
    }
  }
}

/** 导入小说/剧本 */
async function doImport() {
  if (!importForm.content.trim()) return;
  importing.value = true;
  try {
    const r = await api.post<{ script_id: string; title: string; warnings: string[] }>('/scripts/import', {
      project_id: projectId.value,
      title: importForm.title,
      content: importForm.content,
      format: importForm.format,
      text_model_id: profile.value?.text_model_id ?? undefined,
    });
    ElMessage.success(`已导入「${r.title}」，请确认场次后再生成分镜`);
    if (r.warnings?.length) budgetWarnings.value = r.warnings;
    importDialog.value = false;
    Object.assign(importForm, { title: '', content: '', format: 'plain' });
    await loadScripts();
    scriptId.value = r.script_id;
    await loadStoryScenes();
    await loadProfile();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    importing.value = false;
  }
}

/** 发送到无限画布 */
async function sendToCanvas() {
  if (!scriptId.value) return;
  graphDialog.value = true;
  graphName.value = '';
}

async function doSendToCanvas() {
  if (!scriptId.value) return;
  try {
    const r = await api.post<{ graph_id: string; shot_count: number; node_count: number; warnings: string[] }>(
      '/workflow-graphs/from-script',
      { script_id: scriptId.value, project_id: projectId.value, profile_id: profile.value?.id, layout: 'column', with_review: true, name: graphName.value || undefined },
    );
    ElMessage.success(`已生成画布：${r.shot_count} 个镜头 / ${r.node_count} 个节点`);
    graphDialog.value = false;
    router.push({ path: '/canvas', query: { graph_id: r.graph_id } });
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function openShotIfAny() {
  if (shotDetail.value) await openShot(shotDetail.value.shot);
}

const filteredScenes = computed(() => storyScenes.value.filter((s) => s.script_id === scriptId.value));

async function loadMediaMap() {
  const res = await api.get<ListResult<MediaAsset>>('/media?page_size=500');
  const map: Record<string, MediaAsset> = {};
  for (const m of res.items) map[m.id] = m;
  mediaMap.value = map;
}

async function loadAll() {
  loading.value = true;
  try {
    const [chars, assetRes, sceneLib] = await Promise.all([
      api.get<ListResult<Character>>(`/characters?project_id=${projectId.value}`),
      api.get<ListResult<Asset>>(`/assets?project_id=${projectId.value}`),
      api.get<ListResult<Scene>>(`/scenes?project_id=${projectId.value}`),
    ]);
    characters.value = chars.items;
    assets.value = assetRes.items;
    scenesLib.value = sceneLib.items;
    await loadMediaMap();
    await loadScripts();
    for (const c of characters.value) {
      const detail = await api.get<{
        looks: Array<{ id: string; name: string }>;
        expressions: Array<{ id: string; label: string }>;
        actions: Array<{ id: string; label: string }>;
      }>(`/characters/${c.id}`);
      looksMap.value[c.id] = detail.looks;
      exprMap.value[c.id] = detail.expressions;
      actMap.value[c.id] = detail.actions;
    }
  } finally {
    loading.value = false;
  }
}

async function loadScripts() {
  const res = await api.get<ListResult<Script>>(`/scripts?project_id=${projectId.value}`);
  scripts.value = res.items;
  // 当前选中剧本不属于该项目（切换项目/新建后）时自动回退到第一个
  if (!scripts.value.some((s) => s.id === scriptId.value)) {
    scriptId.value = scripts.value[0]?.id ?? '';
  }
  await loadStoryScenes();
  try { await loadProfile(); } catch { /* 生产配置缺失时忽略 */ }
}

async function loadStoryScenes() {
  if (!scriptId.value) {
    storyScenes.value = [];
    activeSceneId.value = '';
    shots.value = [];
    return;
  }
  const res = await api.get<ListResult<StoryScene>>(`/story-scenes?script_id=${scriptId.value}`);
  storyScenes.value = res.items.sort((a, b) => a.order_no - b.order_no);
  // 当前选中场次不属于该剧本（切换剧本/新建后）时自动回退，避免把镜头加错场次
  if (!storyScenes.value.some((s) => s.id === activeSceneId.value)) {
    activeSceneId.value = storyScenes.value[0]?.id ?? '';
  }
  await loadShots();
}

async function loadShots() {
  if (!activeSceneId.value) {
    shots.value = [];
    return;
  }
  const res = await api.get<ListResult<Shot>>(`/shots?story_scene_id=${activeSceneId.value}`);
  shots.value = res.items.sort((a, b) => a.order_no - b.order_no);
}

onMounted(async () => {
  if (!projectStore.loaded) await projectStore.load();
  await loadAll();
});
// 跟随全局当前项目：切换项目后重载剧本与元素库
watch(projectId, () => {
  scriptId.value = '';
  void loadAll();
});

// ---------- 剧本 ----------
async function createScript() {
  if (!scriptForm.title.trim()) return;
  const created = await api.post<Script>('/scripts', { project_id: projectId.value, title: scriptForm.title, source_brief: scriptForm.source_brief });
  scriptDialog.value = false;
  Object.assign(scriptForm, { title: '', source_brief: '' });
  scriptId.value = created.id; // 直接选中新剧本
  await loadScripts();
}

async function generateScript() {
  if (!scriptId.value) return;
  generating.value = true;
  try {
    const r = await api.post<{ task_id: string }>(`/scripts/${scriptId.value}/generate`);
    ElMessage.info('剧本生成任务已启动（LLM 结构化输出）');
    for (let i = 0; i < 120; i++) {
      await new Promise((s) => setTimeout(s, 1500));
      const t = await api.get<GenerationTask>(`/tasks/${r.task_id}`);
      if (['Succeeded', 'Failed'].includes(t.status)) {
        if (t.status === 'Failed') ElMessage.error(t.error?.message ?? '生成失败');
        else ElMessage.success('剧本生成完成');
        break;
      }
    }
    await loadScripts();
  } finally {
    generating.value = false;
  }
}

async function extractElements() {
  if (!scriptId.value) return;
  const r = await api.post<{ task_id: string }>(`/scripts/${scriptId.value}/extract`);
  extractDialog.value = true;
  extractCandidates.value = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((s) => setTimeout(s, 1500));
    const t = await api.get<GenerationTask>(`/tasks/${r.task_id}`);
    if (['Succeeded', 'Failed'].includes(t.status)) {
      if (t.status === 'Succeeded' && t.result?.candidates) {
        const c = t.result.candidates as { characters: string[]; environments: string[]; props: string[] };
        extractCandidates.value = {
          characters: c.characters.map((n) => ({ name: n, create: true })),
          environments: c.environments.map((n) => ({ name: n, create: true, template: 'office' })),
          props: c.props.map((n) => ({ name: n, create: true })),
        };
      } else if (t.status === 'Failed') {
        ElMessage.error(t.error?.message ?? '提取失败');
        extractDialog.value = false;
      }
      break;
    }
  }
}

async function confirmElements() {
  if (!extractCandidates.value || !scriptId.value) return;
  const r = await api.post<{ created: { characters: string[]; scenes: string[]; assets: string[] } }>(`/scripts/${scriptId.value}/confirm_elements`, extractCandidates.value);
  ElMessage.success(`已写入：角色 ${r.created.characters.length}、场景 ${r.created.scenes.length}、资产 ${r.created.assets.length}`);
  extractDialog.value = false;
  await loadAll();
}

// ---------- 场次 ----------
async function addStoryScene() {
  if (!scriptId.value) return;
  await api.post('/story-scenes', { project_id: projectId.value, script_id: scriptId.value, title: `第${storyScenes.value.length + 1}场`, order_no: storyScenes.value.length + 1 });
  await loadStoryScenes();
}

async function bindScene(ss: StoryScene) {
  const { value } = await ElMessageBox.prompt(
    `<div>绑定场景库场景 ID（当前：${ss.scene_id ?? '未绑定'}）</div>`,
    '绑定场景',
    { inputValue: ss.scene_id ?? '', confirmButtonText: '绑定', cancelButtonText: '取消' },
  ).catch(() => ({ value: null }) as { value: null });
  if (value === null) return;
  await api.patch(`/story-scenes/${ss.id}`, { scene_id: value || null });
  await loadStoryScenes();
}

async function generateShots() {
  if (!activeSceneId.value) return;
  genShotsLoading.value = true;
  try {
    const r = await api.post<{ task_id: string }>(`/story-scenes/${activeSceneId.value}/generate_shots`, {
      count: genShotsCount.value > 0 ? genShotsCount.value : undefined,
      profile_id: profile.value?.id,
    });
    ElMessage.info('镜头生成任务已启动（按生产配置预算）');
    genShotsDialog.value = false;
    await watchTask(r.task_id, async () => {
      await loadShots();
      await loadProfile();
    });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    genShotsLoading.value = false;
  }
}

// ---------- 镜头 ----------
async function openShot(s: Shot) {
  const detail = await api.get<{ shot: Shot; takes: StoryboardTake[] }>(`/shots/${s.id}`);
  shotDetail.value = detail;
  Object.assign(shotForm, {
    title: detail.shot.title ?? '', duration: detail.shot.duration,
    shot_size: detail.shot.shot_language_json.shot_size ?? '', camera_angle: detail.shot.shot_language_json.camera_angle ?? '',
    camera_move: detail.shot.shot_language_json.camera_move ?? '', composition: detail.shot.shot_language_json.composition ?? '',
    subject_action: detail.shot.shot_language_json.subject_action ?? '', dialogue: detail.shot.shot_language_json.dialogue ?? '',
    environment: detail.shot.shot_language_json.environment ?? '', lighting: detail.shot.shot_language_json.lighting ?? '',
    first_frame_prompt: detail.shot.first_frame_prompt ?? '', last_frame_prompt: detail.shot.last_frame_prompt ?? '',
    motion_prompt: detail.shot.motion_prompt ?? '', negative_prompt: detail.shot.negative_prompt ?? '',
  });
  shotRefs.characters = detail.shot.character_refs.map((r) => ({
    character_id: r.character_id,
    look_id: r.look_id,
    state_emotion: r.state_json?.emotion,
    state_action: r.state_json?.action,
    expression_id: r.state_json?.expression_id,
    action_id: r.state_json?.action_id,
  }));
  shotRefs.assets = detail.shot.asset_refs.map((r) => ({ asset_id: r.asset_id, role_in_shot: r.role_in_shot }));
  await refreshGenerations(detail.shot.id);
}

async function refreshGenerations(shotId: string) {
  const res = await api.get<GenerationTask[]>(`/shots/${shotId}/generations`);
  shotGenerations.value = res.filter((t) => t.task_type === 'video.generate');
}

async function saveShot() {
  if (!shotDetail.value) return;
  const s = shotDetail.value.shot;
  await api.patch(`/shots/${s.id}`, {
    title: shotForm.title,
    duration: shotForm.duration,
    shot_language_json: {
      shot_size: shotForm.shot_size, camera_angle: shotForm.camera_angle, camera_move: shotForm.camera_move,
      composition: shotForm.composition, subject_action: shotForm.subject_action, dialogue: shotForm.dialogue,
      environment: shotForm.environment, lighting: shotForm.lighting,
    },
    first_frame_prompt: shotForm.first_frame_prompt,
    last_frame_prompt: shotForm.last_frame_prompt,
    motion_prompt: shotForm.motion_prompt,
    negative_prompt: shotForm.negative_prompt,
    character_refs: shotRefs.characters.map((r) => ({
      character_id: r.character_id,
      look_id: r.look_id || undefined,
      state_json: {
        // 选中了表情/动作素材时，用素材标签补全自由文本状态
        emotion: r.state_emotion || exprMap.value[r.character_id]?.find((e) => e.id === r.expression_id)?.label,
        action: r.state_action || actMap.value[r.character_id]?.find((a) => a.id === r.action_id)?.label,
        expression_id: r.expression_id || undefined,
        action_id: r.action_id || undefined,
      },
    })),
    asset_refs: shotRefs.assets.map((r) => ({ asset_id: r.asset_id, role_in_shot: r.role_in_shot })),
  });
  ElMessage.success('镜头已保存（资产版本随引用固定）');
  shotDialog.value = false;
  await loadShots();
}

async function addShot() {
  if (!activeSceneId.value) return;
  await api.post('/shots', {
    project_id: projectId.value,
    story_scene_id: activeSceneId.value,
    title: `镜头 ${shots.value.length + 1}`,
    order_no: shots.value.length + 1,
  });
  await loadShots();
}

async function genStoryboards() {
  if (!shotDetail.value) return;
  const r = await api.post<{ task_ids: string[] }>(`/shots/${shotDetail.value.shot.id}/storyboards/generate`, { count: takeCount.value, frame_type: frameType.value });
  ElMessage.info(`已创建 ${r.task_ids.length} 个分镜图候选任务（Seed 各不相同）`);
  await openShot(shotDetail.value.shot);
  // 轮询刷新
  const timer = setInterval(async () => {
    if (!shotDetail.value) {
      clearInterval(timer);
      return;
    }
    await openShot(shotDetail.value.shot);
    const fresh = await api.get<{ takes: StoryboardTake[] }>(`/shots/${shotDetail.value.shot.id}`);
    const pending = fresh.takes.filter((t) => !t.image_media_id);
    if (pending.length === 0) {
      clearInterval(timer);
      await loadMediaMap(); // 新产物媒体需要刷新映射才能显示缩略图
      await openShot(shotDetail.value!.shot);
    }
  }, 2500);
}

async function selectTake(take: StoryboardTake, status: string) {
  try {
    await api.post(`/takes/${take.id}/select`, { status });
    if (status === 'locked') ElMessage.success('已锁定（首尾帧固定，可用于图生视频）');
    if (shotDetail.value) await openShot(shotDetail.value.shot);
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function generateVideo() {
  if (!shotDetail.value) return;
  genVideoLoading.value = true;
  try {
    const mode = profile.value?.video_mode ?? 'i2v';
    const r = await api.post<{ task_id: string; duration?: number; duration_aligned?: boolean; align_reason?: string }>(
      `/shots/${shotDetail.value.shot.id}/generate_video`,
      { mode },
    );
    ElMessage.success(
      `图生视频任务已提交（${mode === 'first_last' ? '首尾帧' : mode === 'i2v' ? '首帧' : '文生视频'}，${r.duration ?? '?'}s）`
      + (r.duration_aligned ? `｜${r.align_reason ?? ''}` : ''),
    );
    await refreshGenerations(shotDetail.value.shot.id);
    const timer = setInterval(async () => {
      if (!shotDetail.value) {
        clearInterval(timer);
        return;
      }
      await refreshGenerations(shotDetail.value.shot.id);
      const running = shotGenerations.value.some((t) => ['Queued', 'Running'].includes(t.status));
      if (!running) {
        clearInterval(timer);
        await loadMediaMap(); // 视频产物回显前刷新映射
        await openShot(shotDetail.value!.shot);
      }
    }, 2500);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    genVideoLoading.value = false;
  }
}

function sceneName(id?: string | null): string {
  return scenesLib.value.find((s) => s.id === id)?.name ?? '未绑定';
}

/** 按帧类型取候选（首帧 / 尾帧） */
function takesOf(frameType: 'first' | 'last'): StoryboardTake[] {
  return (shotDetail.value?.takes ?? []).filter((t) => t.frame_type === frameType);
}

/** 最近一次视频产物的实际时长 */
function lastVideoDuration(): string {
  const done = shotGenerations.value.filter((g) => g.result?.duration != null);
  const last = done[done.length - 1];
  return last ? String(last.result?.duration) : '—';
}

function statusTag(s: string): string {
  return { approved: 'success', storyboard: 'primary', draft: 'info', in_timeline: 'success', locked: 'success', selected: 'primary', candidate: 'info', review: 'warning', generating: 'warning', generating_shots: 'warning' }[s] ?? 'info';
}

function takeTag(s: string): string {
  return { locked: 'success', selected: 'primary', candidate: 'info', rejected: 'danger' }[s] ?? 'info';
}
</script>

<template>
  <div v-loading="loading">
    <div class="page-title">
      <h2>导演台</h2>
      <div style="display: flex; gap: 10px; align-items: center">
        <span style="font-size: 12px; color: var(--wb-text-dim)">项目</span>
        <el-select :model-value="projectId" style="width: 220px" filterable @update:model-value="projectStore.switchTo(String($event))">
          <el-option v-for="p in projects" :key="p.id" :label="p.name" :value="p.id" :disabled="p.status !== 'active'" />
        </el-select>
      </div>
    </div>

    <!-- 生产配置（时长驱动） -->
    <div v-if="profile" class="wb-card" style="margin-bottom: 14px">
      <h3 style="display: flex; justify-content: space-between; align-items: center">
        <span>生产配置（时长预算）</span>
        <span style="display: flex; gap: 8px; align-items: center">
          <el-tag size="small" type="success" effect="plain">
            目标 {{ profile.target_duration_sec }}s ÷ 平均 {{ profile.avg_shot_duration_sec }}s
            → 预计 {{ resolution?.total_shot_count ?? 0 }} 个镜头
          </el-tag>
          <el-tag v-if="resolution" size="small" effect="plain">
            单镜头 ≤ {{ resolution.effective_max_shot_duration_sec }}s（模型上限 {{ resolution.model?.limits?.max_duration ?? '—' }}s）
          </el-tag>
          <el-tag v-if="resolution?.gap_ratio !== undefined && resolution.gap_ratio > 0.05" size="small" type="warning">
            时长偏差 {{ (resolution.gap_ratio * 100).toFixed(1) }}%
          </el-tag>
          <el-tooltip v-if="resolution?.cost_estimate" placement="bottom">
            <template #content>
              <div v-for="b in resolution.cost_estimate.breakdown" :key="b.item">
                {{ b.item }}：{{ b.calls }} 次 × {{ b.unit_price }} = {{ b.subtotal }}
              </div>
            </template>
            <el-tag size="small" effect="plain" style="cursor: help">
              预估成本 {{ resolution.cost_estimate.total }} {{ resolution.cost_estimate.currency }}
            </el-tag>
          </el-tooltip>
        </span>
      </h3>

      <div style="display: flex; gap: 14px; flex-wrap: wrap; align-items: center">
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">视频模型</span>
          <el-select :model-value="profile.video_model_id ?? undefined" size="small" style="width: 180px"
            placeholder="自动路由" @change="(v: string) => saveProfile({ video_model_id: v })">
            <el-option label="自动路由（默认模型）" :value="''" />
            <el-option v-for="m in videoModels" :key="m.id" :label="`${m.display_name}（≤${m.limits?.max_duration ?? '?'}s）`" :value="m.id" />
          </el-select>
        </div>
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">目标时长</span>
          <el-input-number :model-value="profile.target_duration_sec" size="small" :min="1" :max="3600" :step="10"
            style="width: 110px" @change="(v: number) => saveProfile({ target_duration_sec: v })" />
          <span style="font-size: 12px; color: var(--wb-text-dim)">s</span>
        </div>
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">平均镜头</span>
          <el-input-number :model-value="profile.avg_shot_duration_sec" size="small" :min="0.5" :max="20" :step="0.5"
            style="width: 100px" @change="(v: number) => saveProfile({ avg_shot_duration_sec: v })" />
          <span style="font-size: 12px; color: var(--wb-text-dim)">s</span>
        </div>
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">单镜上限</span>
          <el-input-number :model-value="profile.max_shot_duration_sec" size="small"
            :min="resolution?.effective_min_shot_duration_sec ?? 1"
            :max="resolution?.model?.limits?.max_duration ?? 60" :step="0.5"
            style="width: 100px" @change="(v: number) => saveProfile({ max_shot_duration_sec: v })" />
          <span style="font-size: 12px; color: var(--wb-text-dim)">s（模型硬上限）</span>
        </div>
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">帧模式</span>
          <el-select :model-value="profile.frame_mode" size="small" style="width: 110px"
            @change="(v: 'first_last' | 'first_only' | 'key') => saveProfile({ frame_mode: v })">
            <el-option label="首帧+尾帧" value="first_last" />
            <el-option label="仅首帧" value="first_only" />
            <el-option label="关键帧" value="key" />
          </el-select>
        </div>
        <div style="display: flex; gap: 6px; align-items: center">
          <span style="font-size: 12px; color: var(--wb-text-dim)">视频模式</span>
          <el-select :model-value="profile.video_mode" size="small" style="width: 130px"
            @change="(v: 't2v' | 'i2v' | 'first_last') => saveProfile({ video_mode: v })">
            <el-option label="首尾帧图生" value="first_last" />
            <el-option label="首帧图生" value="i2v" />
            <el-option label="文生视频" value="t2v" />
          </el-select>
        </div>
        <div style="display: flex; gap: 8px; margin-left: auto">
          <el-button size="small" :loading="batchLoading" @click="generateShotsByBudget">按预算生成分镜</el-button>
          <el-button size="small" :loading="batchLoading" @click="batchStoryboards">批量首尾帧</el-button>
          <el-button size="small" :loading="batchLoading" @click="batchVideos">批量视频</el-button>
          <el-button size="small" :loading="pipelineLoading" @click="runPipeline('shots')">一键生成</el-button>
          <el-button size="small" @click="sendToCanvas">发送到画布</el-button>
        </div>
      </div>

      <div v-if="budgetWarnings.length" style="margin-top: 10px">
        <el-alert v-for="(w, i) in budgetWarnings" :key="i" type="warning" :closable="false" show-icon
          style="margin-bottom: 6px" :title="w" />
      </div>

      <div v-if="pipeline" style="margin-top: 10px; font-size: 12px; color: var(--wb-text-dim)">
        流水线 {{ pipeline.stage }} · 状态 <b>{{ pipeline.status }}</b> ·
        总数 {{ pipeline.progress_json.total }} · 成功 {{ pipeline.progress_json.succeeded }} ·
        失败 {{ pipeline.progress_json.failed }}
        <span v-for="(e, i) in pipeline.errors" :key="i" style="color: var(--el-color-warning)"> · {{ e.message }}</span>
        <span style="margin-left: 10px; display: inline-flex; gap: 6px">
          <el-button v-if="['RUNNING', 'QUEUED'].includes(pipeline.status)" size="small" text
            @click="pausePipeline">暂停</el-button>
          <el-button v-if="['PAUSED', 'FAILED', 'PARTIAL'].includes(pipeline.status)" size="small" text type="primary"
            @click="resumePipeline">恢复</el-button>
          <el-button v-if="!['RUNNING', 'QUEUED'].includes(pipeline.status)" size="small" text
            @click="retryPipeline">重跑本阶段</el-button>
          <el-button v-if="['RUNNING', 'QUEUED', 'PAUSED'].includes(pipeline.status)" size="small" text type="danger"
            @click="cancelPipeline">取消</el-button>
        </span>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 330px 1fr 380px; gap: 14px; align-items: start">
      <!-- 左：剧本 + 场次 -->
      <div>
        <div class="wb-card">
          <h3 style="display: flex; justify-content: space-between">
            剧本
            <el-button size="small" text @click="scriptDialog = true"><el-icon><Plus /></el-icon>新建</el-button>
          </h3>
          <el-select v-model="scriptId" style="width: 100%; margin-bottom: 10px" @change="loadStoryScenes">
            <el-option v-for="s in scripts" :key="s.id" :label="s.title" :value="s.id" />
          </el-select>
          <div v-if="scripts.find((s) => s.id === scriptId)" style="font-size: 12px; color: var(--wb-text-dim); margin-bottom: 8px">
            {{ scripts.find((s) => s.id === scriptId)?.logline || '暂无 logline' }}
            <el-tag size="small" style="margin-left: 6px" :type="statusTag(scripts.find((s) => s.id === scriptId)?.status ?? '')">
              {{ scripts.find((s) => s.id === scriptId)?.status }}
            </el-tag>
          </div>
          <div style="display: flex; gap: 8px; flex-wrap: wrap">
            <el-button size="small" type="primary" :loading="generating" @click="generateScript">LLM 生成/改写</el-button>
            <el-button size="small" @click="extractElements">提取角色/场景/道具</el-button>
            <el-button size="small" @click="importDialog = true">导入小说/剧本</el-button>
          </div>
          <div v-if="scripts.find((s) => s.id === scriptId)?.structured_content?.synopsis" style="margin-top: 10px; font-size: 12px; color: var(--wb-text-dim); line-height: 1.6">
            {{ scripts.find((s) => s.id === scriptId)?.structured_content?.synopsis }}
          </div>
        </div>

        <div class="wb-card">
          <h3 style="display: flex; justify-content: space-between">
            分集 / 场次
            <el-button size="small" text @click="addStoryScene"><el-icon><Plus /></el-icon>加场景</el-button>
          </h3>
          <div v-for="ss in filteredScenes" :key="ss.id"
            style="padding: 8px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 6px; border: 1px solid var(--wb-border)"
            :style="ss.id === activeSceneId ? 'background: rgba(91,140,255,.12)' : ''"
            @click="activeSceneId = ss.id; loadShots()">
            <div style="display: flex; justify-content: space-between">
              <b style="font-size: 13px">{{ ss.title }}</b>
              <el-tag size="small" effect="plain">{{ ss.time_of_day }}</el-tag>
            </div>
            <div style="font-size: 11px; color: var(--wb-text-dim); margin-top: 3px">
              场景：{{ sceneName(ss.scene_id) }}
              <el-button size="small" text type="primary" style="padding: 0; margin-left: 6px" @click.stop="bindScene(ss)">绑定</el-button>
            </div>
          </div>
        </div>
      </div>

      <!-- 中：镜头清单 -->
      <div class="wb-card">
        <h3 style="display: flex; justify-content: space-between">
          镜头清单（{{ shots.length }}）
          <span style="display: flex; gap: 8px">
            <el-button size="small" @click="genShotsDialog = true">LLM 生成镜头</el-button>
            <el-button size="small" type="primary" @click="addShot"><el-icon><Plus /></el-icon>加镜头</el-button>
          </span>
        </h3>
        <el-table :data="shots" size="small" empty-text="当前场次没有镜头">
          <el-table-column prop="order_no" label="#" width="46" />
          <el-table-column prop="title" label="镜头" min-width="130" show-overflow-tooltip />
          <el-table-column label="景别/机位" min-width="110">
            <template #default="{ row }">{{ row.shot_language_json?.shot_size || '—' }} / {{ row.shot_language_json?.camera_angle || '—' }}</template>
          </el-table-column>
          <el-table-column prop="duration" label="时长" width="60">
            <template #default="{ row }">{{ row.duration }}s</template>
          </el-table-column>
          <el-table-column label="帧/来源" width="110">
            <template #default="{ row }">
              <el-tag size="small" effect="plain">{{ row.duration_frames ?? '—' }}f</el-tag>
              <el-tag v-if="row.budget_source === 'split'" size="small" type="warning" effect="plain" style="margin-left: 4px">拆分</el-tag>
              <el-tag v-else-if="row.budget_source === 'manual'" size="small" type="info" effect="plain" style="margin-left: 4px">手工</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="连续性" width="90">
            <template #default="{ row }"><el-tag size="small" effect="plain">{{ row.continuity_type ?? '—' }}</el-tag></template>
          </el-table-column>
          <el-table-column label="状态" width="90">
            <template #default="{ row }"><el-tag size="small" :type="statusTag(row.status)">{{ row.status }}</el-tag></template>
          </el-table-column>
          <el-table-column label="操作" width="90" fixed="right">
            <template #default="{ row }">
              <el-button size="small" text type="primary" @click="openShot(row)">详情</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>

      <!-- 右：镜头详情 -->
      <div class="wb-card" v-if="shotDetail">
        <h3>{{ shotDetail.shot.title }}</h3>
        <el-button size="small" type="primary" style="width: 100%; margin-bottom: 10px" @click="shotDialog = true">编辑镜头数据 / 引用资产</el-button>
        <div style="font-size: 12px; line-height: 1.8; color: var(--wb-text-dim)">
          <div><b style="color: var(--wb-text)">景别</b>：{{ shotForm.shot_size || '—' }}｜<b style="color: var(--wb-text)">运动</b>：{{ shotForm.camera_move || '—' }}</div>
          <div><b style="color: var(--wb-text)">动作</b>：{{ shotForm.subject_action || '—' }}</div>
          <div><b style="color: var(--wb-text)">光照</b>：{{ shotForm.lighting || '—' }}</div>
          <div style="margin-top: 6px"><b style="color: var(--wb-text)">角色</b>：{{ shotRefs.characters.map((c) => characters.find((x) => x.id === c.character_id)?.name).filter(Boolean).join('、') || '无' }}</div>
          <div><b style="color: var(--wb-text)">资产</b>：{{ shotRefs.assets.map((a) => assets.find((x) => x.id === a.asset_id)?.name).filter(Boolean).join('、') || '无' }}</div>
        </div>

        <div style="border-top: 1px solid var(--wb-border); margin: 12px 0; padding-top: 10px">
          <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 8px">
            <b style="font-size: 13px">分镜图候选（首帧 / 尾帧）</b>
            <el-select v-model="frameType" size="small" style="width: 100px">
              <el-option label="首帧" value="first" />
              <el-option label="尾帧" value="last" />
              <el-option label="关键帧" value="key" />
            </el-select>
            <el-input-number v-model="takeCount" size="small" :min="1" :max="6" style="width: 90px" />
            <el-button size="small" type="primary" @click="genStoryboards">生成</el-button>
          </div>
          <div v-for="ft in (['first', 'last'] as const)" :key="ft" style="margin-bottom: 10px">
            <div style="font-size: 12px; color: var(--wb-text-dim); margin-bottom: 4px">
              {{ ft === 'first' ? '首帧（起始画面）' : '尾帧（结束画面）' }}
              <el-tag v-if="ft === 'last' && resolution && resolution.model && !(resolution.model.feature_flags as Record<string, boolean> | undefined)?.last_frame"
                size="small" type="warning" effect="plain" style="margin-left: 6px">连续性风险：中（模型未启用尾帧引导，尾帧独立生成）</el-tag>
            </div>
            <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px">
              <div v-for="t in takesOf(ft)" :key="t.id" style="border: 1px solid var(--wb-border); border-radius: 8px; overflow: hidden">
                <MediaPreview
                  :storage-uri="t.image_media_id ? mediaMap[t.image_media_id]?.storage_uri : null"
                  :media-type="'image'" height="70px" />
                <div style="padding: 4px 6px; display: flex; align-items: center; gap: 4px">
                  <el-tag size="small" :type="takeTag(t.approval_status)">{{ t.approval_status }}</el-tag>
                  <span style="font-size: 10px; color: var(--wb-text-dim)">{{ t.frame_type }}{{ t.seed != null ? ` #${t.seed}` : '' }}</span>
                </div>
                <div style="padding: 0 6px 6px; display: flex; gap: 4px">
                  <el-button size="small" text type="primary" style="padding: 0" @click="selectTake(t, 'selected')">选</el-button>
                  <el-button size="small" text type="success" style="padding: 0" :disabled="!t.image_media_id" @click="selectTake(t, 'locked')">锁</el-button>
                </div>
              </div>
              <div v-if="takesOf(ft).length === 0" style="grid-column: 1 / -1; font-size: 12px; color: var(--wb-text-dim); padding: 6px">
                暂无候选
              </div>
            </div>
          </div>
        </div>

        <div style="border-top: 1px solid var(--wb-border); margin: 12px 0; padding-top: 10px">
          <el-button size="small" type="warning" style="width: 100%" :loading="genVideoLoading" @click="generateVideo">
            图生视频（使用锁定首帧{{ profile?.video_mode === 'first_last' ? '与尾帧' : '' }}）
          </el-button>
          <div style="font-size: 11px; color: var(--wb-text-dim); margin-top: 4px">
            计划时长 {{ shotDetail.shot.duration }}s（{{ shotDetail.shot.duration_frames ?? '—' }} 帧）
            <span v-if="shotGenerations.length">｜实际 {{ lastVideoDuration() }}s</span>
          </div>
          <div v-for="g in shotGenerations" :key="g.id" style="margin-top: 8px; font-size: 12px">
            <div style="display: flex; justify-content: space-between; align-items: center">
              <span>{{ g.status }} · {{ g.progress }}%</span>
              <el-tag v-if="g.result?.media_id" size="small" type="success">完成</el-tag>
            </div>
            <el-progress :percentage="g.progress" :stroke-width="6" v-if="['Queued','Running'].includes(g.status)" />
            <MediaPreview
              v-if="g.result?.media_id"
              :storage-uri="mediaMap[String(g.result.media_id)]?.storage_uri"
              :media-type="'video'" height="150px" style="margin-top: 6px" />
          </div>
        </div>
      </div>
      <div class="wb-card" v-else>
        <h3>镜头详情</h3>
        <div style="color: var(--wb-text-dim); font-size: 12px">点击中间列表的「详情」查看/编辑镜头</div>
      </div>
    </div>

    <!-- 镜头编辑对话框 -->
    <el-dialog v-model="shotDialog" title="镜头数据编辑" width="720">
      <el-form label-width="90" size="small">
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0 16px">
          <el-form-item label="标题"><el-input v-model="shotForm.title" /></el-form-item>
          <el-form-item label="时长(秒)"><el-input-number v-model="shotForm.duration" :min="0.5" :max="30" style="width: 140px" /></el-form-item>
          <el-form-item label="景别"><el-input v-model="shotForm.shot_size" /></el-form-item>
          <el-form-item label="机位角度"><el-input v-model="shotForm.camera_angle" /></el-form-item>
          <el-form-item label="运动"><el-input v-model="shotForm.camera_move" /></el-form-item>
          <el-form-item label="构图"><el-input v-model="shotForm.composition" /></el-form-item>
          <el-form-item label="主体动作"><el-input v-model="shotForm.subject_action" /></el-form-item>
          <el-form-item label="光照"><el-input v-model="shotForm.lighting" /></el-form-item>
          <el-form-item label="环境"><el-input v-model="shotForm.environment" /></el-form-item>
          <el-form-item label="对白"><el-input v-model="shotForm.dialogue" /></el-form-item>
        </div>
        <el-form-item label="首帧提示词"><el-input v-model="shotForm.first_frame_prompt" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="尾帧提示词"><el-input v-model="shotForm.last_frame_prompt" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="运动提示词"><el-input v-model="shotForm.motion_prompt" /></el-form-item>
        <el-form-item label="负面提示词"><el-input v-model="shotForm.negative_prompt" /></el-form-item>

        <el-divider content-position="left">角色引用（Identity/Look/表情/动作/State）</el-divider>
        <div v-for="(c, i) in shotRefs.characters" :key="i" style="display: flex; gap: 8px; margin-bottom: 6px; flex-wrap: wrap">
          <el-select v-model="c.character_id" size="small" style="width: 150px" placeholder="角色">
            <el-option v-for="ch in characters" :key="ch.id" :label="ch.name" :value="ch.id" />
          </el-select>
          <el-select v-model="c.look_id" size="small" style="width: 140px" placeholder="造型 Look" clearable>
            <el-option v-for="l in looksMap[c.character_id] ?? []" :key="l.id" :label="l.name" :value="l.id" />
          </el-select>
          <el-select v-model="c.expression_id" size="small" style="width: 130px" placeholder="表情素材" clearable>
            <el-option v-for="e in exprMap[c.character_id] ?? []" :key="e.id" :label="e.label" :value="e.id" />
          </el-select>
          <el-select v-model="c.action_id" size="small" style="width: 130px" placeholder="动作素材" clearable>
            <el-option v-for="a in actMap[c.character_id] ?? []" :key="a.id" :label="a.label" :value="a.id" />
          </el-select>
          <el-input v-model="c.state_emotion" size="small" placeholder="情绪 State" style="width: 110px" />
          <el-input v-model="c.state_action" size="small" placeholder="动作 State" style="width: 110px" />
          <el-button size="small" text type="danger" @click="shotRefs.characters.splice(i, 1)">移除</el-button>
        </div>
        <el-button size="small" @click="shotRefs.characters.push({ character_id: '' })">+ 角色</el-button>
        <div style="font-size: 11px; color: var(--wb-text-faint); margin-top: 4px">
          选择表情/动作素材后，生成时会把角色多视角参考图与表情图作为身份参考注入，动作标签随提示词进入视频生成。
        </div>

        <el-divider content-position="left">资产引用（版本固定）</el-divider>
        <div v-for="(a, i) in shotRefs.assets" :key="i" style="display: flex; gap: 8px; margin-bottom: 6px">
          <el-select v-model="a.asset_id" size="small" style="width: 180px" placeholder="资产">
            <el-option v-for="as_ in assets" :key="as_.id" :label="`${as_.name}（${as_.asset_type}）`" :value="as_.id" />
          </el-select>
          <el-input v-model="a.role_in_shot" size="small" placeholder="在镜头中的作用" style="width: 200px" />
          <el-button size="small" text type="danger" @click="shotRefs.assets.splice(i, 1)">移除</el-button>
        </div>
        <el-button size="small" @click="shotRefs.assets.push({ asset_id: '' })">+ 资产</el-button>
      </el-form>
      <template #footer>
        <el-button @click="shotDialog = false">取消</el-button>
        <el-button type="primary" @click="saveShot">保存</el-button>
      </template>
    </el-dialog>

    <!-- 剧本创建 -->
    <el-dialog v-model="scriptDialog" title="新建剧本" width="560">
      <el-form label-width="90" size="small">
        <el-form-item label="标题"><el-input v-model="scriptForm.title" /></el-form-item>
        <el-form-item label="创作简报"><el-input v-model="scriptForm.source_brief" type="textarea" :rows="4" placeholder="创意/小说片段/人物关系/目标时长/禁用元素" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="scriptDialog = false">取消</el-button>
        <el-button type="primary" @click="createScript">创建</el-button>
      </template>
    </el-dialog>

    <!-- 元素确认 -->
    <el-dialog v-model="extractDialog" title="候选元素确认（不会静默绑定）" width="620">
      <template v-if="extractCandidates">
        <el-divider content-position="left">角色候选</el-divider>
        <div v-for="(c, i) in extractCandidates.characters" :key="'c' + i" style="display: flex; align-items: center; gap: 10px; margin-bottom: 6px">
          <el-checkbox v-model="c.create" />{{ c.name }}
        </div>
        <el-divider content-position="left">场景候选</el-divider>
        <div v-for="(e, i) in extractCandidates.environments" :key="'e' + i" style="display: flex; align-items: center; gap: 10px; margin-bottom: 6px">
          <el-checkbox v-model="e.create" />{{ e.name }}
          <el-select v-model="e.template" size="small" style="width: 120px">
            <el-option label="办公室" value="office" />
            <el-option label="房间" value="room" />
            <el-option label="街道" value="street" />
          </el-select>
        </div>
        <el-divider content-position="left">道具候选</el-divider>
        <div v-for="(p, i) in extractCandidates.props" :key="'p' + i" style="display: flex; align-items: center; gap: 10px; margin-bottom: 6px">
          <el-checkbox v-model="p.create" />{{ p.name }}
        </div>
      </template>
      <div v-else style="text-align: center; padding: 30px; color: var(--wb-text-dim)">
        <el-icon class="is-loading" :size="22"><Loading /></el-icon>
        <div style="margin-top: 8px">正在分析剧本...</div>
      </div>
      <template #footer>
        <el-button @click="extractDialog = false">取消</el-button>
        <el-button type="primary" :disabled="!extractCandidates" @click="confirmElements">确认并写入资产库</el-button>
      </template>
    </el-dialog>

    <!-- 镜头生成数量 -->
    <el-dialog v-model="genShotsDialog" title="LLM 生成镜头清单" width="400">
      <el-form label-width="90" size="small">
        <el-form-item label="镜头数"><el-input-number v-model="genShotsCount" :min="2" :max="10" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="genShotsDialog = false">取消</el-button>
        <el-button type="primary" :loading="genShotsLoading" @click="generateShots">生成</el-button>
      </template>
    </el-dialog>

    <!-- 导入小说 / 剧本 -->
    <el-dialog v-model="importDialog" title="导入小说 / 剧本" width="640">
      <el-form label-width="90" size="small">
        <el-form-item label="标题"><el-input v-model="importForm.title" placeholder="留空则由 AI 推断" /></el-form-item>
        <el-form-item label="格式">
          <el-select v-model="importForm.format" style="width: 200px">
            <el-option label="纯文本 / Markdown" value="plain" />
            <el-option label="Fountain 剧本" value="fountain" />
          </el-select>
        </el-form-item>
        <el-form-item label="正文">
          <el-input v-model="importForm.content" type="textarea" :rows="12"
            placeholder="粘贴小说章节或剧本内容。导入后会由 AI 解析为「梗概 / 角色 / 分集 / 场次」，需人工确认后才进入分镜设计。" />
        </el-form-item>
      </el-form>
      <el-alert type="info" :closable="false" show-icon
        title="导入内容不会自动绑定角色资产，仍需走「提取角色/场景/道具」的候选确认流程。" />
      <template #footer>
        <el-button @click="importDialog = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="doImport">导入</el-button>
      </template>
    </el-dialog>

    <!-- 发送到无限画布 -->
    <el-dialog v-model="graphDialog" title="发送到无限画布" width="480">
      <el-form label-width="90" size="small">
        <el-form-item label="画布名称">
          <el-input v-model="graphName" placeholder="留空则使用「剧本名 · 按分镜生成」" />
        </el-form-item>
      </el-form>
      <el-alert type="info" :closable="false" show-icon
        :title="`将按当前剧本的 ${shots.length} 个镜头生成画布：每个镜头一个「镜头生成」复合节点（首帧→尾帧→视频），并串联到拼接成片节点。`" />
      <template #footer>
        <el-button @click="graphDialog = false">取消</el-button>
        <el-button type="primary" @click="doSendToCanvas">生成画布</el-button>
      </template>
    </el-dialog>
  </div>
</template>
