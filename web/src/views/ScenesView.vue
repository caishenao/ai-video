<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type { Scene } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import WhiteboxEditor from '@/components/WhiteboxEditor.vue';

const projectStore = useProjectStore();

const scenes = ref<Scene[]>([]);
const loading = ref(false);
const editingScene = ref<Scene | null>(null);
const createDialog = ref(false);
const creating = ref(false);
const initialGenerationInstruction = ref('');
const form = reactive({ name: '', description: '' });

const MODES: Record<string, string> = { whitebox: '3D 场景', reconstruction: '图像/视频重建', concept: 'AI 概念图' };

async function load() {
  if (!projectStore.currentId) {
    scenes.value = [];
    return;
  }
  loading.value = true;
  try {
    const res = await api.get<ListResult<Scene>>(`/scenes?project_id=${projectStore.currentId}`);
    scenes.value = res.items;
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

async function create() {
  if (creating.value) return;
  const name = form.name.trim();
  if (!name) {
    ElMessage.warning('请输入场景名称');
    return;
  }
  const description = form.description.trim();
  creating.value = true;
  try {
    const scene = await api.post<Scene>('/scenes', {
      project_id: projectStore.currentId || null,
      name,
      description,
      scene_mode: 'whitebox',
      template: 'empty',
    });
    initialGenerationInstruction.value = [
      '从空白场景开始，生成完整、布局合理、可编辑的 3D 白模。',
      `场景名称：${name.slice(0, 100)}`,
      `场景描述：${description.slice(0, 1200) || '未提供描述，请根据场景名称补全必要的空间和构件。'}`,
      '按真实尺度安排地面、主体结构、出入口和关键物件，并确保所有构件处于相机可见范围。',
    ].join('\n');
    ElMessage.success('场景已创建，正在生成 3D 白模');
    createDialog.value = false;
    scenes.value = [...scenes.value, scene];
    editingScene.value = scene;
    Object.assign(form, { name: '', description: '' });
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    creating.value = false;
  }
}

async function remove(s: Scene) {
  await ElMessageBox.confirm(`删除场景「${s.name}」？将检查场次与画布引用。`, '确认', { type: 'warning' });
  try {
    await api.delete(`/scenes/${s.id}`);
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function edit(s: Scene) {
  initialGenerationInstruction.value = '';
  editingScene.value = s;
}

function backFromEditor() {
  initialGenerationInstruction.value = '';
  editingScene.value = null;
}
</script>

<template>
  <div>
    <WhiteboxEditor v-if="editingScene" :key="editingScene.id" :scene-id="editingScene.id" :scene-name="editingScene.name"
      :preferred-model-id="projectStore.projects.find((p) => p.id === editingScene?.project_id)?.model_bindings?.text"
      :initial-instruction="initialGenerationInstruction" @back="backFromEditor" />
    <div v-else v-loading="loading">
      <div class="page-title">
        <h2>场景管理</h2>
        <el-button type="primary" @click="createDialog = true" :disabled="!projectStore.currentId"><el-icon><Plus /></el-icon>&nbsp;新建场景</el-button>
      </div>

      <el-alert v-if="!projectStore.currentId" type="warning" :closable="false" style="margin-bottom: 14px"
        title="尚未选择项目" description="场景归属于项目。请在右上角选择当前项目，或先到「项目管理」新建项目。" />
      <el-empty v-else-if="!loading && !scenes.length" description="当前项目还没有场景" />

      <div class="stat-grid">
        <div v-for="s in scenes" :key="s.id" class="wb-card" style="margin-bottom: 0; cursor: pointer" @click="edit(s)">
          <div style="display: flex; justify-content: space-between; align-items: flex-start">
            <div>
              <div style="font-size: 15px; font-weight: 600">{{ s.name }}</div>
              <div style="font-size: 12px; color: var(--wb-text-dim); margin-top: 4px">{{ s.description ?? '暂无描述' }}</div>
            </div>
            <el-tag size="small">{{ MODES[s.scene_mode] ?? s.scene_mode }}</el-tag>
          </div>
          <div style="display: flex; gap: 8px; margin-top: 12px" @click.stop>
            <el-button size="small" type="primary" @click="edit(s)">打开 3D 场景</el-button>
            <el-button size="small" type="danger" text @click="remove(s)">删除</el-button>
          </div>
        </div>
      </div>
    </div>

    <el-dialog v-model="createDialog" title="新建场景" width="520">
      <el-form label-width="90" size="small">
        <el-form-item label="名称"><el-input v-model="form.name" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="form.description" type="textarea" :rows="2" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createDialog = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="create">创建</el-button>
      </template>
    </el-dialog>
  </div>
</template>
