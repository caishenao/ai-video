<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, mediaUrl, uploadFile } from '@/api/client';
import type { Character, CharacterAction, CharacterExpression, CharacterView, ModelConfig } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';

const props = defineProps<{
  character: Character;
  views: CharacterView[];
  expressions: CharacterExpression[];
  actions: CharacterAction[];
  mediaMap: Record<string, { storage_uri: string; media_type: string }>;
  videoModels: ModelConfig[];
  imageModels: ModelConfig[];
  defaultVideoModelId?: string;
  defaultImageModelId?: string;
}>();

const emit = defineEmits<{
  (e: 'refresh'): void;
  (e: 'go-tab', tab: 'views' | 'expressions'): void;
}>();

const VIEW_LABELS: Record<string, string> = {
  front_portrait: '正面头像',
  front_half_body: '正面半身',
  three_quarter_left: '左侧 45°',
  three_quarter_right: '右侧 45°',
  profile: '侧面',
  full_body: '全身',
  back: '背面',
  custom: '自定义',
};

const ACTION_PRESETS: Array<{ label: string; template: string }> = [
  { label: '走路', template: '角色自然迈步向前行走，双臂随步伐自然摆动，身体重心平稳，脚步节奏流畅' },
  { label: '转身', template: '角色从正面缓慢转体至侧面再回望镜头，衣摆与头发随惯性自然摆动' },
  { label: '挥手', template: '角色面朝镜头抬起右手热情挥手打招呼，肩臂动作舒展自然' },
  { label: '跳跃', template: '角色轻快屈膝起跳随后稳稳落地，双臂向上展开，富有弹性与活力' },
  { label: '奔跑', template: '角色向前加速奔跑，身体微前倾，四肢有力交替摆动，动感连贯' },
  { label: '坐下', template: '角色顺畅屈膝缓缓坐下，双手自然放于腿侧，姿态放松自然' },
  { label: '起立', template: '角色双手轻撑稳步起身站直，挺胸抬头目光正视前方' },
  { label: '点头', template: '角色面朝镜头轻轻点头示意，头部起伏幅度自然流畅' },
  { label: '伸手', template: '角色向前缓慢伸出一只手做出抓取或递物姿态，手指动作清晰' },
  { label: '打斗', template: '角色迅速摆出防御架势并向前出拳挥击，动作干脆有力，重心稳定' },
  { label: '鼓掌', template: '角色双手在胸前欢快拍手鼓掌，肩膀随节奏轻微律动' },
  { label: '叹气', template: '角色肩膀微微抬起后缓缓下沉，轻微摇头并长舒一口气' },
];

const readyViews = computed(() =>
  props.views.filter((v) => v.media_id && props.mediaMap[v.media_id]?.storage_uri),
);

const readyExpressions = computed(() =>
  props.expressions.filter((e) => e.media_id && props.mediaMap[e.media_id]?.storage_uri),
);

const busy = ref(false);
const showNegative = ref(false);
const editingActionId = ref<string | null>(null);

const selectedViewIds = ref<string[]>([]);
const selectedExprIds = ref<string[]>([]);

const form = reactive({
  label: '',
  prompt: '',
  negative_prompt: '',
  duration: 4,
  aspect_ratio: '9:16',
  video_model_id: '',
  image_model_id: '',
  first_frame_mode: 'auto_pose' as 'auto_pose' | 'direct_view',
  direct_first_view_id: '',
  last_frame_media_id: '',
});

const selectedVideoModel = computed(() => props.videoModels.find((m) => m.id === form.video_model_id));
const maxDuration = computed(() => {
  const lim = selectedVideoModel.value?.limits as { max_duration?: number } | undefined;
  return typeof lim?.max_duration === 'number' && lim.max_duration > 0 ? lim.max_duration : 15;
});
const minDuration = computed(() => {
  const lim = selectedVideoModel.value?.limits as { min_duration?: number } | undefined;
  return typeof lim?.min_duration === 'number' && lim.min_duration > 0 ? lim.min_duration : 1;
});
const supportsLastFrame = computed(() => selectedVideoModel.value?.feature_flags?.last_frame === true);

const selectedViewObjects = computed(() => readyViews.value.filter((v) => selectedViewIds.value.includes(v.id)));
const selectedExprObjects = computed(() => readyExpressions.value.filter((e) => selectedExprIds.value.includes(e.id)));

function viewLabelOf(v: CharacterView): string {
  return v.label || VIEW_LABELS[v.view_type] || v.view_type;
}

function modelMaxDurationOf(m: ModelConfig): string {
  const lim = m.limits as { max_duration?: number } | undefined;
  return typeof lim?.max_duration === 'number' && lim.max_duration > 0 ? String(lim.max_duration) : '?';
}

function pickDefaultModel(list: ModelConfig[], preferred?: string): string {
  if (preferred && list.some((m) => m.id === preferred)) return preferred;
  const realDef = list.find((m) => m.is_default && m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  const firstReal = list.find((m) => m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  return realDef?.id ?? firstReal?.id ?? list[0]?.id ?? '';
}

function selectDefaultViews() {
  selectedViewIds.value = readyViews.value.map((v) => v.id);
  const full = readyViews.value.find((v) => v.view_type === 'full_body');
  const primary = readyViews.value.find((v) => v.is_primary) ?? readyViews.value[0];
  form.direct_first_view_id = full?.id ?? primary?.id ?? '';
}

watch(
  () => [props.character.id, readyViews.value.length],
  () => {
    // 若当前没有选中任何视角，自动全选可用视角
    const valid = selectedViewIds.value.filter((id) => readyViews.value.some((v) => v.id === id));
    if (valid.length === 0 && readyViews.value.length > 0) {
      selectDefaultViews();
    } else {
      selectedViewIds.value = valid;
    }
    if (!readyViews.value.some((v) => v.id === form.direct_first_view_id)) {
      const full = readyViews.value.find((v) => v.view_type === 'full_body');
      form.direct_first_view_id = full?.id ?? readyViews.value[0]?.id ?? '';
    }
  },
  { immediate: true },
);

watch(
  () => [props.videoModels.length, props.imageModels.length, props.character.id],
  () => {
    if (!form.video_model_id || !props.videoModels.some((m) => m.id === form.video_model_id)) {
      form.video_model_id = pickDefaultModel(props.videoModels, props.defaultVideoModelId);
    }
    if (!form.image_model_id || !props.imageModels.some((m) => m.id === form.image_model_id)) {
      form.image_model_id = pickDefaultModel(props.imageModels, props.defaultImageModelId);
    }
  },
  { immediate: true },
);

watch(maxDuration, (max) => {
  if (form.duration > max) form.duration = max;
});

watch(
  () => props.character.id,
  () => {
    cancelAdjust();
    selectDefaultViews();
    selectedExprIds.value = [];
  },
);

function toggleView(id: string) {
  if (selectedViewIds.value.includes(id)) {
    selectedViewIds.value = selectedViewIds.value.filter((x) => x !== id);
  } else {
    selectedViewIds.value = [...selectedViewIds.value, id];
  }
}

function selectKeyViews() {
  const keys = ['full_body', 'front_portrait', 'three_quarter_left', 'three_quarter_right'];
  const picked = readyViews.value.filter((v) => keys.includes(v.view_type)).map((v) => v.id);
  selectedViewIds.value = picked.length ? picked : readyViews.value.map((v) => v.id);
}

function toggleExpr(id: string) {
  if (selectedExprIds.value.includes(id)) {
    selectedExprIds.value = selectedExprIds.value.filter((x) => x !== id);
  } else {
    selectedExprIds.value = [...selectedExprIds.value, id];
  }
}

function selectActionPreset(preset: { label: string; template: string }) {
  form.label = preset.label;
  if (!form.prompt.trim() || ACTION_PRESETS.some((p) => p.template === form.prompt.trim())) {
    form.prompt = preset.template;
  }
}

function startAdjustAction(action: CharacterAction) {
  editingActionId.value = action.id;
  form.label = action.label;
  form.prompt = action.prompt ?? '';
  form.duration = action.duration ? Math.min(maxDuration.value, Math.max(minDuration.value, Math.round(action.duration))) : 4;
  form.aspect_ratio = action.aspect_ratio || '9:16';
  form.last_frame_media_id = action.last_frame_media_id || '';
  if (action.model_id && props.videoModels.some((m) => m.id === action.model_id)) {
    form.video_model_id = action.model_id;
  }
  if (action.image_model_id && props.imageModels.some((m) => m.id === action.image_model_id)) {
    form.image_model_id = action.image_model_id;
  }
  if (action.view_ids?.length) {
    selectedViewIds.value = action.view_ids.filter((id) => readyViews.value.some((v) => v.id === id));
  }
  if (action.expression_ids?.length) {
    selectedExprIds.value = action.expression_ids.filter((id) => readyExpressions.value.some((e) => e.id === id));
  } else {
    selectedExprIds.value = [];
  }
  ElMessage.info(`已载入动作「${action.label}」，可重新勾选视角图/表情图或修改提示词后重新生成`);
}

function cancelAdjust() {
  editingActionId.value = null;
  form.label = '';
  form.prompt = '';
  form.negative_prompt = '';
  form.last_frame_media_id = '';
}

async function waitTask(taskId: string): Promise<{ status: string; error?: { message?: string } }> {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const t = await api.get<{ status: string; error?: { message?: string } }>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) return t;
  }
  throw new Error('动作视频生成超时');
}

async function generateAction() {
  if (!form.label.trim()) {
    ElMessage.warning('请填写或选择一个动作标签（如：走路、挥手）');
    return;
  }
  if (selectedViewIds.value.length === 0 && selectedExprIds.value.length === 0) {
    ElMessage.warning('请至少勾选一张角色视角照片或表情图片');
    return;
  }

  let firstFrameMediaId: string | undefined;
  if (form.first_frame_mode === 'direct_view') {
    const v = readyViews.value.find((x) => x.id === form.direct_first_view_id) ?? selectedViewObjects.value[0];
    firstFrameMediaId = v?.media_id ?? undefined;
  }

  busy.value = true;
  try {
    const r = await api.post<{
      task_id: string;
      model: string;
      duration: number;
      view_count: number;
      expression_count: number;
    }>(`/characters/${props.character.id}/actions/generate`, {
      label: form.label.trim(),
      prompt: form.prompt.trim() || undefined,
      negative_prompt: form.negative_prompt.trim() || undefined,
      duration: form.duration,
      aspect_ratio: form.aspect_ratio,
      model_id: form.video_model_id || undefined,
      image_model_id: form.first_frame_mode === 'auto_pose' ? (form.image_model_id || undefined) : undefined,
      view_ids: selectedViewIds.value,
      expression_ids: selectedExprIds.value,
      first_frame_mode: form.first_frame_mode,
      first_frame_media_id: firstFrameMediaId,
      last_frame_media_id: supportsLastFrame.value && form.last_frame_media_id ? form.last_frame_media_id : undefined,
      action_id: editingActionId.value || undefined,
    });

    const exprText = r.expression_count > 0 ? ` + ${r.expression_count} 张表情图` : '';
    ElMessage.info(`正在结合 ${r.view_count} 张视角图${exprText}生成「${form.label.trim()}」动作视频（${r.model}，${r.duration}s）…`);

    const t = await waitTask(r.task_id);
    if (t.status !== 'Succeeded') {
      ElMessage.error(t.error?.message ?? '动作视频生成失败');
      return;
    }
    ElMessage.success(editingActionId.value ? `动作「${form.label.trim()}」已重新生成` : `动作「${form.label.trim()}」视频已生成`);
    cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function uploadActionDirect(file: File): Promise<boolean> {
  if (!form.label.trim()) {
    ElMessage.warning('请先填写动作标签（如：走路）');
    return false;
  }
  busy.value = true;
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${props.character.id}/actions`, {
      label: form.label.trim(),
      media_id: media.id,
      prompt: form.prompt.trim() || undefined,
      duration: form.duration || undefined,
      aspect_ratio: form.aspect_ratio,
      view_ids: selectedViewIds.value,
      expression_ids: selectedExprIds.value,
      expression_labels: selectedExprObjects.value.map((e) => e.label),
      source: 'upload',
    });
    ElMessage.success('动作视频已上传保存');
    cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
  }
  return false;
}

async function removeAction(a: CharacterAction) {
  try {
    await api.delete(`/actions/${a.id}`);
    if (editingActionId.value === a.id) cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function actionExprBadges(a: CharacterAction): string[] {
  if (a.expression_labels?.length) return a.expression_labels;
  if (a.expression_ids?.length) {
    return a.expression_ids
      .map((id) => props.expressions.find((e) => e.id === id)?.label)
      .filter((x): x is string => Boolean(x));
  }
  return [];
}
</script>

<template>
  <div class="action-studio">
    <!-- 1. 选择参与动作生成的角色多视角照片 + 表情图片 -->
    <div class="picker-card">
      <!-- 1A. 多视角照片选择器 -->
      <div class="picker-block">
        <div class="picker-head">
          <div>
            <strong>① 选择角色视角照片</strong>
            <span class="picker-count">已选 {{ selectedViewIds.length }} / {{ readyViews.length }} 张（锁定体型、服装与多角度一致性）</span>
          </div>
          <div class="picker-ops">
            <el-button size="small" link type="primary" @click="selectDefaultViews">全选</el-button>
            <el-button size="small" link @click="selectKeyViews">仅选全身+正面+45°</el-button>
            <el-button size="small" link @click="selectedViewIds = []">清空</el-button>
          </div>
        </div>

        <div v-if="readyViews.length" class="thumb-select-strip">
          <button
            v-for="v in readyViews"
            :key="v.id"
            type="button"
            class="pick-tile"
            :class="{ selected: selectedViewIds.includes(v.id) }"
            @click="toggleView(v.id)"
          >
            <div class="pick-img">
              <img :src="mediaUrl(mediaMap[v.media_id!]?.storage_uri) ?? ''" :alt="viewLabelOf(v)" />
              <span v-if="selectedViewIds.includes(v.id)" class="pick-check">✓</span>
            </div>
            <span class="pick-label">{{ viewLabelOf(v) }}</span>
          </button>
        </div>
        <div v-else class="picker-empty">
          还没有角色多视角照片。
          <el-button size="small" link type="primary" @click="emit('go-tab', 'views')">前往「多视角参考图」添加</el-button>
        </div>
      </div>

      <el-divider style="margin: 10px 0" />

      <!-- 1B. 角色表情图片选择器 -->
      <div class="picker-block">
        <div class="picker-head">
          <div>
            <strong>② 选择融合的表情图片（可选，支持多选）</strong>
            <span class="picker-count">已选 {{ selectedExprIds.length }} / {{ readyExpressions.length }} 个（控制动作中的脸部表情与神态变化）</span>
          </div>
          <div v-if="readyExpressions.length" class="picker-ops">
            <el-button size="small" link type="primary" @click="selectedExprIds = readyExpressions.map((e) => e.id)">全选</el-button>
            <el-button size="small" link @click="selectedExprIds = []">清空</el-button>
          </div>
        </div>

        <div v-if="readyExpressions.length" class="thumb-select-strip">
          <button
            v-for="e in readyExpressions"
            :key="e.id"
            type="button"
            class="pick-tile is-expr"
            :class="{ selected: selectedExprIds.includes(e.id) }"
            @click="toggleExpr(e.id)"
          >
            <div class="pick-img">
              <img :src="mediaUrl(mediaMap[e.media_id]?.storage_uri) ?? ''" :alt="e.label" />
              <span v-if="selectedExprIds.includes(e.id)" class="pick-check">✓</span>
            </div>
            <span class="pick-label">{{ e.label }}</span>
          </button>
        </div>
        <div v-else class="picker-empty">
          还没有表情图片（不选表情也可直接按视角照片生成动作）。
          <el-button size="small" link type="primary" @click="emit('go-tab', 'expressions')">去「表情」页签生成脸部表情</el-button>
        </div>
      </div>
    </div>

    <!-- 2. 动作编排与视频参数配置区 -->
    <div class="designer-card">
      <div v-if="editingActionId" class="adjust-banner">
        <span>正在调整并重新生成动作视频：<b>{{ form.label }}</b>（提交后将覆盖原动作视频）</span>
        <el-button size="small" link type="primary" @click="cancelAdjust">取消调整</el-button>
      </div>

      <div class="designer-grid-3">
        <div class="d-field">
          <label class="d-label">动作标签</label>
          <el-input v-model="form.label" size="small" placeholder="例如：惊讶跳起 / 微笑挥手 / 走路" />
        </div>
        <div class="d-field">
          <label class="d-label">视频生成模型</label>
          <el-select v-model="form.video_model_id" size="small" style="width: 100%" filterable>
            <el-option v-for="m in videoModels" :key="m.id" :label="m.display_name" :value="m.id">
              <div style="display: flex; justify-content: space-between; gap: 10px">
                <span>{{ m.display_name }}</span>
                <span style="font-size: 11px; color: var(--wb-text-faint)">
                  ≤ {{ modelMaxDurationOf(m) }}s
                </span>
              </div>
            </el-option>
          </el-select>
        </div>
        <div class="d-field">
          <label class="d-label">时长 / 画幅</label>
          <div style="display: flex; gap: 6px; align-items: center">
            <el-input-number
              v-model="form.duration"
              :min="minDuration"
              :max="maxDuration"
              size="small"
              controls-position="right"
              style="width: 90px"
            />
            <span style="font-size: 11.5px; color: var(--wb-text-dim)">秒</span>
            <el-select v-model="form.aspect_ratio" size="small" style="flex: 1">
              <el-option label="9:16 竖屏" value="9:16" />
              <el-option label="16:9 横屏" value="16:9" />
              <el-option label="1:1 方图" value="1:1" />
            </el-select>
          </div>
        </div>
      </div>

      <div class="kit-presets" style="margin: 8px 0 10px">
        <el-tag
          v-for="p in ACTION_PRESETS"
          :key="p.label"
          size="small"
          :type="form.label === p.label ? 'primary' : 'info'"
          effect="plain"
          @click="selectActionPreset(p)"
        >{{ p.label }}</el-tag>
      </div>

      <!-- 首帧融合策略 & 可选尾帧 -->
      <div class="strategy-bar">
        <div class="strategy-item">
          <label class="d-label">首帧生成方式</label>
          <el-radio-group v-model="form.first_frame_mode" size="small">
            <el-radio-button value="auto_pose">融合视角+表情生成姿态首帧（推荐）</el-radio-button>
            <el-radio-button value="direct_view">直接用指定视角作首帧</el-radio-button>
          </el-radio-group>
        </div>

        <div v-if="form.first_frame_mode === 'auto_pose'" class="strategy-item" style="min-width: 190px">
          <label class="d-label">姿态首帧生图模型</label>
          <el-select v-model="form.image_model_id" size="small" style="width: 100%" filterable>
            <el-option v-for="m in imageModels" :key="m.id" :label="m.display_name" :value="m.id" />
          </el-select>
        </div>
        <div v-else class="strategy-item" style="min-width: 170px">
          <label class="d-label">作为首帧的视角图</label>
          <el-select v-model="form.direct_first_view_id" size="small" style="width: 100%">
            <el-option v-for="v in readyViews" :key="v.id" :label="viewLabelOf(v)" :value="v.id" />
          </el-select>
        </div>

        <div v-if="supportsLastFrame && readyViews.length" class="strategy-item" style="min-width: 160px">
          <label class="d-label">尾帧引导（可选）</label>
          <el-select v-model="form.last_frame_media_id" clearable placeholder="不指定尾帧" size="small" style="width: 100%">
            <el-option v-for="v in readyViews" :key="v.id" :label="viewLabelOf(v)" :value="v.media_id!" />
          </el-select>
        </div>
      </div>

      <div class="d-field" style="margin-top: 10px">
        <div class="d-head">
          <label class="d-label">动作与表情演绎描述（起势 → 过程 → 表情神态 → 收尾）</label>
          <el-button link size="small" type="primary" @click="showNegative = !showNegative">
            {{ showNegative ? '收起负面提示词' : '+ 负面提示词' }}
          </el-button>
        </div>
        <el-input
          v-model="form.prompt"
          type="textarea"
          :rows="3"
          resize="vertical"
          placeholder="例如：角色先保持平静站姿，突然露出所选的「惊讶」表情向后跳一步并抬起双手，动作连贯流畅，固定正面中景机位…"
        />
        <el-input
          v-if="showNegative"
          v-model="form.negative_prompt"
          size="small"
          style="margin-top: 6px"
          placeholder="负面提示词（如：肢体扭曲、换脸、服装变色、画面闪烁）"
        />
      </div>

      <div class="action-submit-bar">
        <el-button type="primary" size="small" :loading="busy" @click="generateAction">
          <el-icon><MagicStick /></el-icon>&nbsp;
          {{ editingActionId ? '重新生成动作视频' : 'AI 生成动作视频' }}
        </el-button>
        <el-upload v-if="!editingActionId" :show-file-list="false" accept="video/*" :before-upload="uploadActionDirect">
          <el-button size="small" :loading="busy"><el-icon><Upload /></el-icon>&nbsp;上传本地动作视频</el-button>
        </el-upload>
        <div class="input-summary">
          当前输入：
          <el-tag size="small" type="primary" effect="plain">视角 {{ selectedViewIds.length }} 张</el-tag>
          <el-tag v-if="selectedExprIds.length" size="small" type="success" effect="plain">
            表情 {{ selectedExprObjects.map((e) => e.label).join(' / ') }}
          </el-tag>
          <span v-else class="text-dim">未选表情</span>
        </div>
      </div>
    </div>

    <!-- 3. 动作视频库 -->
    <div v-if="!actions.length" class="action-empty">
      还没有动作视频。勾选上方的角色视角照片与表情图片，描述动作编排后点击「AI 生成动作视频」，生成后可在导演台镜头中直接引用。
    </div>
    <div v-else class="action-grid">
      <div v-for="a in actions" :key="a.id" class="kit-tile action-card" :class="{ 'is-editing': editingActionId === a.id }">
        <MediaPreview :storage-uri="mediaMap[a.media_id]?.storage_uri" media-type="video" width="100%" height="132px" />

        <div class="kit-tile-foot">
          <span class="name">{{ a.label }}</span>
          <el-tag size="small" effect="plain">{{ a.source === 'ai_generated' ? 'AI' : '上传' }}</el-tag>
          <span v-if="a.duration">{{ a.duration.toFixed(1) }}s</span>
          <span v-if="a.aspect_ratio" class="text-dim">{{ a.aspect_ratio }}</span>
        </div>

        <!-- 关联视角与表情标签 -->
        <div class="action-meta-tags">
          <el-tag v-if="a.view_ids?.length" size="small" type="info" effect="plain">视角 {{ a.view_ids.length }} 张</el-tag>
          <el-tag
            v-for="exprLabel in actionExprBadges(a)"
            :key="exprLabel"
            size="small"
            type="success"
            effect="plain"
          >表情：{{ exprLabel }}</el-tag>
        </div>

        <div v-if="a.prompt" class="action-prompt-preview" :title="a.prompt">{{ a.prompt }}</div>

        <div v-if="a.frame_media_id && mediaMap[a.frame_media_id]" class="pose-frame-row">
          <MediaPreview :storage-uri="mediaMap[a.frame_media_id]?.storage_uri" media-type="image" width="42px" height="56px" />
          <span>姿态首帧<br />参考 {{ a.reference_media_ids?.length ?? 0 }} 张素材</span>
        </div>

        <div class="kit-tile-foot">
          <el-button size="small" text type="primary" @click="startAdjustAction(a)">调整重生成</el-button>
          <el-button size="small" text type="danger" @click="removeAction(a)">删除</el-button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.action-studio {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.picker-card,
.designer-card {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
}
.designer-card {
  background: var(--wb-card-bg);
}
.picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.picker-head strong {
  font-size: 13px;
  color: var(--wb-text-strong);
}
.picker-count {
  margin-left: 8px;
  font-size: 11.5px;
  color: var(--wb-text-dim);
}
.picker-ops {
  display: flex;
  gap: 6px;
}
.thumb-select-strip {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 4px;
}
.pick-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 78px;
  flex-shrink: 0;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--wb-border);
  background: var(--wb-panel);
  cursor: pointer;
  color: var(--wb-text-dim);
  transition: all 0.15s ease;
}
.pick-tile:hover {
  border-color: var(--wb-border-strong);
}
.pick-tile.selected {
  border-color: var(--wb-accent);
  background: var(--wb-accent-soft);
  color: var(--wb-text-strong);
}
.pick-tile.is-expr.selected {
  border-color: var(--wb-success);
  background: color-mix(in srgb, var(--wb-success) 12%, var(--wb-panel));
}
.pick-img {
  position: relative;
  width: 68px;
  height: 62px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--wb-panel-3);
}
.pick-img img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.pick-check {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--wb-accent);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pick-tile.is-expr .pick-check {
  background: var(--wb-success);
}
.pick-label {
  font-size: 11px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.picker-empty {
  font-size: 12px;
  color: var(--wb-text-dim);
}
.adjust-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  margin-bottom: 10px;
  border-radius: 8px;
  background: var(--wb-accent-soft);
  color: var(--wb-text-strong);
  font-size: 12px;
}
.designer-grid-3 {
  display: grid;
  grid-template-columns: 1.1fr 1.1fr 1.2fr;
  gap: 10px;
}
@media (max-width: 720px) {
  .designer-grid-3 {
    grid-template-columns: 1fr;
  }
}
.d-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.d-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.d-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--wb-text);
}
.strategy-bar {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: flex-end;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
}
.strategy-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.action-submit-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.input-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--wb-text-dim);
}
.action-empty {
  font-size: 12px;
  color: var(--wb-text-dim);
  padding: 16px;
  border: 1px dashed var(--wb-border);
  border-radius: 10px;
  text-align: center;
}
.action-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 12px;
}
.action-card.is-editing {
  border-color: var(--wb-accent);
  box-shadow: 0 0 0 1px var(--wb-accent) inset;
}
.action-meta-tags {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.action-prompt-preview {
  font-size: 11px;
  color: var(--wb-text-dim);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.pose-frame-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: var(--wb-text-faint);
}
</style>
