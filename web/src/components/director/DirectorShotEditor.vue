<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '@/api/client';
import type { Asset, Character, CharacterAction, CharacterExpression, CharacterLook, MediaAsset, ModelConfig, Shot, StoryboardTake } from '@/api/types';
import MediaPreview from '@/components/MediaPreview.vue';
import { followDirectorTask } from './directorTask';

const shotId = defineModel<string>({ required: true });
const props = defineProps<{ characters: Character[]; assets: Asset[]; models: ModelConfig[] }>();
const emit = defineEmits<{ updated: [] }>();
type CharacterDetails = { looks: CharacterLook[]; expressions: CharacterExpression[]; actions: CharacterAction[] };
const characterDetails = ref<Record<string, CharacterDetails>>({});
const shot = ref<Shot>();
const takes = ref<StoryboardTake[]>([]);
const media = ref<Record<string, MediaAsset>>({});
const loading = ref(false);
const saving = ref(false);
const generating = ref(false);
const frameType = ref<StoryboardTake['frame_type']>('first');
const takeCount = ref(1);
const details = [
  ['shot_size', '景别'], ['camera_position', '机位位置'], ['camera_angle', '机位角度'], ['camera_move', '运镜'],
  ['composition', '构图'], ['subject_action', '动作'], ['environment', '环境'], ['lighting', '光线'], ['dialogue', '对白'],
];
const promptFields = [
  ['first_frame_prompt', '首帧提示词'], ['last_frame_prompt', '尾帧提示词'], ['motion_prompt', '运动提示词'], ['negative_prompt', '负面提示词'],
] as const;
const model = computed(() => props.models.find((item) => item.id === shot.value?.model_id));

async function load() {
  const id = shotId.value;
  const result = await api.get<{ shot: Shot; takes: StoryboardTake[] }>('/shots/' + id);
  if (id !== shotId.value) return;
  shot.value = result.shot;
  takes.value = result.takes;
  const ids = [...new Set(result.takes.flatMap((take) => take.image_media_id ? [take.image_media_id] : []))];
  const files = await Promise.allSettled(ids.filter((id) => !media.value[id]).map((id) => api.get<MediaAsset>('/media/' + id)));
  for (const file of files) {
    if (file.status === 'fulfilled') media.value[file.value.id] = file.value;
  }
}

watch(shotId, async (id) => {
  shot.value = undefined;
  takes.value = [];
  generating.value = false;
  if (!id) return;
  loading.value = true;
  try { await load(); }
  catch (err) { if (id === shotId.value) ElMessage.error((err as Error).message); }
  finally { if (id === shotId.value) loading.value = false; }
});

watch(() => shot.value?.character_refs.map((item) => item.character_id).join(','), async () => {
  const missing = [...new Set(shot.value?.character_refs.map((item) => item.character_id))]
    .filter((id) => id && !characterDetails.value[id]);
  const results = await Promise.allSettled(missing.map((id) => api.get<CharacterDetails>('/characters/' + id)));
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') characterDetails.value[missing[index]] = result.value;
  });
});

async function save() {
  const current = shot.value;
  if (!current) return;
  saving.value = true;
  try {
    const original = await api.get<{ shot: Shot }>('/shots/' + current.id);
    await api.patch('/shots/' + current.id, {
      title: current.title, duration: current.duration, shot_language_json: current.shot_language_json,
      ...Object.fromEntries(promptFields.map(([field]) => [field, current[field] || ''])),
      character_refs: current.character_refs.filter((item) => item.character_id),
      asset_refs: current.asset_refs.filter((item) => item.asset_id),
      character_names: [...new Set([
        ...(original.shot.character_names ?? []).filter((name) => !original.shot.character_refs.some((item) =>
          props.characters.find((character) => character.id === item.character_id)?.name === name)),
        ...current.character_refs.map((item) => props.characters.find((character) => character.id === item.character_id)?.name).filter(Boolean),
      ])],
    });
    emit('updated');
    if (shotId.value === current.id) shotId.value = '';
    ElMessage.success('镜头已保存');
  } catch (err) { ElMessage.error((err as Error).message); }
  finally { saving.value = false; }
}

async function generateFrames() {
  const id = shotId.value;
  generating.value = true;
  try {
    const result = await api.post<{ task_ids: string[] }>('/shots/' + id + '/storyboards/generate', {
      count: takeCount.value, frame_type: frameType.value,
    });
    const tasks = await Promise.allSettled(result.task_ids.map((taskId) => followDirectorTask(taskId, () => shotId.value === id)));
    if (shotId.value !== id) return;
    // 只刷新候选，保留编辑中的镜头数据。
    const edited = shot.value;
    await load();
    if (shotId.value === id && edited) shot.value = edited;
    const failure = tasks.find((item) => item.status === 'rejected');
    if (failure) throw failure.reason;
  } catch (err) { if (shotId.value === id) ElMessage.error((err as Error).message); }
  finally { if (shotId.value === id) generating.value = false; }
}

async function lockFrame(take: StoryboardTake) {
  try {
    const updated = await api.post<StoryboardTake>('/takes/' + take.id + '/select', { status: 'locked' });
    takes.value = takes.value.map((item) => item.id === take.id ? updated : item.frame_type === take.frame_type && item.approval_status === 'locked'
      ? { ...item, approval_status: 'candidate' } : item);
    emit('updated');
    ElMessage.success('参考帧已锁定');
  } catch (err) { ElMessage.error((err as Error).message); }
}
</script>

<template>
  <el-drawer :model-value="!!shotId" title="镜头设置" size="min(660px, 100%)" @update:model-value="!$event && (shotId = '')">
    <div v-loading="loading">
      <el-form v-if="shot" label-position="top" class="editor-form" size="small">
        <div class="shot-fields">
          <el-form-item label="镜头名称"><el-input v-model="shot.title" /></el-form-item>
          <el-form-item label="时长（秒）">
            <el-input-number v-model="shot.duration" :min="Number(model?.limits?.min_duration ?? 0.1)"
              :max="Number(model?.limits?.max_duration ?? 60)" :step="Number(model?.limits?.duration_step ?? 0.5)" />
          </el-form-item>
          <el-form-item v-for="[key, label] in details" :key="key" :label="label">
            <el-input v-model="shot.shot_language_json[key]" />
          </el-form-item>
        </div>
        <el-form-item v-for="[key, label] in promptFields" :key="key" :label="label">
          <el-input v-model="shot[key]" type="textarea" :rows="2" />
        </el-form-item>

        <el-divider content-position="left">角色引用</el-divider>
        <div v-for="(item, index) in shot.character_refs" :key="index" class="ref-row">
          <el-select v-model="item.character_id" placeholder="角色" filterable
            @change="item.look_id = undefined; item.state_json = {}">
            <el-option v-for="character in characters" :key="character.id" :label="character.name" :value="character.id" />
          </el-select>
          <el-select v-model="item.look_id" placeholder="造型" clearable>
            <el-option v-for="look in characterDetails[item.character_id]?.looks" :key="look.id" :label="look.name" :value="look.id" />
          </el-select>
          <template v-if="item.state_json">
            <el-select v-model="item.state_json.expression_id" placeholder="表情" clearable>
              <el-option v-for="expression in characterDetails[item.character_id]?.expressions" :key="expression.id" :label="expression.label" :value="expression.id" />
            </el-select>
            <el-select v-model="item.state_json.action_id" placeholder="动作素材" clearable>
              <el-option v-for="action in characterDetails[item.character_id]?.actions" :key="action.id" :label="action.label" :value="action.id" />
            </el-select>
            <el-input v-model="item.state_json.emotion" placeholder="情绪" />
            <el-input v-model="item.state_json.action" placeholder="动作" />
          </template>
          <el-button v-else link @click="item.state_json = {}">添加状态</el-button>
          <el-button link type="danger" @click="shot.character_refs.splice(index, 1)">移除</el-button>
        </div>
        <el-button size="small" @click="shot.character_refs.push({ character_id: '', state_json: {} })">添加角色</el-button>

        <el-divider content-position="left">道具与资产</el-divider>
        <div v-for="(item, index) in shot.asset_refs" :key="index" class="ref-row">
          <el-select v-model="item.asset_id" placeholder="资产" filterable>
            <el-option v-for="asset in assets" :key="asset.id" :label="asset.name" :value="asset.id" />
          </el-select>
          <el-input v-model="item.role_in_shot" placeholder="用途" />
          <el-button link type="danger" @click="shot.asset_refs.splice(index, 1)">移除</el-button>
        </div>
        <el-button size="small" @click="shot.asset_refs.push({ asset_id: '' })">添加资产</el-button>

        <el-divider content-position="left">参考帧</el-divider>
        <div class="frame-toolbar">
          <el-select v-model="frameType" aria-label="参考帧类型">
            <el-option label="首帧" value="first" /><el-option label="尾帧" value="last" /><el-option label="关键帧" value="key" />
          </el-select>
          <el-input-number v-model="takeCount" :min="1" :max="6" aria-label="候选图数量" />
          <el-button :loading="generating" @click="generateFrames">生成候选图</el-button>
        </div>
        <div v-if="takes.length" class="frame-grid">
          <div v-for="take in takes" :key="take.id" class="frame-take">
            <MediaPreview :storage-uri="take.image_media_id ? media[take.image_media_id]?.storage_uri : null" height="90px" />
            <span>{{ { first: '首帧', last: '尾帧', key: '关键帧' }[take.frame_type] }}</span>
            <el-button v-if="take.frame_type !== 'key'" link type="primary" :disabled="!take.image_media_id || take.approval_status === 'locked'"
              @click="lockFrame(take)">{{ take.approval_status === 'locked' ? '已锁定' : '锁定' }}</el-button>
          </div>
        </div>
      </el-form>
    </div>
    <template #footer>
      <el-button :disabled="saving" @click="shotId = ''">关闭</el-button>
      <el-button type="primary" :loading="saving" :disabled="!shot" @click="save">保存镜头</el-button>
    </template>
  </el-drawer>
</template>

<style scoped>
.shot-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 12px; }
.frame-toolbar, .ref-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.ref-row .el-select, .ref-row .el-input, .frame-toolbar .el-select { width: 128px; }
.frame-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: 8px; }
.frame-take { padding: 6px; border: 1px solid var(--wb-border); border-radius: var(--wb-radius-sm); }
.frame-take span { margin-right: 8px; font-size: 12px; }
</style>
