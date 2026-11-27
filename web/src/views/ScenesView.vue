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
const form = reactive({ name: '', description: '', scene_mode: 'whitebox', template: 'office' });

const MODES: Record<string, string> = { whitebox: '结构化白模', reconstruction: '图像/视频重建', concept: 'AI 概念图' };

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
  if (!form.name.trim()) {
    ElMessage.warning('请输入场景名称');
    return;
  }
  try {
    await api.post('/scenes', {
      project_id: projectStore.currentId || null,
      name: form.name,
      description: form.description,
      scene_mode: form.scene_mode,
      template: form.template,
    });
    ElMessage.success('场景已创建（初始白模版本已生成）');
    createDialog.value = false;
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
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
  editingScene.value = s;
}
</script>

<template>
  <div>
    <!-- 编辑器全屏 -->
    <div v-if="editingScene" style="height: calc(100vh - 52px)">
      <div style="display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: var(--wb-panel); border-bottom: 1px solid var(--wb-border)">
        <el-button size="small" @click="editingScene = null"><el-icon><Back /></el-icon>&nbsp;返回列表</el-button>
        <b>场景：{{ editingScene.name }}</b>
        <el-tag size="small">{{ MODES[editingScene.scene_mode] ?? editingScene.scene_mode }}</el-tag>
      </div>
      <WhiteboxEditor :scene-id="editingScene.id" :key="editingScene.id" style="height: calc(100% - 48px)" />
    </div>
    <!-- 列表 -->
    <div v-else>
      <div class="page-title">
        <h2>场景管理</h2>
        <el-button type="primary" @click="createDialog = true" :disabled="!projectStore.currentId"><el-icon><Plus /></el-icon>&nbsp;新建场景</el-button>
      </div>

      <el-alert v-if="!projectStore.currentId" type="warning" :closable="false" style="margin-bottom: 14px"
        title="尚未选择项目" description="场景归属于项目。请在右上角选择当前项目，或先到「项目管理」新建项目。" />
      <el-alert v-else type="info" :closable="false" style="margin-bottom: 14px"
        :title="`当前项目：${projectStore.current?.name ?? ''} · ${projectStore.currentTypeLabel}`"
        description="三种模式：结构化白模（可编辑 3D Scene Graph，导演预演主模式）/ 图像视频重建（点云/网格，可编辑程度中低）/ AI 概念图（生成图片，非几何）。白模转场景图会回链 SceneVersion 与 Camera。" />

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
            <el-button size="small" type="primary" @click="edit(s)">编辑白模</el-button>
            <el-button size="small" type="danger" text @click="remove(s)">删除</el-button>
          </div>
        </div>
      </div>
    </div>

    <el-dialog v-model="createDialog" title="新建场景" width="520">
      <el-form label-width="90" size="small">
        <el-form-item label="名称"><el-input v-model="form.name" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="form.description" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="模式">
          <el-select v-model="form.scene_mode" style="width: 200px">
            <el-option label="结构化白模" value="whitebox" />
            <el-option label="AI 概念图" value="concept" disabled />
            <el-option label="图像/视频重建" value="reconstruction" disabled />
          </el-select>
        </el-form-item>
        <el-form-item v-if="form.scene_mode === 'whitebox'" label="初始模板">
          <el-select v-model="form.template" style="width: 200px">
            <el-option label="办公室" value="office" />
            <el-option label="房间" value="room" />
            <el-option label="街道" value="street" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createDialog = false">取消</el-button>
        <el-button type="primary" @click="create">创建</el-button>
      </template>
    </el-dialog>
  </div>
</template>
