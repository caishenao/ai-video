<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ApiError, api } from '@/api/client';

interface AssemblyPreview {
  preview_id: string;
  script_title: string;
  width: number;
  height: number;
  fps: number;
  ready_count: number;
  duration: number;
  empty_scenes: Array<{ id: string; title: string }>;
  shots: Array<{
    shot_id: string;
    scene_id: string;
    scene_title: string;
    order_no: number;
    title: string;
    status: 'ready' | 'unavailable_video' | 'missing_video';
    video: { duration: number } | null;
  }>;
}

const props = defineProps<{ modelValue: boolean; scriptId: string }>();
const emit = defineEmits<{
  'update:modelValue': [open: boolean];
  assembled: [timelineId: string, reused: boolean];
  locate: [sceneId: string, shotId?: string];
}>();

const preview = ref<AssemblyPreview | null>(null);
const checking = ref(false);
const saving = ref(false);
const allowPartial = ref(false);
const error = ref('');
const refresh = ref(0);
const needsConfirmation = computed(() => !!preview.value && (preview.value.ready_count < preview.value.shots.length || preview.value.empty_scenes.length > 0));
const canAssemble = computed(() => !!preview.value?.ready_count && (!needsConfirmation.value || allowPartial.value));
const statusLabels = { ready: '已就绪', unavailable_video: '素材不可用', missing_video: '待生成视频' };

watch([() => props.modelValue, () => props.scriptId, refresh], async ([open, scriptId], _, onCleanup) => {
  if (!open || !scriptId) return;
  let active = true;
  onCleanup(() => { active = false; });
  checking.value = true;
  allowPartial.value = false;
  preview.value = null;
  error.value = '';
  try {
    const result = await api.get<AssemblyPreview>(`/scripts/${scriptId}/timeline-assembly`);
    if (active) preview.value = result;
  } catch (e) {
    if (active) error.value = (e as Error).message;
  } finally {
    if (active) checking.value = false;
  }
});

async function assemble() {
  if (!preview.value || !canAssemble.value || saving.value) return;
  const scriptId = props.scriptId;
  const previewId = preview.value.preview_id;
  saving.value = true;
  error.value = '';
  try {
    const result = await api.post<{ timeline_id: string; reused: boolean }>(`/scripts/${scriptId}/timeline-assembly`, {
      preview_id: previewId,
      allow_partial: allowPartial.value,
    });
    if (props.modelValue && props.scriptId === scriptId && preview.value?.preview_id === previewId) {
      emit('update:modelValue', false);
      emit('assembled', result.timeline_id, result.reused);
    }
  } catch (e) {
    if (!props.modelValue || props.scriptId !== scriptId) return;
    if (e instanceof ApiError && e.status === 409) {
      preview.value = null;
      allowPartial.value = false;
    }
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}

function locate(sceneId: string, shotId?: string) {
  emit('update:modelValue', false);
  emit('locate', sceneId, shotId);
}
</script>

<template>
  <el-dialog :model-value="modelValue" @update:model-value="emit('update:modelValue', $event)"
    title="装配剪辑草稿" width="min(760px, calc(100% - 32px))" :close-on-click-modal="false">
    <div v-loading="checking" class="assembly-content" :aria-busy="checking">
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <template v-if="preview">
        <div class="assembly-summary">
          <h3>{{ preview.script_title }}</h3>
          <span>{{ preview.ready_count }} / {{ preview.shots.length }} 个镜头就绪</span>
          <span>{{ preview.duration.toFixed(2) }} 秒 · {{ preview.width }} × {{ preview.height }} · {{ preview.fps }} fps</span>
        </div>

        <el-alert v-if="!preview.shots.length" title="请先为剧本添加场次和镜头" type="info" :closable="false" show-icon />
        <div v-if="preview.empty_scenes.length" class="assembly-empty-scenes">
          <span>待添加镜头的场次</span>
          <el-button v-for="scene in preview.empty_scenes" :key="scene.id" link type="primary" :disabled="saving" @click="locate(scene.id)">
            {{ scene.title }}
          </el-button>
        </div>

        <el-table v-if="preview.shots.length" :data="preview.shots" row-key="shot_id" size="small" max-height="min(380px, 45vh)">
          <el-table-column prop="scene_title" label="场次" min-width="120" show-overflow-tooltip />
          <el-table-column label="镜头" min-width="160" show-overflow-tooltip>
            <template #default="{ row }">{{ row.order_no }}. {{ row.title }}</template>
          </el-table-column>
          <el-table-column label="视频" width="115">
            <template #default="{ row }">
              <el-tag :type="row.status === 'ready' ? 'success' : 'warning'" size="small" effect="plain">{{ statusLabels[row.status as keyof typeof statusLabels] }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="实际片长" width="92" align="right">
            <template #default="{ row }">{{ row.video ? `${row.video.duration.toFixed(2)} s` : '—' }}</template>
          </el-table-column>
          <el-table-column width="92" align="right">
            <template #default="{ row }">
              <el-button link type="primary" size="small" :disabled="saving" @click="locate(row.scene_id, row.shot_id)">
                {{ row.status === 'ready' ? '查看选片' : '查看镜头' }}
              </el-button>
            </template>
          </el-table-column>
        </el-table>

        <el-checkbox v-if="needsConfirmation && preview.ready_count" v-model="allowPartial" :disabled="saving">仅装配已就绪镜头</el-checkbox>
      </template>
    </div>

    <template #footer>
      <el-button :disabled="saving || checking" @click="refresh += 1">刷新检查</el-button>
      <el-button type="primary" :loading="saving" :disabled="!canAssemble || checking" @click="assemble">生成剪辑草稿</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.assembly-content {
  display: grid;
  gap: 12px;
  min-height: 68px;
  min-width: 0;
}
.assembly-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
}
.assembly-summary h3 { margin: 0; color: var(--wb-text); }
.assembly-empty-scenes {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}
.assembly-empty-scenes .el-button { margin: 0; }
</style>
