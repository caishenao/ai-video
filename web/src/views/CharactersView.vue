<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, mediaUrl, uploadFile, type ListResult } from '@/api/client';
import type {
  Character, CharacterAction, CharacterExpression, CharacterLook, CharacterView,
  CharacterViewType, KitReadiness, ModelConfig, VoiceProfile,
} from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';
import CharacterCreateDialog from '@/components/characters/CharacterCreateDialog.vue';
import RegenerateViewDialog from '@/components/characters/RegenerateViewDialog.vue';
import ExpressionStudioPanel from '@/components/characters/ExpressionStudioPanel.vue';
import ActionStudioPanel from '@/components/characters/ActionStudioPanel.vue';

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
const characters = ref<Character[]>([]);
const searchQuery = ref('');
const statusFilter = ref('all');

const filteredCharacters = computed(() => {
  const query = searchQuery.value.trim().toLocaleLowerCase();
  return characters.value.filter((character) => {
    const summary = character.kit_summary;
    const matchesQuery = !query || [
      character.name,
      character.handle,
      ...(summary?.expression_labels ?? []),
      ...(summary?.action_labels ?? []),
    ].some((value) => value?.toLocaleLowerCase().includes(query));
    const matchesStatus = statusFilter.value === 'all' || character.status === statusFilter.value;
    return matchesQuery && matchesStatus;
  });
});

const roleStats = computed(() => {
  const list = characters.value;
  const totalViews = list.reduce((s, c) => s + (c.kit_summary?.view_count ?? 0), 0);
  const totalExprs = list.reduce((s, c) => s + (c.kit_summary?.expression_count ?? 0), 0);
  const totalActs = list.reduce((s, c) => s + (c.kit_summary?.action_count ?? 0), 0);
  const enoughCount = list.filter((c) => c.kit_summary?.readiness_level === 'enough').length;
  return {
    total: list.length,
    enough: enoughCount,
    ready: list.filter((c) => c.status === 'ready').length,
    totalViews,
    totalExprs,
    totalActs,
  };
});

const loading = ref(false);
const detailVisible = ref(false);
const detail = ref<null | {
  character: Character;
  looks: CharacterLook[];
  voices: VoiceProfile[];
  views: CharacterView[];
  expressions: CharacterExpression[];
  actions: CharacterAction[];
  readiness: KitReadiness;
  reference_hint?: string;
  shot_refs: number;
}>(null);

const activeTab = ref<'views' | 'expressions' | 'actions' | 'looks' | 'voices'>('views');

/** 详情顶栏：角色名称 / Handle / 状态快速编辑 */
const basicForm = reactive({ name: '', handle: '', status: 'ready' });
const savingBasic = ref(false);

/** 素材生成中（视图位） */
const kitBusy = ref('');

/** 视角位 -> 参考图 */
const viewsByType = computed<Record<string, CharacterView | undefined>>(() => {
  const map: Record<string, CharacterView | undefined> = {};
  for (const v of detail.value?.views ?? []) map[v.view_type] = v;
  return map;
});

function readinessLabel(level: KitReadiness['level'] | undefined): string {
  return level === 'enough' ? '参考充分' : level === 'recommended' ? '建议补充' : '素材不足';
}

function readinessTag(level: KitReadiness['level'] | undefined): 'success' | 'warning' | 'danger' {
  return level === 'enough' ? 'success' : level === 'recommended' ? 'warning' : 'danger';
}

const createDialog = ref(false);
const imageModels = ref<ModelConfig[]>([]);
const videoModels = ref<ModelConfig[]>([]);

/** 单视角调整并重新生成弹窗状态 */
const regenDialog = ref(false);
const regenSlot = ref<{ key: CharacterViewType; label: string }>({ key: 'front_portrait', label: '正面头像' });

const primaryViewMedia = computed(() => {
  const views = detail.value?.views ?? [];
  const primary = views.find((v) => v.is_primary && v.media_id)
    ?? views.find((v) => v.view_type === 'front_portrait' && v.media_id)
    ?? views.find((v) => v.media_id);
  return primary?.media_id ? mediaMap.value[primary.media_id] : undefined;
});

async function loadImageModels() {
  try {
    const res = await api.get<ListResult<ModelConfig>>('/models?page_size=500');
    imageModels.value = res.items.filter((m) => m.enabled && (m.capability === 'image_gen' || m.capability === 'image_edit'));
    videoModels.value = res.items.filter((m) => m.enabled && m.capability === 'video_gen');
  } catch {
    imageModels.value = [];
    videoModels.value = [];
  }
}

function openRegenView(slot: { key: CharacterViewType; label: string }) {
  regenSlot.value = slot;
  regenDialog.value = true;
}

async function onRegenSubmitted() {
  await refreshDetail();
  startViewPolling();
}

async function onCharacterCreated(payload: { character: Character; autoViewCount: number }) {
  await load();
  const fresh = characters.value.find((c) => c.id === payload.character.id) ?? payload.character;
  await openDetail(fresh, 'views');
  if (payload.autoViewCount > 0) {
    startViewPolling();
  }
}

const lookDialog = ref(false);
const lookForm = reactive({ name: '', hair: '', makeup: '', accessories: '', season_time: '', valid_story_range: '' });

const voiceDialog = ref(false);
const voiceForm = reactive({ language: 'zh-CN', style_notes: '' });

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
  await Promise.all([load(), loadImageModels()]);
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

async function openDetail(c: Character, initialTab?: 'views' | 'expressions' | 'actions' | 'looks' | 'voices') {
  const firstOpen = !detailVisible.value;
  const [d] = await Promise.all([
    api.get(`/characters/${c.id}`),
    loadMediaMap(),
  ]);
  detail.value = d;
  if (detail.value) {
    basicForm.name = detail.value.character.name;
    basicForm.handle = detail.value.character.handle ?? '';
    basicForm.status = detail.value.character.status ?? 'ready';
  }
  detailVisible.value = true;
  if (firstOpen) void loadImageModels();
  if (initialTab) activeTab.value = initialTab;
  else if (firstOpen) activeTab.value = 'views';
  if (detail.value?.views.some((v) => v.status === 'generating')) startViewPolling();
}

async function saveBasicInfo() {
  if (!detail.value) return;
  if (!basicForm.name.trim()) {
    ElMessage.warning('角色名称不能为空');
    return;
  }
  savingBasic.value = true;
  try {
    const updated = await api.patch<Character>(`/characters/${detail.value.character.id}`, {
      name: basicForm.name.trim(),
      handle: basicForm.handle.trim() || undefined,
      status: basicForm.status,
    });
    detail.value.character = updated;
    ElMessage.success('角色信息已更新');
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    savingBasic.value = false;
  }
}

function openCreate() {
  void loadImageModels();
  createDialog.value = true;
}

async function addLook() {
  if (!detail.value) return;
  if (!lookForm.name.trim()) {
    ElMessage.warning('请输入造型名称');
    return;
  }
  await api.post(`/characters/${detail.value.character.id}/looks`, lookForm);
  ElMessage.success('造型已添加');
  lookDialog.value = false;
  await openDetail(detail.value.character, 'looks');
}

async function removeLook(l: CharacterLook) {
  try {
    await api.delete(`/looks/${l.id}`);
    await openDetail(detail.value!.character, 'looks');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function addVoice() {
  if (!detail.value) return;
  await api.post(`/characters/${detail.value.character.id}/voices`, voiceForm);
  ElMessage.success('声音档案已添加');
  voiceDialog.value = false;
  await openDetail(detail.value.character, 'voices');
}

async function removeVoice(v: VoiceProfile) {
  await api.delete(`/voices/${v.id}`);
  await openDetail(detail.value!.character, 'voices');
}

// ---- 角色参考素材库：多视角标准图 / 表情 / 动作 ----

function mediaOf(mediaId: string) {
  return mediaMap.value[mediaId];
}

async function refreshDetail() {
  if (detail.value) {
    await openDetail(detail.value.character, activeTab.value);
    await load();
  }
}

/** 上传或替换某个视角位的参考图 */
async function uploadView(type: CharacterViewType, file: File): Promise<boolean> {
  if (!detail.value) return false;
  kitBusy.value = `view:${type}`;
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${detail.value.character.id}/views`, {
      view_type: type,
      media_id: media.id,
      source: 'upload',
      is_primary: type === 'front_portrait' || detail.value.views.length === 0,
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

/** 一键补齐缺失视角（AI 生图，以正面头像/已有参考图为锚点） */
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
    if (!detail.value || !detailVisible.value) {
      stopViewPolling();
      return;
    }
    await refreshDetail();
    const stillPending = detail.value?.views.some((v) => v.status === 'generating') ?? false;
    if (!stillPending) {
      stopViewPolling();
      ElMessage.success('视角参考图已更新');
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

function statusLabel(s: string): string {
  return ({ ready: '可用', draft: '草稿', archived: '已归档' }[s] ?? s) || '未设置';
}

function formatHandle(handle?: string): string {
  if (!handle) return '未设置 Handle';
  return handle.startsWith('@') ? handle : `@${handle}`;
}

function resetCharacterFilters() {
  searchQuery.value = '';
  statusFilter.value = 'all';
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>角色管理</h2>
      <el-button type="primary" @click="openCreate" :disabled="!projectStore.currentId">
        <el-icon><Plus /></el-icon>&nbsp;新建角色
      </el-button>
    </div>

    <el-alert
      v-if="!projectStore.currentId"
      type="warning"
      :closable="false"
      style="margin-bottom: 14px"
      title="尚未选择项目"
      description="角色归属于项目。请在右上角选择当前项目，或先到「项目管理」新建项目。"
    />
    <el-alert
      v-else
      type="info"
      :closable="false"
      style="margin-bottom: 14px"
      :title="`当前项目：${projectStore.current?.name ?? ''} · ${projectStore.currentTypeLabel}`"
      description="角色以可视化参考素材为核心：维护「多视角参考图」「表情图集」与「基础动作视频」，供导演台结合剧本精准生成一致视频。"
    />

    <section v-if="projectStore.currentId" class="character-directory">
      <div class="character-toolbar wb-card">
        <div class="character-toolbar-copy">
          <div class="character-eyebrow">CHARACTER VISUAL KIT</div>
          <h3>项目角色素材库</h3>
          <p>按角色名、Handle、表情或动作标签检索，点击角色管理多视角参考图、表情与基础动作。</p>
        </div>
        <div class="character-filters">
          <el-input
            v-model="searchQuery"
            clearable
            class="character-search"
            placeholder="搜索角色名、Handle、表情或动作"
            aria-label="搜索角色"
          />
          <el-select v-model="statusFilter" class="character-status-filter" aria-label="按角色状态筛选">
            <el-option label="全部状态" value="all" />
            <el-option label="可用" value="ready" />
            <el-option label="草稿" value="draft" />
            <el-option label="已归档" value="archived" />
          </el-select>
        </div>
      </div>

      <div class="character-stat-grid" aria-label="角色统计">
        <div class="character-stat-card">
          <span>项目角色</span>
          <strong>{{ roleStats.total }}</strong>
          <small>当前项目角色数（可用 {{ roleStats.ready }}）</small>
        </div>
        <div class="character-stat-card is-ready">
          <span>参考图齐备</span>
          <strong>{{ roleStats.enough }}</strong>
          <small>多角度 + 全身齐备，适合复杂动作镜头</small>
        </div>
        <div class="character-stat-card is-kit">
          <span>素材总计</span>
          <strong>{{ roleStats.totalViews }} / {{ roleStats.totalExprs }} / {{ roleStats.totalActs }}</strong>
          <small>多视角图 {{ roleStats.totalViews }} 张 · 表情 {{ roleStats.totalExprs }} 个 · 动作 {{ roleStats.totalActs }} 个</small>
        </div>
      </div>

      <div class="wb-card character-table-card">
        <div class="character-table-heading">
          <div>
            <strong>角色列表</strong>
            <span>显示 {{ filteredCharacters.length }} / {{ characters.length }} 个角色</span>
          </div>
          <el-button v-if="searchQuery || statusFilter !== 'all'" text @click="resetCharacterFilters">清除筛选</el-button>
        </div>

        <el-table
          v-if="filteredCharacters.length > 0 || loading"
          v-loading="loading"
          :data="filteredCharacters"
          @row-click="(row: Character) => openDetail(row)"
          style="cursor: pointer"
        >
          <el-table-column label="角色" min-width="190">
            <template #default="{ row }">
              <div class="character-avatar-row">
                <div class="character-avatar">
                  <img
                    v-if="row.kit_summary?.primary_storage_uri"
                    :src="mediaUrl(row.kit_summary.primary_storage_uri) ?? ''"
                    :alt="row.name"
                  />
                  <span v-else>{{ (row.name || '?').slice(0, 1) }}</span>
                </div>
                <div class="character-name-cell">
                  <strong>{{ row.name }}</strong>
                  <span>{{ formatHandle(row.handle) }}</span>
                </div>
              </div>
            </template>
          </el-table-column>

          <el-table-column label="多视角参考图" min-width="165">
            <template #default="{ row }">
              <div class="kit-metric-cell">
                <strong>{{ row.kit_summary?.view_count ?? 0 }} / {{ VIEW_SLOTS.length }} 张</strong>
                <el-tag size="small" :type="readinessTag(row.kit_summary?.readiness_level)">
                  {{ readinessLabel(row.kit_summary?.readiness_level) }}
                </el-tag>
              </div>
            </template>
          </el-table-column>

          <el-table-column label="表情" min-width="190">
            <template #default="{ row }">
              <div class="kit-tags-cell">
                <template v-if="row.kit_summary?.expression_labels?.length">
                  <el-tag
                    v-for="label in row.kit_summary.expression_labels.slice(0, 4)"
                    :key="label"
                    size="small"
                    effect="plain"
                  >{{ label }}</el-tag>
                  <span v-if="row.kit_summary.expression_labels.length > 4" class="kit-more">
                    +{{ row.kit_summary.expression_labels.length - 4 }}
                  </span>
                </template>
                <span v-else class="text-dim" style="font-size: 12px">未添加表情</span>
              </div>
            </template>
          </el-table-column>

          <el-table-column label="基础动作" min-width="190">
            <template #default="{ row }">
              <div class="kit-tags-cell">
                <template v-if="row.kit_summary?.action_labels?.length">
                  <el-tag
                    v-for="label in row.kit_summary.action_labels.slice(0, 4)"
                    :key="label"
                    size="small"
                    type="primary"
                    effect="plain"
                  >{{ label }}</el-tag>
                  <span v-if="row.kit_summary.action_labels.length > 4" class="kit-more">
                    +{{ row.kit_summary.action_labels.length - 4 }}
                  </span>
                </template>
                <span v-else class="text-dim" style="font-size: 12px">未添加动作</span>
              </div>
            </template>
          </el-table-column>

          <el-table-column label="状态" width="90">
            <template #default="{ row }">
              <el-tag size="small" :type="statusTag(row.status)">{{ statusLabel(row.status) }}</el-tag>
            </template>
          </el-table-column>

          <el-table-column label="操作" width="145" fixed="right">
            <template #default="{ row }">
              <el-button size="small" text type="primary" @click.stop="openDetail(row, 'views')">管理素材</el-button>
              <el-button size="small" text type="danger" @click.stop="removeCharacter(row)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>

        <div v-if="!loading && filteredCharacters.length === 0" class="character-empty">
          <strong>{{ characters.length ? '没有找到匹配的角色' : '当前项目还没有角色' }}</strong>
          <span>{{ characters.length ? '调整搜索词或状态筛选后再试。' : '新建角色并上传多视角图片、表情与动作素材后，即可在导演台直接引用生成视频。' }}</span>
          <el-button v-if="characters.length" text type="primary" @click="resetCharacterFilters">清除筛选条件</el-button>
          <el-button v-else type="primary" @click="openCreate">新建第一个角色</el-button>
        </div>
      </div>
    </section>
    <el-empty v-else description="选择一个项目后，角色素材库将按项目展示。" />

    <!-- 角色素材管理抽屉（去除了身份描述与版本信息，直达多视角图 / 表情 / 动作） -->
    <el-drawer v-model="detailVisible" :title="`角色素材管理：${detail?.character.name ?? ''}`" size="780">
      <template v-if="detail">
        <!-- 顶部精简信息栏：仅保留名称、Handle、状态与镜头引用计数 -->
        <div class="drawer-basic-bar">
          <el-input v-model="basicForm.name" size="small" placeholder="角色名称" style="width: 170px" />
          <el-input v-model="basicForm.handle" size="small" placeholder="@handle（可选）" style="width: 140px" />
          <el-select v-model="basicForm.status" size="small" style="width: 96px">
            <el-option label="可用" value="ready" />
            <el-option label="草稿" value="draft" />
            <el-option label="已归档" value="archived" />
          </el-select>
          <el-button size="small" type="primary" plain :loading="savingBasic" @click="saveBasicInfo">保存</el-button>
          <div style="flex: 1" />
          <span class="shot-ref-badge">被 {{ detail.shot_refs }} 个镜头引用</span>
        </div>

        <el-tabs v-model="activeTab">
          <!-- Tab 1: 多视角参考图 -->
          <el-tab-pane :label="`多视角参考图 (${detail.views.length})`" name="views">
            <div class="wb-card" style="margin-bottom: 12px; padding: 12px">
              <div class="kit-readiness">
                <el-tag size="small" :type="readinessTag(detail.readiness.level)">{{ readinessLabel(detail.readiness.level) }}</el-tag>
                <span>{{ detail.readiness.advice }}</span>
                <div style="flex: 1" />
                <el-button
                  size="small"
                  type="primary"
                  plain
                  :loading="kitBusy === 'auto-views'"
                  :disabled="!detail.views.some((v) => v.media_id)"
                  @click="autoCompleteViews"
                >
                  <el-icon><MagicStick /></el-icon>&nbsp;一键补齐缺失视角（AI 生图）
                </el-button>
              </div>
              <div class="kit-checklist">
                <span :class="detail.readiness.view_count >= 5 ? 'ok' : 'miss'">
                  多视角图 {{ detail.readiness.view_count }} 张{{ detail.readiness.view_count >= 5 ? ' ✓' : '（建议 ≥5）' }}
                </span>
                <span :class="detail.readiness.has_multi_angle ? 'ok' : 'miss'">
                  多角度 {{ detail.readiness.has_multi_angle ? '✓' : '✗（缺 45°/侧面）' }}
                </span>
                <span :class="detail.readiness.has_full_body ? 'ok' : 'miss'">
                  全身图 {{ detail.readiness.has_full_body ? '✓' : '✗（动作镜头需要）' }}
                </span>
                <span :class="detail.readiness.expression_count ? 'ok' : 'miss'">
                  表情 {{ detail.readiness.expression_count }} 个
                </span>
                <span :class="detail.readiness.action_count ? 'ok' : 'miss'">
                  动作 {{ detail.readiness.action_count }} 个
                </span>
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
                  <div class="view-preview-wrap">
                    <MediaPreview
                      :storage-uri="mediaOf(viewsByType[slot.key]!.media_id!)?.storage_uri"
                      media-type="image"
                      width="100%"
                      height="120px"
                    />
                    <div v-if="viewsByType[slot.key]?.status === 'generating'" class="view-regen-mask">
                      <el-icon class="is-loading" :size="18"><Loading /></el-icon>
                      <span>重新生成中…</span>
                    </div>
                  </div>
                  <div v-if="viewsByType[slot.key]?.status === 'failed'" class="view-inline-err">
                    上次重生成失败：{{ viewsByType[slot.key]?.error ?? '未知错误' }}
                  </div>
                  <div class="kit-tile-foot">
                    <el-button
                      size="small"
                      text
                      type="primary"
                      :disabled="viewsByType[slot.key]?.status === 'generating'"
                      @click="openRegenView(slot)"
                    >调整重生成</el-button>
                    <el-upload :show-file-list="false" accept="image/*" :before-upload="(f: File) => uploadView(slot.key, f)">
                      <el-button size="small" text>替换</el-button>
                    </el-upload>
                    <el-button v-if="!viewsByType[slot.key]!.is_primary" size="small" text @click="setPrimaryView(viewsByType[slot.key]!)">
                      主图
                    </el-button>
                    <el-button size="small" text type="danger" @click="removeView(viewsByType[slot.key]!)">删</el-button>
                  </div>
                </template>

                <template v-else-if="viewsByType[slot.key]?.status === 'generating'">
                  <div class="kit-tile slot-empty" style="min-height: 120px">
                    <el-icon class="is-loading" :size="18"><Loading /></el-icon>
                    <div style="margin-top: 6px">AI 正在生成…</div>
                    <div style="margin-top: 2px; font-size: 11px">以主参考图为锚点派生</div>
                  </div>
                  <div class="kit-tile-foot"><span class="name">排队 / 生成中</span></div>
                </template>

                <template v-else-if="viewsByType[slot.key]?.status === 'failed'">
                  <div class="kit-tile slot-empty" style="min-height: 120px; color: var(--wb-danger)">
                    <div>生成失败</div>
                    <div style="margin-top: 4px; font-size: 11px">{{ viewsByType[slot.key]?.error ?? '未知错误' }}</div>
                  </div>
                  <div class="kit-tile-foot">
                    <el-button size="small" text type="primary" @click="openRegenView(slot)">调整重生成</el-button>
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
                      size="small"
                      type="primary"
                      plain
                      :loading="kitBusy === `view:${slot.key}`"
                      @click="openRegenView(slot)"
                    >AI 生成</el-button>
                  </div>
                </template>
              </div>
            </div>

            <div style="font-size: 11.5px; color: var(--wb-text-faint); margin-top: 10px">
              导演台生成分镜图与镜头视频时，会自动按优先级（正面头像 → 全身 → 左右 45° → 侧面 → 半身）注入角色多视角参考图，保持人物外观与画风一致。
            </div>
          </el-tab-pane>

          <!-- Tab 2: 表情（仅针对主图脸部生成，支持手动从多视角图截取脸部主图 + 表情参考图 + 详细提示词设计） -->
          <el-tab-pane :label="`表情 (${detail.expressions.length})`" name="expressions">
            <ExpressionStudioPanel
              :character="detail.character"
              :views="detail.views"
              :expressions="detail.expressions"
              :media-map="mediaMap"
              :image-models="imageModels"
              :default-model-id="projectStore.bindingOf('image_gen')"
              @refresh="refreshDetail"
            />
          </el-tab-pane>

          <!-- Tab 3: 基础动作（自由组合角色多视角照片 + 表情图片生成动作视频，支持调整重生成） -->
          <el-tab-pane :label="`动作 (${detail.actions.length})`" name="actions">
            <ActionStudioPanel
              :character="detail.character"
              :views="detail.views"
              :expressions="detail.expressions"
              :actions="detail.actions"
              :media-map="mediaMap"
              :video-models="videoModels"
              :image-models="imageModels"
              :default-video-model-id="projectStore.bindingOf('video_gen')"
              :default-image-model-id="projectStore.bindingOf('image_gen')"
              @refresh="refreshDetail"
              @go-tab="(tab) => (activeTab = tab)"
            />
          </el-tab-pane>

          <!-- Tab 4: 造型 Look -->
          <el-tab-pane :label="`造型 Look (${detail.looks.length})`" name="looks">
            <el-button type="primary" size="small" style="margin-bottom: 10px" @click="lookDialog = true">
              <el-icon><Plus /></el-icon>&nbsp;添加造型
            </el-button>
            <el-table :data="detail.looks" size="small">
              <el-table-column prop="name" label="造型" width="120" />
              <el-table-column prop="hair" label="发型" min-width="110" />
              <el-table-column prop="makeup" label="妆容" min-width="90" />
              <el-table-column prop="accessories" label="配饰" min-width="140" />
              <el-table-column prop="valid_story_range" label="剧情区间" width="110" />
              <el-table-column label="操作" width="80">
                <template #default="{ row }">
                  <el-button size="small" text type="danger" @click="removeLook(row)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <!-- Tab 5: 声音 Voice -->
          <el-tab-pane :label="`声音 Voice (${detail.voices.length})`" name="voices">
            <el-button type="primary" size="small" style="margin-bottom: 10px" @click="voiceDialog = true">
              <el-icon><Plus /></el-icon>&nbsp;添加声音档案
            </el-button>
            <el-table :data="detail.voices" size="small">
              <el-table-column prop="language" label="语言" width="90" />
              <el-table-column prop="style_notes" label="音色说明" min-width="260" />
              <el-table-column label="授权" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.consent_id ? 'success' : 'warning'">{{ row.consent_id ? '已授权' : '未登记' }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="操作" width="80">
                <template #default="{ row }">
                  <el-button size="small" text type="danger" @click="removeVoice(row)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>
        </el-tabs>
      </template>
    </el-drawer>

    <!-- 新建角色弹窗：支持大段文字描述 / 多参考图生图 / 选模型 / 多次生成选主图 / 创建后按主图派生多视角 -->
    <CharacterCreateDialog
      v-model:visible="createDialog"
      :project-id="projectStore.currentId"
      :image-models="imageModels"
      :default-model-id="projectStore.bindingOf('image_gen')"
      @created="onCharacterCreated"
    />

    <!-- 单视角调整与重新生成弹窗 -->
    <RegenerateViewDialog
      v-if="detail"
      v-model:visible="regenDialog"
      :character-id="detail.character.id"
      :character-name="detail.character.name"
      :view-type="regenSlot.key"
      :view-label="regenSlot.label"
      :current-view="viewsByType[regenSlot.key]"
      :current-storage-uri="viewsByType[regenSlot.key]?.media_id ? mediaOf(viewsByType[regenSlot.key]!.media_id!)?.storage_uri : undefined"
      :primary-storage-uri="primaryViewMedia?.storage_uri"
      :image-models="imageModels"
      :default-model-id="projectStore.bindingOf('image_gen')"
      @submitted="onRegenSubmitted"
    />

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
        <el-form-item label="音色说明">
          <el-input v-model="voiceForm.style_notes" type="textarea" :rows="3" placeholder="音色、语速、情绪范围；克隆声音需登记授权" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="voiceDialog = false">取消</el-button>
        <el-button type="primary" @click="addVoice">添加</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.character-directory { display: flex; flex-direction: column; gap: 14px; container: role-directory / inline-size; }
.character-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 18px 20px;
}
.character-toolbar-copy { min-width: 220px; }
.character-eyebrow {
  color: var(--wb-accent);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: .16em;
}
.character-toolbar-copy h3 { margin: 5px 0 4px; color: var(--wb-text-strong); font-size: 16px; }
.character-toolbar-copy p { margin: 0; color: var(--wb-text-dim); font-size: 12px; }
.character-filters { display: flex; width: min(480px, 52%); gap: 10px; }
.character-search { flex: 1; min-width: 180px; }
.character-status-filter { width: 132px; flex: 0 0 auto; }
.character-stat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.character-stat-card {
  display: flex;
  min-height: 96px;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  padding: 14px 18px;
  border: 1px solid var(--wb-border);
  border-radius: var(--wb-radius);
  background: var(--wb-card-bg);
  box-shadow: var(--wb-card-inset);
}
.character-stat-card > span { color: var(--wb-text-dim); font-size: 12px; }
.character-stat-card strong { color: var(--wb-text-strong); font-size: 24px; line-height: 1.1; font-variant-numeric: tabular-nums; }
.character-stat-card small { color: var(--wb-text-faint); font-size: 11px; }
.character-stat-card.is-ready strong { color: var(--wb-success); }
.character-stat-card.is-kit strong { color: var(--wb-accent); font-size: 20px; }
.character-table-card { padding: 0 16px 12px; }
.character-table-heading { display: flex; min-height: 54px; align-items: center; justify-content: space-between; gap: 12px; }
.character-table-heading > div { display: flex; align-items: baseline; gap: 10px; }
.character-table-heading strong { color: var(--wb-text-strong); font-size: 13px; }
.character-table-heading span { color: var(--wb-text-dim); font-size: 11px; }
.character-avatar-row { display: flex; align-items: center; gap: 10px; }
.character-avatar {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  overflow: hidden;
  background: var(--wb-grad-soft);
  border: 1px solid var(--wb-border);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--wb-accent);
  font-weight: 700;
  font-size: 15px;
}
.character-avatar img { width: 100%; height: 100%; object-fit: cover; }
.character-name-cell { display: flex; flex-direction: column; gap: 2px; }
.character-name-cell strong { color: var(--wb-text-strong); font-size: 13px; }
.character-name-cell span { color: var(--wb-text-dim); font-size: 11px; }
.kit-metric-cell { display: flex; align-items: center; gap: 8px; }
.kit-metric-cell strong { font-size: 12.5px; color: var(--wb-text); font-variant-numeric: tabular-nums; }
.kit-tags-cell { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.kit-more { font-size: 11px; color: var(--wb-text-dim); margin-left: 2px; }
.drawer-basic-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 12px;
  margin-bottom: 12px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
}
.shot-ref-badge { font-size: 12px; color: var(--wb-text-dim); }
.view-preview-wrap { position: relative; border-radius: 8px; overflow: hidden; }
.view-regen-mask {
  position: absolute;
  inset: 0;
  background: rgba(11, 14, 20, 0.72);
  color: #fff;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
}
.view-inline-err {
  font-size: 11px;
  color: var(--wb-danger);
  line-height: 1.35;
}
.character-empty { display: flex; min-height: 180px; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center; }
.character-empty strong { color: var(--wb-text); font-size: 14px; }
.character-empty span { max-width: 400px; color: var(--wb-text-dim); font-size: 12px; line-height: 1.6; }
@media (max-width: 720px) {
  .character-toolbar { align-items: stretch; flex-direction: column; gap: 14px; padding: 16px; }
  .character-filters { width: 100%; }
  .character-stat-card { padding: 12px; }
  .character-stat-card small { line-height: 1.35; }
  .character-table-card { padding: 0 10px 10px; }
}
@container role-directory (max-width: 430px) {
  .character-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .character-stat-card:first-child { grid-column: 1 / -1; }
  .character-filters { flex-direction: column; }
  .character-search, .character-status-filter { width: 100%; min-width: 0; }
  .character-table-heading > div { align-items: flex-start; flex-direction: column; gap: 2px; }
}
</style>
