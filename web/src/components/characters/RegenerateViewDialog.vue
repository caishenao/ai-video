<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile } from '@/api/client';
import type { CharacterView, CharacterViewType, ModelConfig } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';
import { fileKey as fileKeyOf, isDuplicateFile } from '@/utils/fileDedup';

const props = defineProps<{
  visible: boolean;
  characterId: string;
  characterName: string;
  viewType: CharacterViewType;
  viewLabel: string;
  currentView?: CharacterView;
  currentStorageUri?: string;
  primaryStorageUri?: string;
  imageModels: ModelConfig[];
  defaultModelId?: string;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'submitted'): void;
}>();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

const VIEW_DEFAULT_PROMPTS: Record<CharacterViewType, string> = {
  front_portrait: '正面头像特写，肩部以上，面部正对镜头，五官清晰',
  front_half_body: '正面半身照，从头部到腰部完整入镜，双手自然下垂',
  three_quarter_left: '左侧 45 度角，面部与身体向左转约 45 度，保留正面特征',
  three_quarter_right: '右侧 45 度角，面部与身体向右转约 45 度，保留正面特征',
  profile: '正侧面 90 度角，清晰展示脸部与身体轮廓',
  full_body: '全身照，从头到脚完整入镜，站姿自然，四肢不被遮挡',
  back: '背面视角，展示背部服装与发型轮廓',
  custom: '角色标准形象图',
};

const SIZE_OPTIONS = [
  { label: '1:1 方图 (1024×1024)', width: 1024, height: 1024 },
  { label: '3:4 竖版肖像 (1024×1360)', width: 1024, height: 1360 },
  { label: '2:3 竖版全身 (1024×1536)', width: 1024, height: 1536 },
  { label: '16:9 横版 (1536×864)', width: 1536, height: 864 },
];

interface ExtraRef {
  key: string;
  name: string;
  localUrl: string;
  mediaId?: string;
  uploading?: boolean;
}

const form = reactive({
  model_id: '',
  prompt: '',
  negative_prompt: '',
  size_idx: 0,
  seed: undefined as number | undefined,
  use_primary_anchor: true,
  include_current_view: false,
});

const extraRefs = ref<ExtraRef[]>([]);
const submitting = ref(false);

function defaultPromptForView(): string {
  const base = VIEW_DEFAULT_PROMPTS[props.viewType] ?? '角色标准形象图';
  return `同一人物（${props.characterName}），${base}。保持与主参考图完全一致的脸型、五官、发型、服装与画风，纯净背景，均匀柔光，高细节。`;
}

function pickModelId(): string {
  if (props.currentView?.model_id && props.imageModels.some((m) => m.id === props.currentView?.model_id)) {
    return props.currentView.model_id;
  }
  if (props.defaultModelId && props.imageModels.some((m) => m.id === props.defaultModelId)) {
    return props.defaultModelId;
  }
  const realDefault = props.imageModels.find((m) => m.is_default && m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  const firstReal = props.imageModels.find((m) => m.api_protocol !== 'mock' && !m.model_id.startsWith('mock-'));
  return realDefault?.id ?? firstReal?.id ?? props.imageModels[0]?.id ?? '';
}

watch(
  () => props.visible,
  (open) => {
    if (!open) return;
    extraRefs.value.forEach((r) => URL.revokeObjectURL(r.localUrl));
    extraRefs.value = [];
    Object.assign(form, {
      model_id: pickModelId(),
      prompt: props.currentView?.note?.trim() || defaultPromptForView(),
      negative_prompt: '',
      size_idx: props.viewType === 'full_body' ? 2 : 0,
      seed: undefined,
      use_primary_anchor: Boolean(props.primaryStorageUri),
      include_current_view: false,
    });
  },
);

async function onExtraFileChange(file: { raw?: File }) {
  const raw = file.raw;
  if (!raw) return;
  if (extraRefs.value.length >= 4) {
    ElMessage.warning('最多添加 4 张额外参考图');
    return;
  }
  const key = fileKeyOf(raw);
  if (isDuplicateFile(extraRefs.value, raw)) return;
  const item: ExtraRef = reactive({
    key,
    name: raw.name,
    localUrl: URL.createObjectURL(raw),
    uploading: true,
  });
  extraRefs.value.push(item);
  try {
    const up = await uploadFile(raw);
    item.mediaId = up.id;
  } catch (e) {
    ElMessage.error(`参考图上传失败：${(e as Error).message}`);
    removeExtraRef(key);
  } finally {
    item.uploading = false;
  }
}

function removeExtraRef(key: string) {
  const hit = extraRefs.value.find((r) => r.key === key);
  if (hit) URL.revokeObjectURL(hit.localUrl);
  extraRefs.value = extraRefs.value.filter((r) => r.key !== key);
}

async function submit() {
  if (extraRefs.value.some((r) => r.uploading)) {
    ElMessage.warning('额外参考图仍在上传中，请稍候');
    return;
  }
  if (!form.prompt.trim()) {
    ElMessage.warning('请填写视角生成提示词');
    return;
  }
  const size = SIZE_OPTIONS[form.size_idx] ?? SIZE_OPTIONS[0];
  submitting.value = true;
  try {
    const r = await api.post<{ task_id: string; model: string }>(`/characters/${props.characterId}/views/generate`, {
      view_type: props.viewType,
      label: props.viewLabel,
      prompt: form.prompt.trim(),
      negative_prompt: form.negative_prompt.trim() || undefined,
      model_id: form.model_id || undefined,
      use_primary_anchor: form.use_primary_anchor,
      include_current_view: form.include_current_view,
      extra_reference_media_ids: extraRefs.value.map((x) => x.mediaId).filter(Boolean),
      width: size.width,
      height: size.height,
      seed: form.seed,
    });
    ElMessage.success(`已提交「${props.viewLabel}」重生成任务（${r.model}）`);
    dialogVisible.value = false;
    emit('submitted');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="`调整并重新生成视角：${viewLabel}`"
    width="660px"
    destroy-on-close
  >
    <!-- 参考对比条 -->
    <div v-if="primaryStorageUri || currentStorageUri" class="compare-strip">
      <div v-if="primaryStorageUri" class="compare-item">
        <span class="compare-label">角色主图（人物锚点）</span>
        <MediaPreview :storage-uri="primaryStorageUri" media-type="image" width="110px" height="110px" />
      </div>
      <div v-if="currentStorageUri" class="compare-item">
        <span class="compare-label">当前「{{ viewLabel }}」图</span>
        <MediaPreview :storage-uri="currentStorageUri" media-type="image" width="110px" height="110px" />
      </div>
    </div>

    <el-form label-width="102px" size="small">
      <el-form-item label="生图模型">
        <el-select v-model="form.model_id" style="width: 100%" filterable>
          <el-option v-for="m in imageModels" :key="m.id" :label="m.display_name" :value="m.id" />
        </el-select>
      </el-form-item>

      <div style="display: grid; grid-template-columns: 1fr 180px; gap: 10px">
        <el-form-item label="画面尺寸">
          <el-select v-model="form.size_idx" style="width: 100%">
            <el-option v-for="(s, idx) in SIZE_OPTIONS" :key="s.label" :label="s.label" :value="idx" />
          </el-select>
        </el-form-item>
        <el-form-item label="Seed" label-width="52px">
          <el-input-number v-model="form.seed" :min="0" :max="99999999" placeholder="随机" controls-position="right" style="width: 100%" />
        </el-form-item>
      </div>

      <el-form-item label="视角提示词" required>
        <div style="width: 100%">
          <el-input
            v-model="form.prompt"
            type="textarea"
            :rows="5"
            resize="vertical"
            placeholder="调整该视角的构图、角度、姿势、服装细节、背景与画风…"
          />
          <div style="display: flex; justify-content: flex-end; margin-top: 4px">
            <el-button size="small" link type="primary" @click="form.prompt = defaultPromptForView()">
              恢复默认「{{ viewLabel }}」提示词
            </el-button>
          </div>
        </div>
      </el-form-item>

      <el-form-item label="负面提示词">
        <el-input v-model="form.negative_prompt" placeholder="可选，如：脸部变形、多手、裁切头部、背景杂乱" />
      </el-form-item>

      <el-form-item label="参考策略">
        <div style="display: flex; flex-direction: column; gap: 6px">
          <el-checkbox v-model="form.use_primary_anchor" :disabled="!primaryStorageUri">
            以角色主参考图作为人物一致性锚点（推荐开启）
          </el-checkbox>
          <el-checkbox v-if="currentStorageUri" v-model="form.include_current_view">
            同时参考当前「{{ viewLabel }}」旧图（适合小幅微调；想彻底重绘请关闭）
          </el-checkbox>
        </div>
      </el-form-item>

      <el-form-item label="额外参考图">
        <div style="width: 100%">
          <el-upload :show-file-list="false" accept="image/*" :multiple="true" :auto-upload="false" :on-change="onExtraFileChange">
            <el-button size="small"><el-icon><Upload /></el-icon>&nbsp;上传姿势 / 服装参考图（可选）</el-button>
          </el-upload>
          <div v-if="extraRefs.length" style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px">
            <div v-for="r in extraRefs" :key="r.key" class="extra-thumb">
              <img :src="r.localUrl" :alt="r.name" />
              <button type="button" class="wb-file-remove" @click="removeExtraRef(r.key)">×</button>
            </div>
          </div>
        </div>
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="submitting" @click="submit">
        <el-icon><MagicStick /></el-icon>&nbsp;{{ currentStorageUri ? '重新生成该视角' : '生成该视角' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.compare-strip {
  display: flex;
  gap: 16px;
  padding: 10px 14px;
  margin-bottom: 14px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
}
.compare-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.compare-label {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  font-weight: 600;
}
.extra-thumb {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--wb-border);
}
.extra-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
</style>
