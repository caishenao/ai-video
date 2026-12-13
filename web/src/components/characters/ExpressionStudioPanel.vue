<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile } from '@/api/client';
import type { Character, CharacterExpression, CharacterView, ModelConfig } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';
import FaceCropDialog from './FaceCropDialog.vue';
import { fileKey as fileKeyOf, isDuplicateFile } from '@/utils/fileDedup';

const props = defineProps<{
  character: Character;
  views: CharacterView[];
  expressions: CharacterExpression[];
  mediaMap: Record<string, { storage_uri: string; media_type: string }>;
  imageModels: ModelConfig[];
  defaultModelId?: string;
}>();

const emit = defineEmits<{
  (e: 'refresh'): void;
}>();

const EXPR_PRESETS: Array<{ label: string; template: string }> = [
  { label: '微笑', template: '眉眼舒展柔和，嘴角自然上扬露出温暖微笑，眼神明亮有亲和力' },
  { label: '惊讶', template: '眼睛睁大圆润、瞳孔微缩，眉毛高高挑起，嘴巴微张呈 O 形，神态惊愕生动' },
  { label: '严肃', template: '眉头微蹙，眼神专注坚定直视镜头，嘴唇紧闭微抿，神情凝重冷静' },
  { label: '开心', template: '双眼笑弯成月牙状，嘴角大幅咧开露齿大笑，面部洋溢欢快神采' },
  { label: '悲伤', template: '眉梢下垂、眼眶微红含泪，目光低垂委屈，嘴角向下微抿' },
  { label: '愤怒', template: '双眉紧锁下压呈倒八字，眼神锐利怒视前方，咬牙或张嘴怒喊，面部情绪张力强' },
  { label: '平静', template: '面部肌肉放松，眼神平视自然，嘴唇轻合，中性标准表情' },
  { label: '恐惧', template: '瞳孔缩小、眼睛睁大流露慌张，眉毛紧皱上抬，嘴唇微颤张开，冷汗细节' },
  { label: '害羞', template: '眼神微躲闪带笑意，脸颊泛起自然红晕，嘴角腼腆抿笑' },
  { label: '思考', template: '单侧眉微挑，目光略向上侧方看去，嘴唇轻抿若有所思' },
  { label: '坏笑', template: '单边嘴角邪魅上扬，眼神微眯透着狡黠与得意' },
  { label: '大哭', template: '双眼紧闭或泪流满面，眉毛扭曲上挑，嘴巴大张痛哭，情绪极具张力' },
];

interface ExprRefItem {
  key: string;
  name: string;
  localUrl: string;
  mediaId?: string;
  uploading?: boolean;
}

const cropDialog = ref(false);
const showNegative = ref(false);
const busy = ref(false);
const editingExprId = ref<string | null>(null);
const exprRefs = ref<ExprRefItem[]>([]);

const form = reactive({
  label: '',
  model_id: '',
  prompt: '',
  negative_prompt: '',
});

const fallbackPrimaryView = computed(() => {
  return props.views.find((v) => v.is_primary && v.media_id)
    ?? props.views.find((v) => v.view_type === 'front_portrait' && v.media_id)
    ?? props.views.find((v) => v.media_id);
});

const hasCustomFaceAnchor = computed(() => Boolean(props.character.face_anchor_media_id));

const effectiveFaceAnchorId = computed(
  () => props.character.face_anchor_media_id || fallbackPrimaryView.value?.media_id || '',
);

const effectiveFaceAnchorUri = computed(() => {
  const id = effectiveFaceAnchorId.value;
  return id ? props.mediaMap[id]?.storage_uri : undefined;
});

function pickDefaultModelId(): string {
  if (props.defaultModelId && props.imageModels.some((m) => m.id === props.defaultModelId)) {
    return props.defaultModelId;
  }
  const realDefault = props.imageModels.find((m) => m.is_default && m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  const firstReal = props.imageModels.find((m) => m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  return realDefault?.id ?? firstReal?.id ?? props.imageModels[0]?.id ?? '';
}

watch(
  () => [props.character.id, props.imageModels.length],
  () => {
    if (!form.model_id || !props.imageModels.some((m) => m.id === form.model_id)) {
      form.model_id = pickDefaultModelId();
    }
  },
  { immediate: true },
);

watch(
  () => props.character.id,
  () => {
    cancelAdjust();
  },
);

function selectPreset(preset: { label: string; template: string }) {
  form.label = preset.label;
  if (!form.prompt.trim() || EXPR_PRESETS.some((p) => p.template === form.prompt.trim())) {
    form.prompt = preset.template;
  }
}

async function uploadFaceAnchorDirect(file: File): Promise<boolean> {
  busy.value = true;
  try {
    const up = await uploadFile(file);
    await api.patch(`/characters/${props.character.id}`, { face_anchor_media_id: up.id });
    ElMessage.success('已上传并设为角色「脸部基准主图」');
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
  }
  return false;
}

async function clearCustomFaceAnchor() {
  await api.patch(`/characters/${props.character.id}`, { face_anchor_media_id: null });
  ElMessage.success('已重置为使用角色默认主图');
  emit('refresh');
}

async function onExprRefChange(file: { raw?: File }) {
  const raw = file.raw;
  if (!raw) return;
  if (exprRefs.value.length >= 4) {
    ElMessage.warning('最多上传 4 张表情参考图');
    return;
  }
  const key = fileKeyOf(raw);
  if (isDuplicateFile(exprRefs.value, raw)) return;
  const item: ExprRefItem = reactive({
    key,
    name: raw.name,
    localUrl: URL.createObjectURL(raw),
    uploading: true,
  });
  exprRefs.value.push(item);
  try {
    const up = await uploadFile(raw);
    item.mediaId = up.id;
  } catch (e) {
    ElMessage.error(`表情参考图上传失败：${(e as Error).message}`);
    removeExprRef(key);
  } finally {
    item.uploading = false;
  }
}

function removeExprRef(key: string) {
  const hit = exprRefs.value.find((r) => r.key === key);
  if (hit) URL.revokeObjectURL(hit.localUrl);
  exprRefs.value = exprRefs.value.filter((r) => r.key !== key);
}

function clearExprRefs() {
  exprRefs.value.forEach((r) => URL.revokeObjectURL(r.localUrl));
  exprRefs.value = [];
}

function startAdjustExpression(expr: CharacterExpression) {
  editingExprId.value = expr.id;
  form.label = expr.label;
  form.prompt = expr.prompt ?? '';
  if (expr.model_id && props.imageModels.some((m) => m.id === expr.model_id)) {
    form.model_id = expr.model_id;
  }
  ElMessage.info(`已载入表情「${expr.label}」，调整提示词或参考图后点击重新生成将覆盖原图`);
}

function cancelAdjust() {
  editingExprId.value = null;
  form.label = '';
  form.prompt = '';
  form.negative_prompt = '';
  clearExprRefs();
}

async function waitTask(taskId: string): Promise<{ status: string; error?: { message?: string } }> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const t = await api.get<{ status: string; error?: { message?: string } }>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) return t;
  }
  throw new Error('表情生成任务超时');
}

async function generateExpression() {
  if (!form.label.trim()) {
    ElMessage.warning('请先填写或选择一个表情标签（如：惊讶、微笑）');
    return;
  }
  if (!effectiveFaceAnchorId.value) {
    ElMessage.warning('请先上传角色主图或从多视角图手动截取「脸部基准主图」');
    return;
  }
  if (exprRefs.value.some((r) => r.uploading)) {
    ElMessage.warning('表情参考图正在上传中，请稍候');
    return;
  }

  busy.value = true;
  try {
    const r = await api.post<{ task_id: string; model: string }>(`/characters/${props.character.id}/expressions/generate`, {
      label: form.label.trim(),
      prompt: form.prompt.trim() || undefined,
      negative_prompt: form.negative_prompt.trim() || undefined,
      model_id: form.model_id || undefined,
      face_anchor_media_id: effectiveFaceAnchorId.value,
      expression_reference_media_ids: exprRefs.value.map((x) => x.mediaId).filter(Boolean),
      expression_id: editingExprId.value || undefined,
    });
    ElMessage.info(`正在基于脸部主图生成「${form.label.trim()}」纯脸部特写（${r.model}）…`);
    const t = await waitTask(r.task_id);
    if (t.status !== 'Succeeded') {
      ElMessage.error(t.error?.message ?? '表情生成失败');
      return;
    }
    ElMessage.success(editingExprId.value ? `表情「${form.label.trim()}」已重新生成` : `表情「${form.label.trim()}」已生成`);
    cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function uploadExpressionDirect(file: File): Promise<boolean> {
  if (!form.label.trim()) {
    ElMessage.warning('请先填写表情标签（如：微笑）');
    return false;
  }
  busy.value = true;
  try {
    const media = await uploadFile(file);
    await api.post(`/characters/${props.character.id}/expressions`, {
      label: form.label.trim(),
      media_id: media.id,
      prompt: form.prompt.trim() || undefined,
      face_anchor_media_id: effectiveFaceAnchorId.value || null,
      source: 'upload',
    });
    ElMessage.success('表情图已上传保存');
    cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
  }
  return false;
}

async function removeExpression(expr: CharacterExpression) {
  try {
    await api.delete(`/expressions/${expr.id}`);
    if (editingExprId.value === expr.id) cancelAdjust();
    emit('refresh');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}
</script>

<template>
  <div class="expr-studio">
    <!-- 1. 脸部基准主图区（可从多视角图手动框选截取脸部） -->
    <div class="face-anchor-card">
      <div class="face-anchor-thumb">
        <MediaPreview
          v-if="effectiveFaceAnchorUri"
          :storage-uri="effectiveFaceAnchorUri"
          media-type="image"
          width="96px"
          height="96px"
        />
        <div v-else class="face-anchor-empty">未设置<br />脸部主图</div>
      </div>

      <div class="face-anchor-info">
        <div class="face-anchor-head">
          <strong>表情脸部基准主图</strong>
          <el-tag v-if="hasCustomFaceAnchor" size="small" type="success">已截取脸部特写</el-tag>
          <el-tag v-else-if="effectiveFaceAnchorUri" size="small" type="warning">使用默认主图（建议截取脸部）</el-tag>
          <el-tag v-else size="small" type="danger">缺少主图</el-tag>
        </div>
        <div class="face-anchor-desc">
          AI 生成表情时仅以这张脸部基准主图为人物锚点（不混入全身图），保证产出为纯脸部特写。你可以从角色多视角图片中手动框选脸部区域作为主图。
        </div>
        <div class="face-anchor-actions">
          <el-button size="small" type="primary" plain @click="cropDialog = true">
            <el-icon><Crop /></el-icon>&nbsp;{{ hasCustomFaceAnchor ? '重新从多视角图截取脸部' : '从多视角图手动截取脸部' }}
          </el-button>
          <el-upload :show-file-list="false" accept="image/*" :before-upload="uploadFaceAnchorDirect">
            <el-button size="small" :loading="busy"><el-icon><Upload /></el-icon>&nbsp;上传脸部主图</el-button>
          </el-upload>
          <el-button v-if="hasCustomFaceAnchor" size="small" link type="info" @click="clearCustomFaceAnchor">
            恢复默认主图
          </el-button>
        </div>
      </div>
    </div>

    <!-- 2. 详细表情设计与生成区 -->
    <div class="expr-designer-card">
      <div v-if="editingExprId" class="adjust-banner">
        <span>正在调整并重新生成表情：<b>{{ form.label }}</b>（提交后将替换原表情图）</span>
        <el-button size="small" link type="primary" @click="cancelAdjust">取消调整</el-button>
      </div>

      <div class="designer-row">
        <div class="designer-field" style="flex: 1">
          <label class="d-label">表情标签</label>
          <el-input v-model="form.label" size="small" placeholder="输入或点选下方表情，如：惊讶、微笑、愤怒" />
        </div>
        <div class="designer-field" style="width: 240px">
          <label class="d-label">生图模型</label>
          <el-select v-model="form.model_id" size="small" style="width: 100%" filterable>
            <el-option v-for="m in imageModels" :key="m.id" :label="m.display_name" :value="m.id" />
          </el-select>
        </div>
      </div>

      <div class="kit-presets" style="margin: 8px 0 10px">
        <el-tag
          v-for="p in EXPR_PRESETS"
          :key="p.label"
          size="small"
          :type="form.label === p.label ? 'primary' : 'info'"
          effect="plain"
          @click="selectPreset(p)"
        >{{ p.label }}</el-tag>
      </div>

      <div class="designer-field">
        <div class="d-head">
          <label class="d-label">表情详细设计提示词（描述眉眼、眼神、嘴型、情绪细节）</label>
          <el-button link size="small" type="primary" @click="showNegative = !showNegative">
            {{ showNegative ? '收起负面提示词' : '+ 额外负面提示词' }}
          </el-button>
        </div>
        <el-input
          v-model="form.prompt"
          type="textarea"
          :rows="3"
          resize="vertical"
          placeholder="例如：眼睛睁大圆润、眉毛高高挑起，嘴巴微张呈 O 形，仅保留脸部近景特写，保持角色原有五官材质和画风…"
        />
        <el-input
          v-if="showNegative"
          v-model="form.negative_prompt"
          size="small"
          style="margin-top: 6px"
          placeholder="可选追加负面提示词（系统已默认禁止全身、肢体、远景与多人物）"
        />
      </div>

      <!-- 表情参考图（可选：参考目标神态/五官表情） -->
      <div class="designer-field" style="margin-top: 10px">
        <div class="d-head">
          <label class="d-label">表情参考图（可选，0~4 张：用于参考眉眼/嘴型/神态，角色本体保持脸部主图）</label>
          <el-upload :show-file-list="false" accept="image/*" :multiple="true" :auto-upload="false" :on-change="onExprRefChange">
            <el-button size="small" plain><el-icon><Plus /></el-icon>&nbsp;添加表情参考图</el-button>
          </el-upload>
        </div>
        <div v-if="exprRefs.length" class="expr-ref-strip">
          <div v-for="r in exprRefs" :key="r.key" class="expr-ref-thumb">
            <img :src="r.localUrl" :alt="r.name" />
            <div v-if="r.uploading" class="ref-uploading">上传中</div>
            <button type="button" class="wb-file-remove" @click="removeExprRef(r.key)">×</button>
          </div>
        </div>
      </div>

      <div class="designer-actions">
        <el-button type="primary" size="small" :loading="busy" @click="generateExpression">
          <el-icon><MagicStick /></el-icon>&nbsp;
          {{ editingExprId ? '重新生成纯脸部表情图' : 'AI 生成纯脸部表情图' }}
        </el-button>
        <el-upload v-if="!editingExprId" :show-file-list="false" accept="image/*" :before-upload="uploadExpressionDirect">
          <el-button size="small" :loading="busy"><el-icon><Upload /></el-icon>&nbsp;直接上传表情图</el-button>
        </el-upload>
        <span class="d-hint">生成时严格只传入「脸部基准主图」{{ exprRefs.length ? ` + ${exprRefs.length} 张表情参考图` : '' }}，聚焦脸部特写</span>
      </div>
    </div>

    <!-- 3. 已保存的表情图集 -->
    <div v-if="!expressions.length" class="expr-empty">
      还没有表情素材。建议先点击上方「从多视角图手动截取脸部」锁定纯脸部主图，再搭配表情参考图和提示词生成各表情特写。
    </div>
    <div v-else class="kit-grid">
      <div v-for="e in expressions" :key="e.id" class="kit-tile" :class="{ 'is-editing': editingExprId === e.id }">
        <MediaPreview :storage-uri="mediaMap[e.media_id]?.storage_uri" media-type="image" width="100%" height="132px" />
        <div class="kit-tile-foot">
          <span class="name">{{ e.label }}</span>
          <el-tag size="small" effect="plain">{{ e.source === 'ai_generated' ? 'AI' : '上传' }}</el-tag>
          <el-tag v-if="e.reference_media_ids?.length" size="small" type="primary" effect="plain">
            参考 {{ e.reference_media_ids.length }} 图
          </el-tag>
        </div>
        <div v-if="e.prompt" class="expr-prompt-preview" :title="e.prompt">{{ e.prompt }}</div>
        <div class="kit-tile-foot">
          <el-button size="small" text type="primary" @click="startAdjustExpression(e)">调整重生成</el-button>
          <el-button size="small" text type="danger" @click="removeExpression(e)">删除</el-button>
        </div>
      </div>
    </div>

    <!-- 多视角图手动截取脸部弹窗 -->
    <FaceCropDialog
      v-model:visible="cropDialog"
      :character-id="character.id"
      :character-name="character.name"
      :views="views"
      :media-map="mediaMap"
      @saved="emit('refresh')"
    />
  </div>
</template>

<style scoped>
.expr-studio {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.face-anchor-card {
  display: flex;
  gap: 14px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  align-items: center;
}
.face-anchor-thumb {
  flex-shrink: 0;
}
.face-anchor-empty {
  width: 96px;
  height: 96px;
  border-radius: 8px;
  border: 1px dashed var(--wb-border-strong);
  background: var(--wb-panel-3);
  color: var(--wb-text-faint);
  font-size: 11.5px;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  line-height: 1.4;
}
.face-anchor-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.face-anchor-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.face-anchor-head strong {
  font-size: 13.5px;
  color: var(--wb-text-strong);
}
.face-anchor-desc {
  font-size: 12px;
  color: var(--wb-text-dim);
  line-height: 1.5;
}
.face-anchor-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.expr-designer-card {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--wb-card-bg);
  border: 1px solid var(--wb-border);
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
.designer-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.designer-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.d-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.d-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--wb-text);
}
.expr-ref-strip {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 4px;
}
.expr-ref-thumb {
  position: relative;
  width: 66px;
  height: 66px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--wb-border-strong);
}
.expr-ref-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.ref-uploading {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.58);
  color: #fff;
  font-size: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.designer-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.d-hint {
  font-size: 11.5px;
  color: var(--wb-text-faint);
}
.expr-empty {
  font-size: 12px;
  color: var(--wb-text-dim);
  padding: 16px;
  border: 1px dashed var(--wb-border);
  border-radius: 10px;
  text-align: center;
}
.expr-prompt-preview {
  font-size: 11px;
  color: var(--wb-text-dim);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.kit-tile.is-editing {
  border-color: var(--wb-accent);
  box-shadow: 0 0 0 1px var(--wb-accent) inset;
}
</style>
