<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, mediaUrl, uploadFile } from '@/api/client';
import type { Character, CharacterViewType, ModelConfig } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';
import { fileKey as fileKeyOf, isDuplicateFile } from '@/utils/fileDedup';

const props = defineProps<{
  visible: boolean;
  projectId: string;
  imageModels: ModelConfig[];
  defaultModelId?: string;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'created', payload: { character: Character; autoViewCount: number }): void;
}>();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

interface RefImageItem {
  key: string;
  name: string;
  localUrl: string;
  raw: File;
  mediaId?: string;
  storageUri?: string;
  uploading?: boolean;
}

interface CandidateItem {
  id: string;
  media_id?: string;
  storage_uri?: string | null;
  source: 'ai_generated' | 'upload';
  model_name?: string;
  prompt?: string;
  seed?: number;
  used_references?: number;
  status: 'generating' | 'ready' | 'failed';
  error?: string;
  task_id?: string;
}

const SIZE_PRESETS = [
  { label: '1:1 方图 (1024×1024)', width: 1024, height: 1024 },
  { label: '3:4 竖版肖像 (1024×1360)', width: 1024, height: 1360 },
  { label: '2:3 竖版全身 (1024×1536)', width: 1024, height: 1536 },
  { label: '16:9 横版 (1536×864)', width: 1536, height: 864 },
];

const MULTI_VIEW_TARGETS: Array<{ key: CharacterViewType; label: string }> = [
  { key: 'front_half_body', label: '正面半身' },
  { key: 'three_quarter_left', label: '左侧 45°' },
  { key: 'three_quarter_right', label: '右侧 45°' },
  { key: 'profile', label: '侧面' },
  { key: 'full_body', label: '全身' },
  { key: 'back', label: '背面' },
];

const form = reactive({
  name: '',
  handle: '',
  model_id: '',
  prompt: '',
  negative_prompt: '',
  size_idx: 0,
  batch_count: 1,
  auto_views: true,
  target_views: ['front_half_body', 'three_quarter_left', 'three_quarter_right', 'profile', 'full_body'] as CharacterViewType[],
});

const showNegative = ref(false);
const refImages = ref<RefImageItem[]>([]);
const candidates = ref<CandidateItem[]>([]);
const selectedCandidateId = ref('');
const generatingCount = ref(0);
const creating = ref(false);

const selectedModel = computed(() => props.imageModels.find((m) => m.id === form.model_id));
const selectedCandidate = computed(() =>
  candidates.value.find((c) => c.id === selectedCandidateId.value && c.status === 'ready' && c.media_id),
);
const readyCandidates = computed(() => candidates.value.filter((c) => c.status === 'ready' && c.media_id));
const isGenerating = computed(() => generatingCount.value > 0);

function pickDefaultModelId(): string {
  if (props.defaultModelId && props.imageModels.some((m) => m.id === props.defaultModelId)) {
    return props.defaultModelId;
  }
  const realDefault = props.imageModels.find((m) => m.is_default && m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  const firstReal = props.imageModels.find((m) => m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  return realDefault?.id ?? firstReal?.id ?? props.imageModels[0]?.id ?? '';
}

function resetState() {
  refImages.value.forEach((f) => URL.revokeObjectURL(f.localUrl));
  refImages.value = [];
  candidates.value = [];
  selectedCandidateId.value = '';
  generatingCount.value = 0;
  creating.value = false;
  showNegative.value = false;
  Object.assign(form, {
    name: '',
    handle: '',
    model_id: pickDefaultModelId(),
    prompt: '',
    negative_prompt: '',
    size_idx: 0,
    batch_count: 1,
    auto_views: true,
    target_views: ['front_half_body', 'three_quarter_left', 'three_quarter_right', 'profile', 'full_body'] as CharacterViewType[],
  });
}

watch(
  () => props.visible,
  (open) => {
    if (open) resetState();
  },
);

watch(
  () => props.imageModels,
  () => {
    if (props.visible && !form.model_id) {
      form.model_id = pickDefaultModelId();
    }
  },
);

async function onRefFileChange(file: { raw?: File }) {
  const raw = file.raw;
  if (!raw) return;
  if (refImages.value.length >= 9) {
    ElMessage.warning('最多上传 9 张参考图');
    return;
  }
  const key = fileKeyOf(raw);
  if (isDuplicateFile(refImages.value, raw)) return;

  const item: RefImageItem = reactive({
    key,
    name: raw.name,
    localUrl: URL.createObjectURL(raw),
    raw,
    uploading: true,
  });
  refImages.value.push(item);

  try {
    const uploaded = await uploadFile(raw);
    item.mediaId = uploaded.id;
    // storage_uri 兼容：/media/xxx -> media/xxx
    item.storageUri = uploaded.url?.replace(/^\/media\//, 'media/');
  } catch (e) {
    ElMessage.error(`参考图「${raw.name}」上传失败：${(e as Error).message}`);
    removeRefImage(key);
  } finally {
    item.uploading = false;
  }
}

function removeRefImage(key: string) {
  const hit = refImages.value.find((f) => f.key === key);
  if (hit) URL.revokeObjectURL(hit.localUrl);
  refImages.value = refImages.value.filter((f) => f.key !== key);
}

/** 把已上传的参考图直接加入候选区并选为角色主图 */
function useRefAsMain(item: RefImageItem) {
  if (!item.mediaId) {
    ElMessage.warning('图片正在上传中，请稍候');
    return;
  }
  const existed = candidates.value.find((c) => c.media_id === item.mediaId);
  if (existed) {
    selectedCandidateId.value = existed.id;
    return;
  }
  const cand: CandidateItem = {
    id: `upload_${item.mediaId}`,
    media_id: item.mediaId,
    storage_uri: item.storageUri,
    source: 'upload',
    model_name: `上传原图 · ${item.name}`,
    status: 'ready',
  };
  candidates.value.push(cand);
  selectedCandidateId.value = cand.id;
  ElMessage.success('已将该参考图选为角色主图');
}

async function waitTask(taskId: string): Promise<{ status: string; result?: Record<string, unknown>; error?: { message?: string } }> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const t = await api.get<{ status: string; result?: Record<string, unknown>; error?: { message?: string } }>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) return t;
  }
  throw new Error('生图任务超时');
}

/** 点击生成主图候选：可反复点击多次，所有结果累加到右侧候选画廊供挑选 */
async function generateMainCandidates() {
  const promptText = form.prompt.trim();
  const readyRefIds = refImages.value.map((r) => r.mediaId).filter((id): id is string => Boolean(id));
  if (refImages.value.some((r) => r.uploading)) {
    ElMessage.warning('部分参考图正在上传中，请稍候片刻再生成');
    return;
  }
  if (!promptText && !readyRefIds.length) {
    ElMessage.warning('请输入角色文字描述，或先上传至少一张参考图');
    return;
  }
  if (!form.model_id && props.imageModels.length === 0) {
    ElMessage.error('当前没有可用的生图模型，请先在「模型管理」中配置图片生成模型');
    return;
  }

  const size = SIZE_PRESETS[form.size_idx] ?? SIZE_PRESETS[0];
  try {
    const res = await api.post<{
      task_ids: string[];
      model: { id: string; display_name: string };
      reference_count: number;
    }>('/characters/preview-image', {
      project_id: props.projectId || undefined,
      name: form.name.trim() || '新角色',
      prompt: promptText,
      negative_prompt: form.negative_prompt.trim() || undefined,
      model_id: form.model_id || undefined,
      reference_media_ids: readyRefIds,
      width: size.width,
      height: size.height,
      count: form.batch_count,
    });

    const placeholders: CandidateItem[] = res.task_ids.map((tid) =>
      reactive<CandidateItem>({
        id: `cand_${tid}`,
        task_id: tid,
        source: 'ai_generated',
        model_name: res.model.display_name,
        prompt: promptText,
        used_references: res.reference_count,
        status: 'generating',
      }),
    );
    candidates.value.push(...placeholders);
    generatingCount.value += placeholders.length;

    // 并行等待本批全部候选完成（不阻塞用户继续调整文字或再次点击生成）
    void Promise.all(
      placeholders.map(async (item) => {
        try {
          const task = await waitTask(item.task_id!);
          if (task.status !== 'Succeeded') {
            item.status = 'failed';
            item.error = task.error?.message ?? '生图失败';
            return;
          }
          const r = (task.result ?? {}) as { media_id?: string; storage_uri?: string; seed?: number };
          item.media_id = r.media_id;
          item.storage_uri = r.storage_uri ?? null;
          item.seed = r.seed;
          item.status = 'ready';
          // 尚未选定主图时自动选中第一张成功的候选
          if (!selectedCandidateId.value && item.media_id) {
            selectedCandidateId.value = item.id;
          }
        } catch (err) {
          item.status = 'failed';
          item.error = (err as Error).message;
        } finally {
          generatingCount.value = Math.max(0, generatingCount.value - 1);
        }
      }),
    );
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function removeCandidate(id: string) {
  candidates.value = candidates.value.filter((c) => c.id !== id);
  if (selectedCandidateId.value === id) {
    selectedCandidateId.value = readyCandidates.value[0]?.id ?? '';
  }
}

/** 创建角色：将选中的主图写入 front_portrait(is_primary=true)，并据此自动派生多视角参考图 */
async function confirmCreate() {
  if (!form.name.trim()) {
    ElMessage.warning('请填写角色名称');
    return;
  }
  const chosen = selectedCandidate.value;
  if (!chosen?.media_id && form.auto_views && (form.prompt.trim() || refImages.value.length)) {
    ElMessage.warning('请先点击「生成角色主图」并选择一张满意的主图（或将某张上传参考图选为主图）');
    return;
  }

  creating.value = true;
  try {
    const created = await api.post<Character>('/characters', {
      project_id: props.projectId || null,
      name: form.name.trim(),
      handle: form.handle.trim() || undefined,
      status: chosen?.media_id ? 'ready' : 'draft',
    });

    let autoViewCount = 0;
    if (chosen?.media_id) {
      await api.post(`/characters/${created.id}/views`, {
        view_type: 'front_portrait',
        media_id: chosen.media_id,
        label: '正面头像（角色主图）',
        note: chosen.prompt || form.prompt.trim() || undefined,
        source: chosen.source,
        model_id: form.model_id || null,
        is_primary: true,
      });

      if (form.auto_views && form.target_views.length > 0) {
        try {
          const auto = await api.post<{ count: number }>(`/characters/${created.id}/views/auto-complete`, {
            view_types: form.target_views,
            model_id: form.model_id || undefined,
            anchor_media_id: chosen.media_id,
          });
          autoViewCount = auto.count;
        } catch (err) {
          ElMessage.warning(`角色已创建并保存主图，但多视角自动派生未能启动：${(err as Error).message}`);
        }
      }
    }

    if (autoViewCount > 0) {
      ElMessage.success(`角色「${created.name}」已创建，正在根据主图生成 ${autoViewCount} 个视角图`);
    } else {
      ElMessage.success(`角色「${created.name}」已创建`);
    }

    dialogVisible.value = false;
    emit('created', { character: created, autoViewCount });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    creating.value = false;
  }
}
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    title="新建角色 · 主图创作与多视角生成"
    width="980px"
    top="4vh"
    :close-on-click-modal="!isGenerating && !creating"
    destroy-on-close
  >
    <div class="create-studio">
      <!-- ==================== 左栏：描述 + 参考图 + 模型与生图控制 ==================== -->
      <div class="studio-left">
        <div class="row-2">
          <div class="field">
            <label class="field-label required">角色名称</label>
            <el-input v-model="form.name" placeholder="例如：林晓 / 奶龙 / 机甲少女" />
          </div>
          <div class="field">
            <label class="field-label">Handle（可选）</label>
            <el-input v-model="form.handle" placeholder="例如：@linxiao" />
          </div>
        </div>

        <div class="row-2">
          <div class="field">
            <label class="field-label">生图模型</label>
            <el-select v-model="form.model_id" style="width: 100%" placeholder="选择图片生成模型" filterable>
              <el-option
                v-for="m in imageModels"
                :key="m.id"
                :label="m.display_name"
                :value="m.id"
              >
                <div style="display: flex; justify-content: space-between; gap: 10px">
                  <span>{{ m.display_name }}</span>
                  <span style="font-size: 11px; color: var(--wb-text-faint)">
                    参考图 ≤ {{ m.limits?.max_input_images ?? 1 }}
                  </span>
                </div>
              </el-option>
            </el-select>
          </div>
          <div class="field">
            <label class="field-label">画面比例 / 单次张数</label>
            <div style="display: flex; gap: 8px">
              <el-select v-model="form.size_idx" style="flex: 1">
                <el-option v-for="(s, idx) in SIZE_PRESETS" :key="s.label" :label="s.label" :value="idx" />
              </el-select>
              <el-select v-model="form.batch_count" style="width: 82px">
                <el-option :value="1" label="1 张" />
                <el-option :value="2" label="2 张" />
                <el-option :value="4" label="4 张" />
              </el-select>
            </div>
          </div>
        </div>

        <div class="field">
          <div class="field-head">
            <label class="field-label">角色外观与画风描述（支持大段详细描述）</label>
            <el-button link size="small" type="primary" @click="showNegative = !showNegative">
              {{ showNegative ? '收起负面提示词' : '+ 负面提示词' }}
            </el-button>
          </div>
          <el-input
            v-model="form.prompt"
            type="textarea"
            :rows="6"
            maxlength="4000"
            show-word-limit
            resize="vertical"
            placeholder="详细描述角色形象：年龄气质、五官发型、服装材质与配色、配饰道具、体型特征、艺术画风（如 3D 盲盒质感 / 写实电影 / 日系赛璐璐）、构图与光影背景…&#10;支持纯文字直接生成，也支持结合下方多张参考图共同生成。"
          />
          <el-input
            v-if="showNegative"
            v-model="form.negative_prompt"
            size="small"
            style="margin-top: 8px"
            placeholder="负面提示词（不想出现的元素，如：模糊、多余手指、水印、文字、杂乱背景）"
          />
        </div>

        <div class="field">
          <div class="field-head">
            <label class="field-label">上传参考图（可选，支持多张不同类型参考图结合文字生图）</label>
            <span class="field-sub">
              已上传 {{ refImages.length }} / 9 张
              <template v-if="selectedModel?.limits?.max_input_images">
                （当前模型单次参考上限 {{ selectedModel.limits.max_input_images }} 张）
              </template>
            </span>
          </div>

          <el-upload
            :show-file-list="false"
            accept="image/*"
            :multiple="true"
            :auto-upload="false"
            :on-change="onRefFileChange"
            drag
            class="compact-upload"
          >
            <div class="upload-copy">
              <el-icon><Upload /></el-icon>
              <span>拖拽多张参考图（人物脸型 / 服装 / 画风 / 配色）到此处，或 <b>点击选择</b></span>
            </div>
          </el-upload>

          <div v-if="refImages.length" class="ref-strip">
            <div v-for="r in refImages" :key="r.key" class="ref-thumb-card">
              <div class="ref-thumb-img">
                <img :src="r.localUrl" :alt="r.name" />
                <div v-if="r.uploading" class="ref-overlay">上传中…</div>
              </div>
              <div class="ref-thumb-actions">
                <el-button size="small" link type="primary" :disabled="r.uploading" @click="useRefAsMain(r)">选为主图</el-button>
              </div>
              <button type="button" class="wb-file-remove" title="移除" @click="removeRefImage(r.key)">×</button>
            </div>
          </div>
        </div>

        <div class="gen-bar">
          <el-button
            type="primary"
            :loading="isGenerating"
            @click="generateMainCandidates"
          >
            <el-icon><MagicStick /></el-icon>&nbsp;
            {{ candidates.length ? `再次生成 ${form.batch_count} 张（叠加对比）` : `生成角色主图（${form.batch_count} 张）` }}
          </el-button>
          <span class="gen-hint">
            {{ refImages.length ? `将结合 ${refImages.length} 张参考图与文字描述图生图` : '将根据文字描述直接文生图' }}
          </span>
        </div>
      </div>

      <!-- ==================== 右栏：主图候选画廊 + 多视角派生配置 ==================== -->
      <div class="studio-right">
        <div class="gallery-head">
          <div>
            <strong>主图候选画廊</strong>
            <span class="field-sub">（共 {{ candidates.length }} 张 · 点击选中满意的一张作为角色主图）</span>
          </div>
          <el-tag v-if="selectedCandidate" size="small" type="success">已选定主图</el-tag>
          <el-tag v-else size="small" type="info">待选主图</el-tag>
        </div>

        <div v-if="candidates.length === 0" class="gallery-empty">
          <el-icon :size="28" style="color: var(--wb-text-faint)"><Picture /></el-icon>
          <div class="gallery-empty-title">还没有主图候选</div>
          <div class="gallery-empty-sub">
            在左侧填写详细文字描述（可搭配多张参考图），点击「生成角色主图」；可反复调整提示词并生成多次，直到挑出最满意的一张作为角色主图。
          </div>
        </div>

        <div v-else class="candidate-grid">
          <div
            v-for="(c, idx) in candidates"
            :key="c.id"
            class="candidate-card"
            :class="{
              selected: c.id === selectedCandidateId && c.status === 'ready',
              failed: c.status === 'failed',
            }"
            @click="c.status === 'ready' && c.media_id && (selectedCandidateId = c.id)"
          >
            <div class="candidate-top">
              <span class="cand-index">#{{ idx + 1 }}</span>
              <el-tag v-if="c.id === selectedCandidateId && c.status === 'ready'" size="small" type="success">角色主图 ★</el-tag>
              <el-tag v-else-if="c.status === 'generating'" size="small" type="warning">生成中</el-tag>
              <el-tag v-else-if="c.status === 'failed'" size="small" type="danger">失败</el-tag>
              <el-tag v-else size="small" effect="plain">{{ c.source === 'upload' ? '上传' : 'AI' }}</el-tag>
              <div style="flex: 1" />
              <el-button size="small" link type="danger" @click.stop="removeCandidate(c.id)">删</el-button>
            </div>

            <div v-if="c.status === 'ready' && c.storage_uri" class="candidate-img" @click.stop>
              <MediaPreview :storage-uri="c.storage_uri" media-type="image" width="100%" height="156px" />
            </div>
            <div v-else-if="c.status === 'generating'" class="candidate-placeholder">
              <el-icon class="is-loading" :size="20"><Loading /></el-icon>
              <span>正在调用 {{ c.model_name }} 生图…</span>
            </div>
            <div v-else class="candidate-placeholder error">
              <span>生成失败</span>
              <small>{{ c.error || '请检查模型配置或提示词后重试' }}</small>
            </div>

            <div class="candidate-foot">
              <span class="cand-meta" :title="c.model_name">{{ c.model_name }}</span>
              <el-button
                v-if="c.status === 'ready' && c.media_id"
                size="small"
                :type="c.id === selectedCandidateId ? 'success' : 'primary'"
                :plain="c.id !== selectedCandidateId"
                @click.stop="selectedCandidateId = c.id"
              >
                {{ c.id === selectedCandidateId ? '已选为主图' : '选为主图' }}
              </el-button>
            </div>
          </div>
        </div>

        <!-- 多视角派生配置 -->
        <div class="multiview-box">
          <div class="multiview-head">
            <el-checkbox v-model="form.auto_views">
              <strong>创建角色后，根据所选主图自动生成多视角图片</strong>
            </el-checkbox>
          </div>
          <div v-if="form.auto_views" class="multiview-checks">
            <el-checkbox-group v-model="form.target_views" size="small">
              <el-checkbox v-for="v in MULTI_VIEW_TARGETS" :key="v.key" :value="v.key">{{ v.label }}</el-checkbox>
            </el-checkbox-group>
            <div class="field-sub" style="margin-top: 6px">
              将以选中的主图作为唯一人物锚点并沿用所选生图模型派生多视角；创建后任意单个视角均可单独调整提示词/模型重新生成。
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="dialog-footer">
        <div class="footer-selected">
          <template v-if="selectedCandidate?.storage_uri">
            <img :src="mediaUrl(selectedCandidate.storage_uri) ?? ''" class="footer-thumb" />
            <span>已选定主图，点击右侧按钮将创建角色{{ form.auto_views && form.target_views.length ? `并自动派生 ${form.target_views.length} 个视角` : '' }}</span>
          </template>
          <span v-else class="field-sub">可先生成或选择一张主图，也可直接创建空角色稍后再补图</span>
        </div>
        <div style="display: flex; gap: 10px">
          <el-button :disabled="creating" @click="dialogVisible = false">取消</el-button>
          <el-button type="primary" :loading="creating" :disabled="isGenerating" @click="confirmCreate">
            {{ selectedCandidate && form.auto_views && form.target_views.length ? '创建角色并生成多视角' : '创建角色' }}
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.create-studio {
  display: grid;
  grid-template-columns: 1.08fr 1fr;
  gap: 18px;
  max-height: 70vh;
}
@media (max-width: 900px) {
  .create-studio {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }
}
.studio-left,
.studio-right {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  overflow-y: auto;
  padding-right: 4px;
}
.studio-right {
  border-left: 1px solid var(--wb-border);
  padding-left: 18px;
}
.row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.field-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wb-text);
}
.field-label.required::before {
  content: '* ';
  color: var(--wb-danger);
}
.field-sub {
  font-size: 11.5px;
  color: var(--wb-text-dim);
}
.compact-upload :deep(.el-upload-dragger) {
  padding: 12px 10px;
  background: var(--wb-panel-2);
  border-color: var(--wb-border-strong);
}
.upload-copy {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
  color: var(--wb-text-dim);
}
.upload-copy b {
  color: var(--wb-accent);
}
.ref-strip {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.ref-thumb-card {
  position: relative;
  width: 82px;
  border: 1px solid var(--wb-border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--wb-panel-2);
}
.ref-thumb-img {
  position: relative;
  width: 100%;
  height: 62px;
  overflow: hidden;
}
.ref-thumb-img img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.ref-overlay {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.58);
  color: #fff;
  font-size: 11px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ref-thumb-actions {
  display: flex;
  justify-content: center;
  padding: 2px 0;
}
.gen-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.gen-hint {
  font-size: 12px;
  color: var(--wb-text-dim);
}
.gallery-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.gallery-head strong {
  font-size: 13.5px;
  color: var(--wb-text-strong);
}
.gallery-empty {
  flex: 1;
  min-height: 240px;
  border: 1px dashed var(--wb-border-strong);
  border-radius: 12px;
  background: var(--wb-panel-2);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
}
.gallery-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--wb-text);
}
.gallery-empty-sub {
  font-size: 12px;
  color: var(--wb-text-dim);
  line-height: 1.6;
  max-width: 340px;
}
.candidate-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  align-content: start;
  flex: 1;
}
.candidate-card {
  border: 1px solid var(--wb-border);
  border-radius: 10px;
  background: var(--wb-panel-2);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.candidate-card:hover {
  border-color: var(--wb-border-strong);
}
.candidate-card.selected {
  border-color: var(--wb-success);
  box-shadow: 0 0 0 1px var(--wb-success) inset;
  background: color-mix(in srgb, var(--wb-success) 7%, var(--wb-panel-2));
}
.candidate-card.failed {
  border-color: var(--wb-danger);
}
.candidate-top {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cand-index {
  font-size: 11px;
  font-weight: 700;
  color: var(--wb-text-dim);
}
.candidate-placeholder {
  height: 156px;
  border-radius: 8px;
  background: var(--wb-panel-3);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
  color: var(--wb-text-dim);
  padding: 10px;
  text-align: center;
}
.candidate-placeholder.error {
  color: var(--wb-danger);
}
.candidate-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.cand-meta {
  font-size: 11px;
  color: var(--wb-text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.multiview-box {
  border: 1px solid var(--wb-border);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--wb-panel-2);
}
.multiview-checks {
  margin-top: 8px;
  padding-left: 22px;
}
.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.footer-selected {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--wb-text);
}
.footer-thumb {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  object-fit: cover;
  border: 1px solid var(--wb-success);
}
</style>
