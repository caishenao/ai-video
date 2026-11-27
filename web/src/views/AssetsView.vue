<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, uploadFile, type ListResult } from '@/api/client';
import type { Asset } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

const projectStore = useProjectStore();

const assets = ref<Asset[]>([]);
const mediaMap = ref<Record<string, { storage_uri: string; media_type: string }>>({});
const versionMedia = ref<Record<string, string[]>>({});
const loading = ref(false);
const dialog = ref(false);
const editing = ref<Asset | null>(null);
const keyword = ref('');

const TYPES = ['product', 'furniture', 'vehicle', 'device', 'prop', 'packaging', 'logo', 'graphic', 'material', 'sfx', 'model_file', 'reference'];

const form = reactive({
  name: '', asset_type: 'prop', category: '', brand: '', description: '', tags: '',
  source: '', license: '', size: '', color: '', features: '',
});

async function load() {
  if (!projectStore.currentId) {
    assets.value = [];
    return;
  }
  loading.value = true;
  try {
    const res = await api.get<ListResult<Asset>>(`/assets?project_id=${projectStore.currentId}`);
    assets.value = res.items;
    const mres = await api.get<ListResult<{ id: string; storage_uri: string; media_type: string }>>('/media?page_size=500');
    const map: Record<string, { storage_uri: string; media_type: string }> = {};
    for (const m of mres.items) map[m.id] = m;
    mediaMap.value = map;
    // 版本媒体
    for (const a of assets.value) {
      const detail = await api.get<{ versions: Array<{ id: string; media_ids: string[]; version: number }> }>(`/assets/${a.id}`);
      versionMedia.value[a.id] = detail.versions.at(-1)?.media_ids ?? [];
    }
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

const filtered = () => {
  const kw = keyword.value.trim().toLowerCase();
  if (!kw) return assets.value;
  return assets.value.filter((a) => `${a.name} ${a.category ?? ''} ${a.brand ?? ''} ${a.tags.join(' ')}`.toLowerCase().includes(kw));
};

function openCreate() {
  editing.value = null;
  Object.assign(form, { name: '', asset_type: 'prop', category: '', brand: '', description: '', tags: '', source: '', license: '', size: '', color: '', features: '' });
  dialog.value = true;
}

function openEdit(a: Asset) {
  editing.value = a;
  Object.assign(form, {
    name: a.name, asset_type: a.asset_type, category: a.category ?? '', brand: a.brand ?? '',
    description: a.description ?? '', tags: a.tags.join(', '),
    source: (a.rights_json as { source?: string })?.source ?? '',
    license: (a.rights_json as { license?: string })?.license ?? '',
    size: (a.meta_json as { '尺寸'?: string })?.['尺寸'] ?? '',
    color: (a.meta_json as { '颜色'?: string })?.['颜色'] ?? '',
    features: (a.meta_json as { '可见特征'?: string })?.['可见特征'] ?? '',
  });
  dialog.value = true;
}

async function save() {
  if (!form.name.trim()) {
    ElMessage.warning('请输入资产名称');
    return;
  }
  const payload = {
    project_id: projectStore.currentId || null,
    name: form.name,
    asset_type: form.asset_type,
    category: form.category || undefined,
    brand: form.brand || undefined,
    description: form.description || undefined,
    tags: form.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    rights_json: { source: form.source, license: form.license },
    meta_json: { '尺寸': form.size, '颜色': form.color, '可见特征': form.features },
  };
  try {
    if (editing.value) {
      await api.patch(`/assets/${editing.value.id}`, payload);
    } else {
      await api.post('/assets', payload);
    }
    ElMessage.success('已保存');
    dialog.value = false;
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function uploadRef(file: File) {
  try {
    const media = await uploadFile(file);
    ElMessage.success('已上传');
    if (editing.value) {
      // 追加到当前版本
      const cur = versionMedia.value[editing.value.id] ?? [];
      await api.post(`/assets/${editing.value.id}/versions`, { media_ids: [...cur, media.id], note: '上传参考图' });
    }
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
  return false;
}

async function remove(a: Asset) {
  await ElMessageBox.confirm(`删除资产「${a.name}」？删除前将检查镜头与画布引用。`, '确认', { type: 'warning' });
  try {
    await api.delete(`/assets/${a.id}`);
    ElMessage.success('已删除');
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>资产管理</h2>
      <el-button type="primary" @click="openCreate" :disabled="!projectStore.currentId"><el-icon><Plus /></el-icon>&nbsp;新建资产</el-button>
    </div>
    <el-alert v-if="!projectStore.currentId" type="warning" :closable="false" style="margin-bottom: 14px"
      title="尚未选择项目" description="资产归属于项目。请在右上角选择当前项目，或先到「项目管理」新建项目。" />
    <el-alert v-else type="info" :closable="false" style="margin-bottom: 14px"
      :title="`当前项目：${projectStore.current?.name ?? ''} · ${projectStore.currentTypeLabel}`"
      description="特殊资产（产品/车辆/设备/包装/Logo）带品牌与版权信息。资产进入镜头后版本 ID 固定在 ShotAssetReference，更新资产不影响历史镜头。" />

    <div class="toolbar">
      <el-input v-model="keyword" placeholder="搜索名称/分类/品牌/标签" style="width: 280px" clearable />
    </div>

    <div class="stat-grid" style="grid-template-columns: repeat(auto-fill, minmax(250px, 1fr))">
      <div v-for="a in filtered()" :key="a.id" class="wb-card" style="margin-bottom: 0">
        <div style="display: flex; gap: 10px">
          <MediaPreview
            :storage-uri="versionMedia[a.id]?.length ? mediaMap[versionMedia[a.id][0]]?.storage_uri : null"
            :media-type="versionMedia[a.id]?.length ? mediaMap[versionMedia[a.id][0]]?.media_type ?? 'image' : 'image'"
            width="86px" height="86px"
          />
          <div style="flex: 1; min-width: 0">
            <div style="font-weight: 600">{{ a.name }}</div>
            <div style="font-size: 11px; color: var(--wb-text-dim); margin: 4px 0">
              <el-tag size="small" style="margin-right: 6px">{{ a.asset_type }}</el-tag>
              <span v-if="a.brand">{{ a.brand }}</span>
            </div>
            <div style="font-size: 12px; color: var(--wb-text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ a.description ?? '' }}</div>
            <div style="margin-top: 6px">
              <el-tag v-for="t in a.tags.slice(0, 3)" :key="t" size="small" effect="plain" style="margin-right: 4px">{{ t }}</el-tag>
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 6px; margin-top: 10px">
          <el-button size="small" @click="openEdit(a)">编辑 / 传图</el-button>
          <el-button size="small" text type="danger" @click="remove(a)">删除</el-button>
        </div>
      </div>
    </div>

    <el-dialog v-model="dialog" :title="editing ? '编辑资产' : '新建资产'" width="600">
      <el-form label-width="90" size="small">
        <el-form-item label="名称"><el-input v-model="form.name" /></el-form-item>
        <el-form-item label="类型">
          <el-select v-model="form.asset_type" style="width: 180px">
            <el-option v-for="t in TYPES" :key="t" :label="t" :value="t" />
          </el-select>
          <el-input v-model="form.category" placeholder="分类" style="width: 150px; margin-left: 10px" />
        </el-form-item>
        <el-form-item label="品牌/客户"><el-input v-model="form.brand" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="form.description" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="标签"><el-input v-model="form.tags" placeholder="逗号分隔" /></el-form-item>
        <el-form-item label="尺寸"><el-input v-model="form.size" placeholder="如 90×70×180cm" /></el-form-item>
        <el-form-item label="颜色"><el-input v-model="form.color" /></el-form-item>
        <el-form-item label="可见特征"><el-input v-model="form.features" placeholder="如：右上角发光 Logo" /></el-form-item>
        <el-form-item label="版权来源"><el-input v-model="form.source" /></el-form-item>
        <el-form-item label="授权范围"><el-input v-model="form.license" /></el-form-item>
        <el-form-item v-if="editing" label="参考图">
          <el-upload :show-file-list="false" accept="image/*" :before-upload="uploadRef">
            <el-button size="small">上传参考图（进入新版本）</el-button>
          </el-upload>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>
