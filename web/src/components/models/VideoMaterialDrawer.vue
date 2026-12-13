<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile } from '@/api/client';
import type { ModelConfig, ModelProvider } from '@/api/types';

const props = defineProps<{
  visible: boolean;
  model: ModelConfig | null;
  provider?: ModelProvider;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'updated'): void;
}>();

const drawerVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

const activeTab = ref<'groups' | 'materials' | 'endpoints'>('groups');
const busy = ref(false);
const lastResult = ref<Record<string, unknown> | null>(null);
const lastError = ref('');

const groupForm = reactive({
  name: '',
  description: '',
  type: 'AIGC',
  delete_id: '',
});

const materialForm = reactive({
  media_type: 'image' as 'image' | 'video' | 'audio',
  name: '',
  group_id: '',
  url: '',
  local_media_id: '',
  local_filename: '',
  query_group_id: '',
  inspect_id: '',
});

const matApi = computed(() => props.model?.video_config?.material_api);

const endpointSummary = computed(() => {
  const m = matApi.value;
  if (!m) return { groups: [], items: [] };
  const groups = [
    { label: '创建素材组', spec: m.group_endpoints?.create },
    { label: '查询素材组列表', spec: m.group_endpoints?.list },
    { label: '获取素材组详情', spec: m.group_endpoints?.get },
    { label: '更新素材组', spec: m.group_endpoints?.update },
    { label: '删除素材组', spec: m.group_endpoints?.delete },
  ];
  const items = [
    { label: '上传 / 创建素材', spec: m.material_endpoints?.upload },
    { label: '查询素材列表', spec: m.material_endpoints?.list },
    { label: '查询素材详情/状态', spec: m.material_endpoints?.get },
    { label: '删除素材', spec: m.material_endpoints?.delete },
  ];
  return { groups, items };
});

watch(
  () => props.visible,
  (open) => {
    if (!open) return;
    lastResult.value = null;
    lastError.value = '';
    const defGroup = matApi.value?.default_group_id ?? '';
    materialForm.group_id = defGroup;
    materialForm.query_group_id = defGroup;
  },
);

async function runCall(fn: () => Promise<Record<string, unknown>>, successTip: string) {
  busy.value = true;
  lastError.value = '';
  try {
    const res = await fn();
    lastResult.value = res;
    ElMessage.success(successTip);
    return res;
  } catch (e) {
    lastError.value = (e as Error).message;
    ElMessage.error(lastError.value);
    return null;
  } finally {
    busy.value = false;
  }
}

async function createGroup() {
  if (!props.model || !groupForm.name.trim()) {
    ElMessage.warning('请填写素材组名称');
    return;
  }
  const r = await runCall(
    () => api.post(`/models/${props.model!.id}/material-groups`, {
      name: groupForm.name.trim(),
      description: groupForm.description.trim() || undefined,
      type: groupForm.type.trim() || undefined,
    }),
    '素材组创建请求成功',
  );
  if (r?.remote_id && typeof r.remote_id === 'string') {
    materialForm.group_id = r.remote_id;
    materialForm.query_group_id = r.remote_id;
  }
}

async function fetchGroups() {
  if (!props.model) return;
  await runCall(() => api.get(`/models/${props.model!.id}/material-groups`), '已拉取素材组列表');
}

async function removeGroup() {
  if (!props.model || !groupForm.delete_id.trim()) {
    ElMessage.warning('请输入要删除的素材组 ID');
    return;
  }
  await runCall(
    () => api.delete(`/models/${props.model!.id}/material-groups/${encodeURIComponent(groupForm.delete_id.trim())}`),
    '已调用删除素材组接口',
  );
}

async function saveAsDefaultGroup(groupId: string) {
  if (!props.model || !groupId.trim()) return;
  const curVideo = props.model.video_config ?? {};
  const curMat = curVideo.material_api ?? { enabled: true };
  await api.patch(`/models/${props.model.id}`, {
    video_config: {
      ...curVideo,
      material_api: { ...curMat, default_group_id: groupId.trim() },
    },
  });
  ElMessage.success(`已将 ${groupId.trim()} 设为该模型默认素材组`);
  emit('updated');
}

async function handleLocalFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  busy.value = true;
  try {
    const uploaded = await uploadFile(file);
    materialForm.local_media_id = uploaded.id;
    materialForm.local_filename = uploaded.filename;
    if (!materialForm.name) materialForm.name = uploaded.filename;
    if (uploaded.media_type === 'video' || uploaded.media_type === 'image' || uploaded.media_type === 'audio') {
      materialForm.media_type = uploaded.media_type;
    }
    ElMessage.success(`已暂存到本地媒体库（${uploaded.id}），点击「上传/登记素材」推送到视频平台`);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    busy.value = false;
    input.value = '';
  }
}

async function submitMaterial() {
  if (!props.model) return;
  if (!materialForm.local_media_id && !materialForm.url.trim()) {
    ElMessage.warning('请先选择本地图片/视频文件，或填写素材 URL');
    return;
  }
  const r = await runCall(
    () => api.post(`/models/${props.model!.id}/materials`, {
      media_id: materialForm.local_media_id || undefined,
      url: materialForm.url.trim() || undefined,
      media_type: materialForm.media_type,
      name: materialForm.name.trim() || undefined,
      group_id: materialForm.group_id.trim() || undefined,
    }),
    '素材上传/登记成功',
  );
  if (r?.remote_id && typeof r.remote_id === 'string') {
    materialForm.inspect_id = r.remote_id;
  }
}

async function fetchMaterials() {
  if (!props.model) return;
  const params = new URLSearchParams();
  if (materialForm.query_group_id.trim()) params.set('group_id', materialForm.query_group_id.trim());
  if (materialForm.media_type) params.set('media_type', materialForm.media_type);
  const qs = params.toString();
  await runCall(
    () => api.get(`/models/${props.model!.id}/materials${qs ? `?${qs}` : ''}`),
    '已拉取素材列表',
  );
}

async function inspectMaterial() {
  if (!props.model || !materialForm.inspect_id.trim()) {
    ElMessage.warning('请输入素材 ID');
    return;
  }
  await runCall(
    () => api.get(`/models/${props.model!.id}/materials/${encodeURIComponent(materialForm.inspect_id.trim())}`),
    '已查询素材状态',
  );
}

async function removeMaterial() {
  if (!props.model || !materialForm.inspect_id.trim()) {
    ElMessage.warning('请输入要删除的素材 ID');
    return;
  }
  await runCall(
    () => api.delete(`/models/${props.model!.id}/materials/${encodeURIComponent(materialForm.inspect_id.trim())}`),
    '已调用删除素材接口',
  );
}
</script>

<template>
  <el-drawer
    v-model="drawerVisible"
    :title="model ? `视频素材组与素材接口 · ${model.display_name}` : '视频素材管理'"
    size="640px"
    destroy-on-close
  >
    <div v-if="model && matApi?.enabled" class="drawer-body">
      <div class="meta-bar">
        <el-tag size="small" type="primary">上传模式：{{ matApi.upload_mode || 'multipart' }}</el-tag>
        <el-tag size="small" type="success">
          支持：{{ (matApi.supported_media_types || ['image', 'video']).map((t) => t === 'image' ? '图片(I2V)' : t === 'video' ? '视频(V2V)' : '音频').join(' / ') }}
        </el-tag>
        <el-tag v-if="matApi.default_group_id" size="small" type="info">默认组：{{ matApi.default_group_id }}</el-tag>
      </div>

      <el-tabs v-model="activeTab">
        <el-tab-pane label="素材组管理" name="groups">
          <div class="drawer-section">
            <div class="drawer-section-title">创建素材组</div>
            <el-form label-width="86px" size="small">
              <el-form-item label="素材组名">
                <el-input v-model="groupForm.name" placeholder="如：项目角色与参考视频库" />
              </el-form-item>
              <el-form-item label="说明/类型">
                <div style="display: flex; gap: 8px; width: 100%">
                  <el-input v-model="groupForm.description" placeholder="可选描述" style="flex: 1" />
                  <el-input v-model="groupForm.type" placeholder="可选 type (如 AIGC)" style="width: 150px" />
                </div>
              </el-form-item>
              <el-form-item>
                <el-button type="primary" :loading="busy" @click="createGroup">创建素材组</el-button>
                <el-button :loading="busy" @click="fetchGroups">查询素材组列表</el-button>
              </el-form-item>
            </el-form>
          </div>

          <div class="drawer-section">
            <div class="drawer-section-title">按 ID 设为默认 / 删除素材组</div>
            <div style="display: flex; gap: 8px">
              <el-input v-model="groupForm.delete_id" size="small" placeholder="输入远程素材组 ID" />
              <el-button size="small" type="success" plain :disabled="!groupForm.delete_id.trim()" @click="saveAsDefaultGroup(groupForm.delete_id)">
                设为默认组
              </el-button>
              <el-button size="small" type="danger" plain :loading="busy" @click="removeGroup">删除</el-button>
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="图片 / 视频素材（I2V & V2V）" name="materials">
          <div class="drawer-section">
            <div class="drawer-section-title">上传或登记图片 / 视频素材</div>
            <el-form label-width="86px" size="small">
              <el-form-item label="素材类型">
                <el-radio-group v-model="materialForm.media_type">
                  <el-radio-button value="image">图片（图生视频 I2V）</el-radio-button>
                  <el-radio-button value="video">视频（视频生视频 V2V）</el-radio-button>
                  <el-radio-button value="audio">音频</el-radio-button>
                </el-radio-group>
              </el-form-item>
              <el-form-item label="所属素材组">
                <el-input v-model="materialForm.group_id" placeholder="留空使用模型默认素材组 ID" />
              </el-form-item>
              <el-form-item label="素材名称">
                <el-input v-model="materialForm.name" placeholder="如：主角正面图 / 运镜参考片段" />
              </el-form-item>
              <el-form-item label="本地文件">
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
                  <label class="file-btn">
                    <input type="file" accept="image/*,video/*,audio/*" style="display: none" @change="handleLocalFile" />
                    选择图片 / 视频文件
                  </label>
                  <span v-if="materialForm.local_filename" class="mono text-dim">
                    {{ materialForm.local_filename }} ({{ materialForm.local_media_id }})
                  </span>
                </div>
              </el-form-item>
              <el-form-item label="或公网 URL">
                <el-input v-model="materialForm.url" placeholder="https://...（当上传方式为 JSON URL 时填写）" />
              </el-form-item>
              <el-form-item>
                <el-button type="primary" :loading="busy" @click="submitMaterial">上传 / 登记素材</el-button>
                <el-button :loading="busy" @click="fetchMaterials">查询素材列表</el-button>
              </el-form-item>
            </el-form>
          </div>

          <div class="drawer-section">
            <div class="drawer-section-title">查询素材状态 / 删除素材</div>
            <div style="display: flex; gap: 8px">
              <el-input v-model="materialForm.inspect_id" size="small" placeholder="输入远程素材 ID（material_id / asset_id）" />
              <el-button size="small" type="primary" plain :loading="busy" @click="inspectMaterial">查状态</el-button>
              <el-button size="small" type="danger" plain :loading="busy" @click="removeMaterial">删除</el-button>
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="已配置接口清单" name="endpoints">
          <div class="drawer-section">
            <div class="drawer-section-title">Base URL：{{ matApi.base_url || provider?.base_url || '未配置' }}</div>
            <div class="ep-list-title">素材组接口</div>
            <div v-for="e in endpointSummary.groups" :key="e.label" class="ep-preview-row">
              <span class="ep-preview-label">{{ e.label }}</span>
              <el-tag v-if="e.spec?.path" size="small" effect="plain">{{ e.spec.method }}</el-tag>
              <span class="mono">{{ e.spec?.path || '未配置' }}</span>
              <el-tag v-if="e.spec?.action" size="small" type="info">{{ e.spec.action }}</el-tag>
            </div>
            <div class="ep-list-title" style="margin-top: 12px">素材接口</div>
            <div v-for="e in endpointSummary.items" :key="e.label" class="ep-preview-row">
              <span class="ep-preview-label">{{ e.label }}</span>
              <el-tag v-if="e.spec?.path" size="small" effect="plain">{{ e.spec.method }}</el-tag>
              <span class="mono">{{ e.spec?.path || '未配置' }}</span>
              <el-tag v-if="e.spec?.action" size="small" type="info">{{ e.spec.action }}</el-tag>
            </div>
          </div>
        </el-tab-pane>
      </el-tabs>

      <!-- 响应调试输出 -->
      <div v-if="lastError" class="result-box error">
        <div class="result-head">调用失败</div>
        <pre>{{ lastError }}</pre>
      </div>
      <div v-if="lastResult" class="result-box">
        <div class="result-head">
          <span>最近一次响应（HTTP {{ lastResult.status_code }} · {{ lastResult.method }}）</span>
          <el-tag v-if="lastResult.remote_id" size="small" type="success">ID: {{ lastResult.remote_id }}</el-tag>
          <el-tag v-if="lastResult.remote_status" size="small" type="warning">状态: {{ lastResult.remote_status }}</el-tag>
        </div>
        <div class="mono text-dim" style="margin-bottom: 6px; word-break: break-all">{{ lastResult.url }}</div>
        <pre>{{ JSON.stringify(lastResult.data, null, 2) }}</pre>
      </div>
    </div>
    <el-empty v-else description="该视频模型尚未启用素材组/素材接口，请先在「编辑模型 → 素材组与素材接口」中配置。" />
  </el-drawer>
</template>

<style scoped>
.drawer-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.meta-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.drawer-section {
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.drawer-section-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--wb-text-strong);
  margin-bottom: 10px;
}
.file-btn {
  display: inline-flex;
  align-items: center;
  padding: 5px 12px;
  border-radius: 8px;
  border: 1px dashed var(--wb-border-strong);
  background: var(--wb-panel);
  color: var(--wb-accent);
  font-size: 12px;
  cursor: pointer;
}
.file-btn:hover {
  border-color: var(--wb-accent);
}
.ep-list-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--wb-text-dim);
  margin-bottom: 6px;
}
.ep-preview-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 0;
  border-bottom: 1px solid var(--wb-border);
  font-size: 12px;
}
.ep-preview-label {
  width: 112px;
  color: var(--wb-text-dim);
  flex-shrink: 0;
}
.result-box {
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border-strong);
  border-radius: 10px;
  padding: 10px 12px;
}
.result-box.error {
  border-color: var(--wb-danger);
}
.result-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wb-text-strong);
  margin-bottom: 6px;
}
.result-box pre {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--wb-text);
  font-family: 'Cascadia Code', 'Consolas', monospace;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
