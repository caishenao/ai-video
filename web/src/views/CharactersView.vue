<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, uploadFile, type ListResult } from '@/api/client';
import type {
  Character, CharacterAction, CharacterExpression, CharacterIngestion, CharacterLook, CharacterView,
  CharacterViewType, KitReadiness, VoiceProfile,
} from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';
import { fileKey as fileKeyOf, isDuplicateFile } from '@/utils/fileDedup';

const projectStore = useProjectStore();

/** 多视角标准图位（AI 视频人物一致性的基础素材组合） */
const VIEW_SLOTS: Array<{ key: CharacterViewType; label: string; hint: string }> = [
  { key: 'front_portrait', label: '正面头像', hint: '面部特征基准' },
  { key: 'front_half_body', label: '正面半身', hint: '上半身与服装' },
  { key: 'three_quarter_left', label: '左侧 45°', hint: '三维一致性' },
  { key: 'three_quarter_right', label: '右侧 45°', hint: '三维一致性' },
  { key: 'profile', label: '侧面', hint: '轮廓一致性' },
  { key: 'full_body', label: '全身', hint: '动作与走位必需' },
  { key: 'back', label: '背面', hint: '背面镜头' },
  { key: 'custom', label: '自定义', hint: '其他角度' },
];
/** 常用表情 / 动作标签 */
const EXPR_PRESETS = ['微笑', '惊讶', '严肃', '开心', '悲伤', '愤怒', '平静', '恐惧'];
const ACT_PRESETS = ['走路', '转身', '坐下', '起立', '挥手', '奔跑', '打斗', '点头'];


const characters = ref<Character[]>([]);
const loading = ref(false);
const detailVisible = ref(false);
const detail = ref<null | {
  character: Character;
  versions: Array<{ id: string; version: number; description: string; status: string; identity_refs: string[] }>;
  looks: CharacterLook[];
  voices: VoiceProfile[];
  ingestions: CharacterIngestion[];
  views: CharacterView[];
  expressions: CharacterExpression[];
  actions: CharacterAction[];
  readiness: KitReadiness;
  reference_hint?: string;
  shot_refs: number;
}>(null);
const activeTab = ref('identity');

/** 素材生成中（视图位 / 表情 / 动作） */
const kitBusy = ref('');
const exprForm = reactive({ label: '', prompt: '' });
const actForm = reactive({ label: '', prompt: '', duration: 4 });

/** 视角位 -> 参考图 */
const viewsByType = computed<Record<string, CharacterView | undefined>>(() => {
  const map: Record<string, CharacterView | undefined> = {};
  for (const v of detail.value?.views ?? []) map[v.view_type] = v;
  return map;
});

function readinessLabel(r: KitReadiness): string {
  return r.level === 'enough' ? '参考充分' : r.level === 'recommended' ? '建议补充' : '素材不足';
}

function readinessTag(r: KitReadiness): 'success' | 'warning' | 'danger' {
  return r.level === 'enough' ? 'success' : r.level === 'recommended' ? 'warning' : 'danger';
}

const createDialog = ref(false);

const lookDialog = ref(false);
const lookForm = reactive({ name: '', hair: '', makeup: '', accessories: '', season_time: '', valid_story_range: '' });

const voiceDialog = ref(false);
const voiceForm = reactive({ language: 'zh-CN', style_notes: '' });

const nlDialog = ref(false);
const nlForm = reactive({ description: '' });
const uploadLoading = ref(false);
const ingestTaskId = ref('');

async function load() {
  if (!projectStore.currentId) {
    characters.value = [];
    return;
  }
  loading.value = true;
  try {
    const res = await api.get<ListResult<Character>>(`/characters?project_id=${projectStore.currentId}`);
    characters.value = res.items;
  } finally {
    loading.value = false;
  }
}
onMounted(async () => {
  if (!projectStore.loaded) await projectStore.load();
  await load();
});
// 跟随全局当前项目：顶栏切换后自动刷新列表
watch(() => projectStore.currentId, () => void load());

const mediaMap = ref<Record<string, { storage_uri: string; media_type: string }>>({});

async function loadMediaMap() {
  const res = await api.get<ListResult<{ id: string; storage_uri: string; media_type: string }>>('/media?page_size=500');
  const map: Record<string, { storage_uri: string; media_type: string }> = {};
  for (const m of res.items) map[m.id] = m;
  mediaMap.value = map;
}

async function openDetail(c: Character) {
  const firstOpen = !detailVisible.value;
  detail.value = await api.get(`/characters/${c.id}`);
  detailVisible.value = true;
  if (firstOpen) activeTab.value = 'identity';
  void loadMediaMap();
  // 存在生成中的视角时开启进度轮询
  if (detail.value?.views.some((v) => v.status === 'generating')) startViewPolling();
}

/** 简化的新建角色：只填名称 + 上传素材，身份档案由 LLM 识别 */
const createForm = reactive({
  name: '',
  notes: '',
  files: [] as Array<{ uid: string; key: string; name: string; url: string; raw: File; view_type: CharacterViewType | 'auto' }>,
  creating: false,
  recognizing: false,
  /** 确认入档后连带 AI 生图补齐多视角 */
  auto_views: true,
  recognized: null as null | { age_band?: string; gender?: string; stable_appearance?: string; body_features?: string; description?: string; uncertain?: string[] },
});

/** 上传素材的视角默认分配顺序（第 1 张=正面头像，第 2 张=半身，第 3 张=全身…） */
const DEFAULT_VIEW_ASSIGN: CharacterViewType[] = ['front_portrait', 'front_half_body', 'full_body', 'three_quarter_left', 'three_quarter_right'];

function autoAssignView(index: number): CharacterViewType | 'auto' {
  return DEFAULT_VIEW_ASSIGN[index] ?? 'auto';
}

function openCreate() {
  createForm.name = '';
  createForm.notes = '';
  createForm.files.forEach((f) => URL.revokeObjectURL(f.url));
  createForm.files = [];
  createForm.recognized = null;
  createForm.creating = false;
  createForm.recognizing = false;
  createDialog.value = true;
}

/** 文件签名：用于去重（Element Plus 在 drag 模式下会对同一文件触发两次 on-change） */
function fileKey(f: { name: string; size: number; lastModified: number }): string {
  return fileKeyOf(f);
}

function onFileChange(file: { uid?: number; name?: string; size?: number; lastModified?: number; raw?: File }) {
  const raw = file.raw;
  if (!raw) return;
  if (createForm.files.length >= 9) {
    ElMessage.warning('最多上传 9 个素材');
    return;
  }
  const key = fileKey(raw);
  if (isDuplicateFile(createForm.files, raw)) return; // 去重：同一素材只保留一条
  createForm.files.push({
    uid: String(file.uid ?? key),
    key,
    name: raw.name,
    url: URL.createObjectURL(raw),
    raw,
    view_type: autoAssignView(createForm.files.length),
  });
}

function removeFile(key: string) {
  const f = createForm.files.find((x) => x.key === key);
  if (f) URL.revokeObjectURL(f.url);
  createForm.files = createForm.files.filter((x) => x.key !== key);
}

/** 创建角色 → 上传素材 → LLM 识别 → 确认入档 */
async function createCharacter() {
  if (!createForm.name.trim()) {
    ElMessage.warning('请输入角色名称');
    return;
  }
  createForm.creating = true;
  try {
    // 1) 创建角色（仅名称 + 备注；归属当前项目）
    const created = await api.post<Character>('/characters', {
      project_id: projectStore.currentId || null,
      name: createForm.name.trim(),
      identity_profile: createForm.notes.trim() ? { identity_notes: createForm.notes.trim() } : {},
    });

    // 2) 无素材：直接完成
    if (!createForm.files.length) {
      ElMessage.success('角色已创建');
      createDialog.value = false;
      await load();
      return;
    }

    // 3) 上传素材
    createForm.recognizing = true;
    const mediaIds: string[] = [];
    const uploadedViews: Array<{ mediaId: string; viewType: CharacterViewType | 'auto' }> = [];
    for (const f of createForm.files) {
      const media = await uploadFile(f.raw);
      mediaIds.push(media.id);
      uploadedViews.push({ mediaId: media.id, viewType: f.view_type });
    }

    // 3.5) 按用户指定的视角建立多视角参考图（正面头像作为 AI 生图锚点）
    // 未指定视角的素材：第一张默认作为正面头像（锚点），其余忽略
    let hasPortrait = uploadedViews.some((u) => u.viewType === 'front_portrait');
    for (const u of uploadedViews) {
      let viewType = u.viewType;
      if (viewType === 'auto') {
        if (hasPortrait) continue;
        viewType = 'front_portrait';
        hasPortrait = true;
      }
      await api.post(`/characters/${created.id}/views`, {
        view_type: viewType,
        media_id: u.mediaId,
        source: 'upload',
        is_primary: viewType === 'front_portrait',
      });
    }

    // 3.6) 连带 AI 生图补齐缺失视角（与 LLM 识别解耦：有锚点即可派生）
    let autoViewCount = 0;
    if (createForm.auto_views) {
      try {
        const auto = await api.post<{ count: number }>(`/characters/${created.id}/views/auto-complete`, {});
        autoViewCount = auto.count;
      } catch {
        // 缺少锚点等场景不阻断创建流程（可在详情页手动补齐）
      }
    }

    // 4) 提交 LLM 识别
    const ing = await api.post<{ task_id: string; ingestion: CharacterIngestion }>(
      `/characters/${created.id}/ingestions`,
      { source_media_ids: mediaIds, source_type: mediaIds.length > 1 ? 'image_set' : 'image' },
    );

    // 5) 等待识别完成
    const task = await waitTask(ing.task_id);
    if (task.status !== 'Succeeded') {
      ElMessage.warning(`角色已创建，但素材识别失败：${task.error?.message ?? '未知错误'}`);
      createDialog.value = false;
      await load();
      return;
    }
    const result = task.result as {
      identity_profile?: { age_band?: string; gender?: string; stable_appearance?: string; body_features?: string };
      description_draft?: string;
      uncertain?: string[];
    };
    createForm.recognized = {
      ...(result.identity_profile ?? {}),
      description: result.description_draft,
      uncertain: result.uncertain ?? [],
    };

    // 6) 确认入档（参考图 + 身份档案回填），并连带触发多视角 AI 生图
    const fresh = await api.get<{ ingestions: CharacterIngestion[] }>(`/characters/${created.id}`);
    const target = fresh.ingestions.find((i) => i.id === ing.ingestion.id) ?? fresh.ingestions.at(-1);
    const trackIds = target?.candidates.map((c) => c.track_id) ?? [];
    if (trackIds.length) {
      const confirmed = await api.post<{ auto_views?: Array<{ view_type: string }> }>(`/ingestions/${target!.id}/confirm`, {
        confirmed_tracks: trackIds,
        set_as_identity: true,
        apply_profile: true,
        // 视角补齐已在 3.6 步触发，这里避免重复提交
        auto_views: false,
      });
      autoViewCount += confirmed.auto_views?.length ?? 0;
    }
    if (autoViewCount > 0) {
      ElMessage.success(`角色已创建，已提交 ${autoViewCount} 个多视角参考图 AI 生成任务`);
    } else {
      ElMessage.success('角色已创建，身份档案由 AI 识别填入（可在详情页修改）');
    }
    createDialog.value = false;
    await load();
    const freshChar = (await api.get<ListResult<Character>>('/characters')).items.find((c) => c.id === created.id);
    if (freshChar) await openDetail(freshChar);
    if (autoViewCount > 0) {
      activeTab.value = 'views';
      ElMessage.info('多视角参考图正在生成中，可在「多视角参考图」页签查看进度');
    }
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    createForm.creating = false;
    createForm.recognizing = false;
  }
}

/** 轮询任务直到结束 */
async function waitTask(taskId: string): Promise<{ status: string; result?: unknown; error?: { message?: string } }> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const t = await api.get<{ status: string; result?: unknown; error?: { message?: string } }>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) return t;
  }
  throw new Error('识别任务超时');
}

async function saveIdentity() {
  if (!detail.value) return;
  await api.patch(`/characters/${detail.value.character.id}`, { identity_profile: detail.value.character.identity_profile });
  ElMessage.success('身份资料已保存');
}

async function addLook() {
  if (!detail.value) return;
  if (!lookForm.name.trim()) {
    ElMessage.warning('请输入造型名称');
    return;
  }
  await api.post(`/characters/${detail.value.character.id}/looks`, lookForm);
  ElMessage.success('造型已添加（切换 Look 不创建新角色）');
  lookDialog.value = false;
  await openDetail(detail.value.character);
}

async function removeLook(l: CharacterLook) {
  try {
    await api.delete(`/looks/${l.id}`);
    await openDetail(detail.value!.character);
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function addVoice() {
  if (!detail.value) return;
  await api.post(`/characters/${detail.value.character.id}/voices`, voiceForm);
  ElMessage.success('声音档案已添加');
  voiceDialog.value = false;
  await openDetail(detail.value.character);
}

async function removeVoice(v: VoiceProfile) {
  await api.delete(`/voices/${v.id}`);
  await openDetail(detail.value!.character);
}

// ---- 角色参考素材库：多视角标准图 / 表情 / 动作 ----

function viewOf(type: CharacterViewType): CharacterView | undefined {
  return detail.value?.views.find((v) => v.view_type === type);
}

function mediaOf(mediaId: string) {
  return mediaMap.value[mediaId];
}

async function refreshDetail() {
  if (detail.value) await openDetail(detail.value.character);
}

/** 上传某个视角位的参考图 */
async function uploadView(type: CharacterViewType, file: File): Promise<boolean> {
  if (!detail.value) return false;
  kitBusy.value = `view:${type}`;
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${detail.value.character.id}/views`, {
      view_type: type,
      media_id: media.id,
      source: 'upload',
      is_primary: type === 'front_portrait',
    });
    ElMessage.success('参考图已保存');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
  return false;
}

/** AI 生成某个视角位的参考图（以已有参考图为锚点，保持人物一致） */
async function generateView(type: CharacterViewType) {
  if (!detail.value) return;
  const slot = VIEW_SLOTS.find((s) => s.key === type);
  kitBusy.value = `view:${type}`;
  try {
    const r = await api.post<{ task_id: string; model: string }>(`/characters/${detail.value.character.id}/views/generate`, {
      view_type: type,
      label: slot?.label,
    });
    ElMessage.info(`正在生成「${slot?.label}」参考图（${r.model}）…`);
    const t = await waitTask(r.task_id);
    if (t.status !== 'Succeeded') {
      ElMessage.error(t.error?.message ?? '生成失败');
      return;
    }
    ElMessage.success('参考图已生成');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
}

async function setPrimaryView(v: CharacterView) {
  await api.patch(`/views/${v.id}`, { is_primary: true });
  ElMessage.success('已设为主参考图');
  await refreshDetail();
}

async function removeView(v: CharacterView) {
  try {
    await api.delete(`/views/${v.id}`);
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

/** 一键补齐缺失视角（AI 生图，以正面头像为锚点） */
async function autoCompleteViews() {
  if (!detail.value) return;
  kitBusy.value = 'auto-views';
  try {
    const r = await api.post<{ count: number }>(`/characters/${detail.value.character.id}/views/auto-complete`, {});
    ElMessage.success(`已提交 ${r.count} 个视角生成任务`);
    await refreshDetail();
    startViewPolling();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
}

/** 生成中的视角：定时刷新进度 */
let viewTimer: number | null = null;
function startViewPolling() {
  if (viewTimer) return;
  viewTimer = window.setInterval(async () => {
    if (!detail.value) {
      stopViewPolling();
      return;
    }
    const pending = detail.value.views.some((v) => v.status === 'generating');
    await refreshDetail();
    if (!pending) {
      stopViewPolling();
      ElMessage.success('多视角参考图生成完成');
    }
  }, 3000);
}
function stopViewPolling() {
  if (viewTimer) {
    clearInterval(viewTimer);
    viewTimer = null;
  }
}
onBeforeUnmount(() => stopViewPolling());

/** 上传表情图 */
async function uploadExpression(file: File): Promise<boolean> {
  if (!detail.value) return false;
  if (!exprForm.label.trim()) {
    ElMessage.warning('请先填写表情标签（如：微笑）');
    return false;
  }
  kitBusy.value = 'expr';
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${detail.value.character.id}/expressions`, {
      label: exprForm.label.trim(),
      media_id: media.id,
      prompt: exprForm.prompt || undefined,
      source: 'upload',
    });
    exprForm.label = '';
    exprForm.prompt = '';
    ElMessage.success('表情素材已添加');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
  return false;
}

/** AI 生成表情图（脸部表情特写） */
async function generateExpression() {
  if (!detail.value) return;
  if (!exprForm.label.trim()) {
    ElMessage.warning('请先填写表情标签（如：微笑）');
    return;
  }
  kitBusy.value = 'expr';
  try {
    const r = await api.post<{ task_id: string; model: string }>(`/characters/${detail.value.character.id}/expressions/generate`, {
      label: exprForm.label.trim(),
      prompt: exprForm.prompt || undefined,
    });
    ElMessage.info(`正在生成「${exprForm.label}」表情图（${r.model}）…`);
    const t = await waitTask(r.task_id);
    if (t.status !== 'Succeeded') {
      ElMessage.error(t.error?.message ?? '生成失败');
      return;
    }
    exprForm.label = '';
    exprForm.prompt = '';
    ElMessage.success('表情图已生成');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
}

async function removeExpression(e: CharacterExpression) {
  try {
    await api.delete(`/expressions/${e.id}`);
    await refreshDetail();
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
}

/** 上传动作视频 */
async function uploadAction(file: File): Promise<boolean> {
  if (!detail.value) return false;
  if (!actForm.label.trim()) {
    ElMessage.warning('请先填写动作标签（如：走路）');
    return false;
  }
  kitBusy.value = 'act';
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${detail.value.character.id}/actions`, {
      label: actForm.label.trim(),
      media_id: media.id,
      prompt: actForm.prompt || undefined,
      duration: actForm.duration || undefined,
      source: 'upload',
    });
    actForm.label = '';
    actForm.prompt = '';
    ElMessage.success('动作素材已添加');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
  return false;
}

/** AI 生成动作视频（以角色多视角参考图为主体：多视角 → 动作姿态首帧 → 动作视频） */
async function generateAction() {
  if (!detail.value) return;
  if (!actForm.label.trim()) {
    ElMessage.warning('请先填写动作标签（如：走路）');
    return;
  }
  const viewCount = detail.value.views.filter((v) => v.media_id).length;
  if (!viewCount) {
    ElMessage.warning('请先上传/生成角色多视角参考图，动作视频需要以角色视角图为输入');
    return;
  }
  kitBusy.value = 'act';
  try {
    const r = await api.post<{ task_id: string; model: string; duration: number }>(`/characters/${detail.value.character.id}/actions/generate`, {
      label: actForm.label.trim(),
      prompt: actForm.prompt || undefined,
      duration: actForm.duration || undefined,
    });
    ElMessage.info(`正在根据 ${viewCount} 张视角参考图生成「${actForm.label}」动作视频（${r.model}，${r.duration}s）…`);
    const t = await waitTask(r.task_id);
    if (t.status !== 'Succeeded') {
      ElMessage.error(t.error?.message ?? '生成失败');
      return;
    }
    actForm.label = '';
    actForm.prompt = '';
    ElMessage.success('动作视频已生成');
    await refreshDetail();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    kitBusy.value = '';
  }
}

async function removeAction(a: CharacterAction) {
  try {
    await api.delete(`/actions/${a.id}`);
    await refreshDetail();
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
}

/** 上传图片/视频 -> 触发导入解析（抽取人物候选） */
async function uploadAndIngest(file: File) {
  if (!detail.value) return false;
  uploadLoading.value = true;
  try {
    const media = await uploadFile(file);
    const r = await api.post<{ task_id: string; ingestion: CharacterIngestion }>(`/characters/${detail.value.character.id}/ingestions`, {
      source_media_ids: [media.id],
      source_type: media.media_type === 'video' ? 'video' : 'image',
    });
    ingestTaskId.value = r.task_id;
    ElMessage.success('解析任务已启动（人物检测/轨迹/描述草稿），请稍后刷新查看候选');
    await openDetail(detail.value.character);
    // 轮询解析状态
    const timer = setInterval(async () => {
      if (!detail.value) {
        clearInterval(timer);
        return;
      }
      await openDetail(detail.value.character);
      const ing = detail.value.ingestions.find((i) => i.id === r.ingestion.id);
      if (ing && ['done', 'review', 'failed'].includes(ing.status)) {
        clearInterval(timer);
        activeTab.value = 'ingest';
      }
    }, 2500);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    uploadLoading.value = false;
  }
  return false;
}

async function confirmCandidate(ing: CharacterIngestion, trackId: string) {
  await api.post(`/ingestions/${ing.id}/confirm`, { confirmed_tracks: [trackId], set_as_identity: true });
  ElMessage.success('候选已确认，参考帧写入角色身份版本');
  await openDetail(detail.value!.character);
}

async function removeCharacter(c: Character) {
  await ElMessageBox.confirm(`删除角色「${c.name}」？将检查镜头与画布引用。`, '确认', { type: 'warning' });
  try {
    await api.delete(`/characters/${c.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function statusTag(s: string): string {
  return { ready: 'success', draft: 'info', archived: 'warning' }[s] ?? 'info';
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>角色管理</h2>
      <el-button type="primary" @click="openCreate" :disabled="!projectStore.currentId"><el-icon><Plus /></el-icon>&nbsp;新建角色</el-button>
    </div>

    <el-alert v-if="!projectStore.currentId" type="warning" :closable="false" style="margin-bottom: 14px"
      title="尚未选择项目" description="角色归属于项目。请在右上角选择当前项目，或先到「项目管理」新建项目。" />
    <el-alert v-else type="info" :closable="false" style="margin-bottom: 14px"
      :title="`当前项目：${projectStore.current?.name ?? ''} · ${projectStore.currentTypeLabel}`"
      description="数据分层：Identity（稳定身份）→ Look/Outfit（服装造型，切换不新建角色）→ State（镜头级短期状态）→ Voice（声音与授权）。" />

    <div class="wb-card">
      <el-table v-loading="loading" :data="characters" @row-click="openDetail" style="cursor: pointer">
        <el-table-column prop="name" label="角色" min-width="140" />
        <el-table-column prop="handle" label="Handle" width="110" />
        <el-table-column label="身份特征" min-width="240">
          <template #default="{ row }">{{ row.identity_profile?.stable_appearance || '—' }}</template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }"><el-tag size="small" :type="statusTag(row.status)">{{ row.status }}</el-tag></template>
        </el-table-column>
        <el-table-column label="操作" width="100" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="danger" @click.stop="removeCharacter(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-drawer v-model="detailVisible" :title="`角色档案：${detail?.character.name ?? ''}`" size="760">
      <template v-if="detail">
        <el-tabs v-model="activeTab">
          <el-tab-pane label="身份 Identity" name="identity">
            <el-form label-width="90" size="small">
              <el-form-item label="年龄段"><el-input v-model="detail.character.identity_profile.age_band" placeholder="约20-30岁（仅供造型参考，非身份判断）" /></el-form-item>
              <el-form-item label="性别"><el-input v-model="detail.character.identity_profile.gender" style="width: 160px" /></el-form-item>
              <el-form-item label="稳定外观"><el-input v-model="detail.character.identity_profile.stable_appearance" type="textarea" :rows="2" /></el-form-item>
              <el-form-item label="体型特征"><el-input v-model="detail.character.identity_profile.body_features" /></el-form-item>
              <el-form-item label="身份备注"><el-input v-model="detail.character.identity_profile.identity_notes" type="textarea" :rows="2" /></el-form-item>
              <el-form-item><el-button type="primary" size="small" @click="saveIdentity">保存身份资料</el-button></el-form-item>
            </el-form>
            <div class="wb-card" style="margin-top: 6px">
              <h3>身份版本</h3>
              <el-table :data="detail.versions" size="small">
                <el-table-column prop="version" label="v" width="60" />
                <el-table-column prop="description" label="描述" min-width="200" />
                <el-table-column label="参考图" width="90">
                  <template #default="{ row }">{{ row.identity_refs.length }} 张</template>
                </el-table-column>
                <el-table-column prop="status" label="状态" width="90" />
              </el-table>
            </div>
          </el-tab-pane>

          <el-tab-pane :label="`多视角参考图 (${detail.views.length})`" name="views">
            <!-- 参考充分度：单张正面图可动起来；复杂动作建议 5 张以上且含全身与多角度 -->
            <div class="wb-card" style="margin-bottom: 12px; padding: 12px">
              <div class="kit-readiness">
                <el-tag size="small" :type="readinessTag(detail.readiness)">{{ readinessLabel(detail.readiness) }}</el-tag>
                <span>{{ detail.readiness.advice }}</span>
                <div style="flex: 1" />
                <el-button
                  size="small" type="primary" plain
                  :loading="kitBusy === 'auto-views'"
                  :disabled="!detail.views.some((v) => v.view_type === 'front_portrait' && v.media_id)"
                  @click="autoCompleteViews"
                >
                  <el-icon><MagicStick /></el-icon>&nbsp;一键补齐缺失视角（AI 生图）
                </el-button>
              </div>
              <div class="kit-checklist">
                <span :class="detail.readiness.view_count >= 5 ? 'ok' : 'miss'">参考图 {{ detail.readiness.view_count }} 张{{ detail.readiness.view_count >= 5 ? ' ✓' : '（建议 ≥5）' }}</span>
                <span :class="detail.readiness.has_multi_angle ? 'ok' : 'miss'">多角度 {{ detail.readiness.has_multi_angle ? '✓' : '✗（缺 45°/侧面）' }}</span>
                <span :class="detail.readiness.has_full_body ? 'ok' : 'miss'">全身图 {{ detail.readiness.has_full_body ? '✓' : '✗（动作镜头需要）' }}</span>
                <span :class="detail.readiness.expression_count ? 'ok' : 'miss'">表情 {{ detail.readiness.expression_count }} 个</span>
                <span :class="detail.readiness.action_count ? 'ok' : 'miss'">动作 {{ detail.readiness.action_count }} 个</span>
              </div>
            </div>
            <div class="kit-grid">
              <div v-for="slot in VIEW_SLOTS" :key="slot.key" class="kit-tile">
                <div class="kit-tile-head">
                  <span>{{ slot.label }}</span>
                  <el-tag v-if="viewsByType[slot.key]?.is_primary" size="small" type="primary">主参考</el-tag>
                  <el-tag v-else-if="viewsByType[slot.key]?.status === 'generating'" size="small" type="warning">生成中</el-tag>
                  <el-tag v-else-if="viewsByType[slot.key]?.status === 'failed'" size="small" type="danger">失败</el-tag>
                </div>
                <template v-if="viewsByType[slot.key]?.media_id">
                  <MediaPreview
                    :storage-uri="mediaOf(viewsByType[slot.key]!.media_id!)?.storage_uri"
                    media-type="image"
                    width="100%"
                    height="120px"
                  />
                  <div class="kit-tile-foot">
                    <span class="name">{{ viewsByType[slot.key]!.source === 'ai_generated' ? 'AI 生成' : '上传' }}</span>
                    <el-button size="small" text @click="setPrimaryView(viewsByType[slot.key]!)">设为主图</el-button>
                    <el-button size="small" text type="danger" @click="removeView(viewsByType[slot.key]!)">删除</el-button>
                  </div>
                </template>
                <template v-else-if="viewsByType[slot.key]?.status === 'generating'">
                  <div class="kit-tile slot-empty" style="min-height: 120px">
                    <el-icon class="is-loading" :size="18"><Loading /></el-icon>
                    <div style="margin-top: 6px">AI 正在生成…</div>
                    <div style="margin-top: 2px; font-size: 11px">以正面头像为锚点派生</div>
                  </div>
                  <div class="kit-tile-foot"><span class="name">排队 / 生成中</span></div>
                </template>
                <template v-else-if="viewsByType[slot.key]?.status === 'failed'">
                  <div class="kit-tile slot-empty" style="min-height: 120px; color: var(--wb-danger)">
                    <div>生成失败</div>
                    <div style="margin-top: 4px; font-size: 11px">{{ viewsByType[slot.key]?.error ?? '未知错误' }}</div>
                  </div>
                  <div class="kit-tile-foot">
                    <el-button size="small" text type="primary" @click="autoCompleteViews">重试补齐</el-button>
                    <el-button size="small" text type="danger" @click="removeView(viewsByType[slot.key]!)">删除</el-button>
                  </div>
                </template>
                <template v-else>
                  <div class="kit-tile slot-empty">
                    <div>{{ slot.hint }}</div>
                    <div style="margin-top: 4px">未上传</div>
                  </div>
                  <div class="kit-tile-foot">
                    <el-upload :show-file-list="false" accept="image/*" :before-upload="(f: File) => uploadView(slot.key, f)">
                      <el-button size="small" :loading="kitBusy === `view:${slot.key}`">上传</el-button>
                    </el-upload>
                    <el-button
                      size="small" type="primary" plain
                      :loading="kitBusy === `view:${slot.key}`"
                      :disabled="!detail.views.some((v) => v.view_type === 'front_portrait' && v.media_id)"
                      @click="generateView(slot.key)"
                    >AI 生成</el-button>
                  </div>
                </template>
              </div>
            </div>
            <div style="font-size: 11px; color: var(--wb-text-faint); margin-top: 10px">
              这些参考图会在镜头首帧/尾帧与镜头视频生成时作为「身份参考图」注入，用于保持人物、服装与画风一致。
            </div>
          </el-tab-pane>

          <el-tab-pane :label="`表情 (${detail.expressions.length})`" name="expressions">
            <div class="toolbar">
              <el-input v-model="exprForm.label" placeholder="表情标签，如：微笑" style="width: 170px" />
              <el-input v-model="exprForm.prompt" placeholder="补充提示词（可选）" style="width: 230px" />
              <el-upload :show-file-list="false" accept="image/*" :before-upload="uploadExpression">
                <el-button size="small" :loading="kitBusy === 'expr'"><el-icon><Upload /></el-icon>&nbsp;上传表情图</el-button>
              </el-upload>
              <el-button size="small" type="primary" :loading="kitBusy === 'expr'" @click="generateExpression">
                <el-icon><MagicStick /></el-icon>&nbsp;AI 生成表情图
              </el-button>
            </div>
            <div class="kit-presets">
              <el-tag v-for="p in EXPR_PRESETS" :key="p" size="small" effect="plain" @click="exprForm.label = p">{{ p }}</el-tag>
            </div>
            <div v-if="!detail.expressions.length" style="font-size: 12px; color: var(--wb-text-faint)">
              还没有表情素材。上传或 AI 生成后，在导演台的镜头里为角色选择表情，生成时会作为表情参考图注入。
            </div>
            <div class="kit-grid">
              <div v-for="e in detail.expressions" :key="e.id" class="kit-tile">
                <MediaPreview :storage-uri="mediaOf(e.media_id)?.storage_uri" media-type="image" width="100%" height="120px" />
                <div class="kit-tile-foot">
                  <span class="name">{{ e.label }}</span>
                  <el-tag size="small" effect="plain">{{ e.source === 'ai_generated' ? 'AI' : '上传' }}</el-tag>
                  <el-button size="small" text type="danger" @click="removeExpression(e)">删除</el-button>
                </div>
              </div>
            </div>
          </el-tab-pane>

          <el-tab-pane :label="`动作 (${detail.actions.length})`" name="actions">
            <div class="toolbar">
              <el-input v-model="actForm.label" placeholder="动作标签，如：走路" style="width: 170px" />
              <el-input v-model="actForm.prompt" placeholder="补充提示词（可选）" style="width: 200px" />
              <el-input-number v-model="actForm.duration" :min="1" :max="15" size="small" style="width: 120px" controls-position="right" />
              <span style="font-size: 12px; color: var(--wb-text-faint)">秒</span>
              <el-upload :show-file-list="false" accept="video/*" :before-upload="uploadAction">
                <el-button size="small" :loading="kitBusy === 'act'"><el-icon><Upload /></el-icon>&nbsp;上传动作视频</el-button>
              </el-upload>
              <el-button size="small" type="primary" :loading="kitBusy === 'act'" @click="generateAction">
                <el-icon><MagicStick /></el-icon>&nbsp;AI 生成动作视频
              </el-button>
            </div>
            <div class="kit-presets">
              <el-tag v-for="p in ACT_PRESETS" :key="p" size="small" effect="plain" @click="actForm.label = p">{{ p }}</el-tag>
            </div>
            <div v-if="!detail.actions.length" style="font-size: 12px; color: var(--wb-text-faint)">
              还没有动作素材。AI 生成时以角色的多视角参考图为输入：先用多视角图生成「动作姿态首帧」，再以该帧生成动作视频（动作文本只描述运动语义）。
            </div>
            <div class="kit-grid">
              <div v-for="a in detail.actions" :key="a.id" class="kit-tile">
                <MediaPreview :storage-uri="mediaOf(a.media_id)?.storage_uri" media-type="video" width="100%" height="110px" />
                <div class="kit-tile-foot">
                  <span class="name">{{ a.label }}</span>
                  <el-tag size="small" effect="plain">{{ a.source === 'ai_generated' ? 'AI' : '上传' }}</el-tag>
                  <span v-if="a.duration">{{ a.duration.toFixed(1) }}s</span>
                  <el-button size="small" text type="danger" @click="removeAction(a)">删除</el-button>
                </div>
                <div v-if="a.frame_media_id" style="display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--wb-text-faint)">
                  <MediaPreview :storage-uri="mediaOf(a.frame_media_id)?.storage_uri" media-type="image" width="42px" height="56px" />
                  <span>姿态首帧<br />由 {{ a.reference_media_ids?.length ?? 0 }} 张视角图派生</span>
                </div>
              </div>
            </div>
          </el-tab-pane>

          <el-tab-pane :label="`造型 Look (${detail.looks.length})`" name="looks">
            <el-button type="primary" size="small" style="margin-bottom: 10px" @click="lookDialog = true"><el-icon><Plus /></el-icon>&nbsp;添加造型</el-button>
            <el-table :data="detail.looks" size="small">
              <el-table-column prop="name" label="造型" width="120" />
              <el-table-column prop="hair" label="发型" min-width="110" />
              <el-table-column prop="makeup" label="妆容" min-width="90" />
              <el-table-column prop="accessories" label="配饰" min-width="140" />
              <el-table-column prop="valid_story_range" label="剧情区间" width="110" />
              <el-table-column label="操作" width="80">
                <template #default="{ row }"><el-button size="small" text type="danger" @click="removeLook(row)">删除</el-button></template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <el-tab-pane :label="`声音 Voice (${detail.voices.length})`" name="voices">
            <el-button type="primary" size="small" style="margin-bottom: 10px" @click="voiceDialog = true"><el-icon><Plus /></el-icon>&nbsp;添加声音档案</el-button>
            <el-table :data="detail.voices" size="small">
              <el-table-column prop="language" label="语言" width="90" />
              <el-table-column prop="style_notes" label="音色说明" min-width="260" />
              <el-table-column label="授权" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.consent_id ? 'success' : 'warning'">{{ row.consent_id ? '已授权' : '未登记' }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="操作" width="80">
                <template #default="{ row }"><el-button size="small" text type="danger" @click="removeVoice(row)">删除</el-button></template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <el-tab-pane label="导入解析" name="ingest">
            <el-upload :show-file-list="false" accept="image/*,video/*" :before-upload="uploadAndIngest">
              <el-button type="primary" size="small" :loading="uploadLoading">
                <el-icon><Upload /></el-icon>&nbsp;上传图片/视频抽取人物候选
              </el-button>
            </el-upload>
            <div v-if="detail.ingestions.length === 0" style="color: var(--wb-text-dim); font-size: 12px; margin-top: 10px">
              上传后自动：抽帧 → 人物检测/跟踪 → 描述草稿（不确定项标记"待确认"）→ 人工确认后写入身份版本。
            </div>
            <div v-for="ing in detail.ingestions" :key="ing.id" class="wb-card" style="margin-top: 12px; padding: 10px">
              <div style="display: flex; justify-content: space-between; margin-bottom: 8px">
                <span style="font-size: 12px">{{ ing.source_type }} 导入 · {{ new Date(ing.created_at).toLocaleString('zh-CN') }}</span>
                <el-tag size="small">{{ ing.status }}</el-tag>
              </div>
              <div v-for="cand in ing.candidates" :key="cand.track_id" style="border: 1px solid var(--wb-border); border-radius: 8px; padding: 10px; margin-bottom: 8px">
                <div style="display: flex; justify-content: space-between; align-items: center">
                  <b style="font-size: 13px">{{ cand.track_id }}（置信度 {{ Math.round(cand.confidence * 100) }}%）</b>
                  <el-button size="small" type="primary" :disabled="cand.confirmed" @click="confirmCandidate(ing, cand.track_id)">
                    {{ cand.confirmed ? '已确认' : '确认并入档案' }}
                  </el-button>
                </div>
                <div style="font-size: 12px; margin: 6px 0">{{ cand.description_draft }}</div>
                <div style="font-size: 11px; color: var(--wb-text-dim)">待确认：{{ cand.uncertain.join('、') }}</div>
                <div style="display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap">
                  <MediaPreview
                    v-for="m in cand.ref_media_ids"
                    :key="m"
                    :storage-uri="mediaMap[m]?.storage_uri"
                    :media-type="mediaMap[m]?.media_type ?? 'image'"
                    width="90px"
                    height="64px"
                  />
                </div>
              </div>
            </div>
          </el-tab-pane>
        </el-tabs>
        <div style="margin-top: 10px; color: var(--wb-text-dim); font-size: 12px">
          被引用情况：{{ detail.shot_refs }} 个镜头使用此角色
        </div>
      </template>
    </el-drawer>

    <el-dialog v-model="createDialog" title="新建角色" width="520">
      <el-form label-width="90" size="small" label-position="top">
        <el-form-item label="名称">
          <el-input v-model="createForm.name" placeholder="给角色起个名字，如：奶龙" />
        </el-form-item>

        <el-form-item label="素材（可选）">
          <el-upload
            :show-file-list="false"
            accept="image/*,video/*"
            :multiple="true"
            :auto-upload="false"
            :disabled="createForm.creating"
            :on-change="onFileChange"
            drag>
            <div style="padding: 14px 10px; color: var(--wb-text-dim); font-size: 12px">
              <el-icon style="margin-right: 4px"><Upload /></el-icon>
              拖拽图片 / 视频到此处，或<span style="color: #5b8cff">点击选择</span>
              <div style="margin-top: 4px; font-size: 11px">上传后由 AI 自动识别年龄段、性别、稳定外观与体型（可稍后修改）</div>
            </div>
          </el-upload>
          <div v-if="createForm.files.length" style="margin-top: 10px">
            <div style="font-size: 12px; color: var(--wb-text-dim); margin-bottom: 6px">
              素材视角（可指定；正面头像将作为其余视角 AI 生图的锚点）：
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap">
              <div v-for="f in createForm.files" :key="f.key"
                style="position: relative; width: 96px; border: 1px solid var(--wb-border); border-radius: 6px; overflow: hidden; background: var(--wb-panel-2)">
                <div style="width: 100%; height: 56px; overflow: hidden; background: var(--wb-panel-2)">
                  <img v-if="f.name.toLowerCase().match(/\.(png|jpg|jpeg|webp|gif|bmp)$/)" :src="f.url" style="width: 100%; height: 100%; object-fit: cover" />
                  <video v-else :src="f.url" style="width: 100%; height: 100%; object-fit: cover" muted />
                </div>
                <el-select v-model="f.view_type" size="small" style="width: 100%" :teleported="false">
                  <el-option v-for="s in VIEW_SLOTS" :key="s.key" :label="s.label" :value="s.key" />
                  <el-option label="自动（不指定）" value="auto" />
                </el-select>
                <button
                  class="wb-file-remove"
                  title="移除"
                  @click="removeFile(f.key)">×</button>
              </div>
            </div>
            <el-checkbox v-model="createForm.auto_views" style="margin-top: 10px">
              确认入档后连带 AI 生图补齐缺失视角（半身 / 左右 45° / 侧面 / 全身）
            </el-checkbox>
            <div style="font-size: 11px; color: var(--wb-text-faint); margin-top: 2px">
              所有视角统一以正面头像为锚点派生，保证人物、服装与画风一致；生成进度可在角色详情的「多视角参考图」查看。
            </div>
          </div>
        </el-form-item>

        <el-form-item label="补充说明（可选）">
          <el-input v-model="createForm.notes" type="textarea" :rows="2"
            placeholder="例如：奶龙 mascot，玩偶形象，常出现在短视频贴纸里" />
        </el-form-item>

        <el-alert
          v-if="createForm.recognizing"
          type="info" :closable="false" show-icon
          title="AI 正在识别素材中的角色特征…"
          description="视频会自动抽取关键帧后识别，通常需要十几秒。" />
        <div v-else-if="createForm.recognized" style="border: 1px solid var(--wb-border); border-radius: 8px; padding: 10px">
          <div style="font-size: 12px; margin-bottom: 6px"><b>AI 识别结果</b>（创建后可在详情页修改）</div>
          <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 4px 12px; font-size: 12px">
            <div>年龄段：{{ createForm.recognized.age_band || '未识别' }}</div>
            <div>性别：{{ createForm.recognized.gender || '未识别' }}</div>
            <div style="grid-column: 1 / -1">稳定外观：{{ createForm.recognized.stable_appearance || '未识别' }}</div>
            <div style="grid-column: 1 / -1">体型特征：{{ createForm.recognized.body_features || '未识别' }}</div>
          </div>
          <div v-if="createForm.recognized.description" style="font-size: 12px; margin-top: 6px; color: var(--wb-text-dim)">
            整体描述：{{ createForm.recognized.description }}
          </div>
          <div v-if="createForm.recognized.uncertain?.length" style="font-size: 11px; color: var(--wb-text-dim); margin-top: 6px">
            待确认：{{ createForm.recognized.uncertain.join('、') }}
          </div>
          <el-alert
            v-if="!createForm.recognized.age_band && !createForm.recognized.gender && !createForm.recognized.stable_appearance"
            type="warning" :closable="false" show-icon style="margin-top: 8px"
            title="模型未能从素材中识别出稳定特征"
            description="可能原因：素材中无人脸/无人物主体，或当前文本模型不支持视觉输入。可在详情页手动填写身份资料。" />
        </div>
      </el-form>
      <template #footer>
        <el-button @click="createDialog = false" :disabled="createForm.creating">取消</el-button>
        <el-button type="primary" :loading="createForm.creating" @click="createCharacter">
          {{ createForm.files.length ? '创建并识别' : '创建' }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="lookDialog" title="添加造型（Look/Outfit）" width="520">
      <el-form label-width="90" size="small">
        <el-form-item label="名称"><el-input v-model="lookForm.name" placeholder="如：日常便装 / 雨夜风衣" /></el-form-item>
        <el-form-item label="发型"><el-input v-model="lookForm.hair" /></el-form-item>
        <el-form-item label="妆容"><el-input v-model="lookForm.makeup" /></el-form-item>
        <el-form-item label="配饰"><el-input v-model="lookForm.accessories" /></el-form-item>
        <el-form-item label="剧情区间"><el-input v-model="lookForm.valid_story_range" placeholder="如：第1-3集" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="lookDialog = false">取消</el-button>
        <el-button type="primary" @click="addLook">添加</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="voiceDialog" title="添加声音档案" width="480">
      <el-form label-width="90" size="small">
        <el-form-item label="语言"><el-input v-model="voiceForm.language" /></el-form-item>
        <el-form-item label="音色说明"><el-input v-model="voiceForm.style_notes" type="textarea" :rows="3" placeholder="音色、语速、情绪范围；克隆声音需登记授权" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="voiceDialog = false">取消</el-button>
        <el-button type="primary" @click="addVoice">添加</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="nlDialog" title="描述" width="480">
      <el-input v-model="nlForm.description" type="textarea" :rows="4" />
    </el-dialog>
  </div>
</template>
