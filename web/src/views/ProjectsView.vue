<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type { CapabilityType, ModelConfig, Project } from '@/api/types';
import { useProjectStore, PROJECT_TYPE_LABEL } from '@/stores/project';

const router = useRouter();
const projectStore = useProjectStore();

const projects = ref<Project[]>([]);
const models = ref<ModelConfig[]>([]);
const loading = ref(false);
const dialogVisible = ref(false);
const editing = ref<Project | null>(null);

interface CapOption { key: CapabilityType; label: string; hint?: string }
/** 项目类型决定可绑定的能力集合：AI 视频走「剧本→分镜→生成」，转绘走「素材→AI 替换」 */
const CAPS_BY_TYPE: Record<string, CapOption[]> = {
  ai_video: [
    { key: 'text', label: '文本 / 剧本 LLM' },
    { key: 'image_gen', label: '图像生成', hint: '分镜首尾帧 / 概念图' },
    { key: 'image_edit', label: '图像编辑' },
    { key: 'video_gen', label: '视频生成', hint: '镜头视频生成' },
    { key: 'tts', label: '语音合成' },
  ],
  repaint: [
    { key: 'video_repaint', label: '视频转绘', hint: '人物替换 / 风格化' },
    { key: 'image_edit', label: '图像编辑' },
    { key: 'tts', label: '语音合成' },
  ],
};
const CAP_LABEL: Record<string, string> = {
  text: '文本 LLM', image_gen: '图像生成', image_edit: '图像编辑',
  video_gen: '视频生成', video_repaint: '视频转绘', tts: '语音合成',
};

const form = reactive({
  name: '',
  type: 'ai_video' as 'ai_video' | 'repaint',
  description: '',
  aspect_ratio: '16:9',
  fps: 24,
  style_guide: '',
  quality_target: '1080p',
  model_bindings: {} as Record<string, string>, // '' = 跟随全局默认
});

/** 当前类型下可配置的能力列表 */
const capOptions = computed<CapOption[]>(() => CAPS_BY_TYPE[form.type] ?? []);
/** capability -> 已启用的模型 */
const modelsByCap = computed<Record<string, ModelConfig[]>>(() => {
  const map: Record<string, ModelConfig[]> = {};
  for (const m of models.value) {
    if (!m.enabled) continue;
    (map[m.capability] ??= []).push(m);
    if (m.capability === 'vision') (map.text ??= []).push(m);
  }
  return map;
});

function modelName(id?: string): string {
  return models.value.find((m) => m.id === id)?.display_name ?? id ?? '';
}

/** 表格里展示项目绑定的模型摘要 */
function bindingsSummary(p: Project): string {
  const entries = Object.entries(p.model_bindings ?? {}).filter(([, id]) => id);
  if (!entries.length) return '跟随全局默认';
  return entries.map(([cap, id]) => `${CAP_LABEL[cap] ?? cap}: ${modelName(id)}`).join('；');
}

async function load() {
  loading.value = true;
  try {
    const [res, mres] = await Promise.all([
      api.get<ListResult<Project>>('/projects?page_size=200'),
      api.get<ListResult<ModelConfig>>('/models?page_size=500'),
    ]);
    projects.value = res.items;
    models.value = mres.items;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function resetBindings(bindings?: Record<string, string>) {
  form.model_bindings = {};
  for (const opt of CAPS_BY_TYPE[form.type]) {
    form.model_bindings[opt.key] = bindings?.[opt.key] ?? '';
  }
}

function openCreate() {
  editing.value = null;
  Object.assign(form, { name: '', type: 'ai_video', description: '', aspect_ratio: '16:9', fps: 24, style_guide: '', quality_target: '1080p' });
  resetBindings();
  dialogVisible.value = true;
}

function openEdit(p: Project) {
  editing.value = p;
  Object.assign(form, {
    name: p.name, type: p.type ?? 'ai_video', description: p.description ?? '',
    aspect_ratio: p.aspect_ratio, fps: p.fps, style_guide: p.style_guide ?? '',
    quality_target: p.quality_target ?? '1080p',
  });
  resetBindings(p.model_bindings as Record<string, string> | undefined);
  dialogVisible.value = true;
}

/** 切换类型：重置为该类型的能力集合（保留可复用的既有绑定） */
function onTypeChange(next: 'ai_video' | 'repaint') {
  const keep = { ...form.model_bindings };
  form.type = next;
  resetBindings(keep);
}

/** 业务校验：名称必填；核心能力存在已启用模型但未绑定时给出提示（不阻断） */
function validate(): string[] {
  const warnings: string[] = [];
  if (form.type === 'repaint' && !form.model_bindings['video_repaint'] && (modelsByCap.value['video_repaint']?.length ?? 0) > 0) {
    warnings.push('转绘项目尚未绑定「视频转绘」模型，生成时将回退全局默认模型');
  }
  if (form.type === 'ai_video' && !form.model_bindings['video_gen'] && (modelsByCap.value['video_gen']?.length ?? 0) > 0) {
    warnings.push('AI 视频项目尚未绑定「视频生成」模型，生成时将回退全局默认模型');
  }
  return warnings;
}

async function save() {
  if (!form.name.trim()) {
    ElMessage.warning('请输入项目名称');
    return;
  }
  const warnings = validate();
  const bindings = Object.fromEntries(Object.entries(form.model_bindings).filter(([, id]) => id));
  const payload = {
    name: form.name.trim(),
    type: form.type,
    description: form.description || undefined,
    aspect_ratio: form.aspect_ratio,
    fps: form.fps,
    style_guide: form.style_guide || undefined,
    quality_target: form.quality_target,
    model_bindings: bindings,
  };
  try {
    if (editing.value) {
      await api.patch(`/projects/${editing.value.id}`, payload);
      ElMessage.success('已保存');
    } else {
      const created = await api.post<Project>('/projects', payload);
      ElMessage.success(`项目「${created.name}」已创建`);
      // 新项目设为当前项目：后续角色/场景/导演台等页面直接在该项目下工作
      await projectStore.load();
      projectStore.switchTo(created.id);
    }
    for (const w of warnings) ElMessage.warning(w);
    dialogVisible.value = false;
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

/** 进入项目：设为当前项目并跳到导演台 */
function enter(p: Project) {
  projectStore.switchTo(p.id);
  router.push('/director');
}

async function archive(p: Project) {
  await api.post(`/projects/${p.id}/archive`);
  ElMessage.success('已归档');
  await load();
  await projectStore.load();
}

async function duplicate(p: Project) {
  await api.post(`/projects/${p.id}/duplicate`);
  ElMessage.success('已复制');
  await load();
  await projectStore.load();
}

async function remove(p: Project) {
  await ElMessageBox.confirm(
    `确定删除项目「${p.name}」？项目下仍有角色、场景、资产、剧本、镜头、画布或时间线时会被拒绝删除。`,
    '删除确认',
    { type: 'warning' },
  );
  try {
    await api.delete(`/projects/${p.id}`);
    ElMessage.success('已删除');
    await load();
    await projectStore.load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>项目管理</h2>
      <el-button type="primary" @click="openCreate"><el-icon><Plus /></el-icon>&nbsp;新建项目</el-button>
    </div>
    <el-alert
      type="info" :closable="false" style="margin-bottom: 14px"
      title="角色、场景、资产、导演台、无限画布、剪辑台都基于当前项目工作。先创建项目并选择类型（AI 视频 / 视频转绘），可为项目配置专属的生成模型（之后可随时修改）。"
    />
    <div class="wb-card">
      <el-table v-loading="loading" :data="projects">
        <el-table-column prop="name" label="项目" min-width="170" />
        <el-table-column label="类型" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="row.type === 'repaint' ? 'warning' : 'primary'">{{ PROJECT_TYPE_LABEL[row.type] ?? row.type }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="description" label="描述" min-width="150" show-overflow-tooltip />
        <el-table-column prop="aspect_ratio" label="画幅" width="80" />
        <el-table-column prop="fps" label="帧率" width="70" />
        <el-table-column prop="quality_target" label="画质" width="80" />
        <el-table-column label="模型配置" min-width="200">
          <template #default="{ row }">
            <span style="font-size: 12px">{{ bindingsSummary(row) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">{{ row.status === 'active' ? '进行中' : '已归档' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="270" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="enter(row)">进入</el-button>
            <el-button size="small" text type="primary" @click="openEdit(row)">设置</el-button>
            <el-button size="small" text @click="duplicate(row)">复制</el-button>
            <el-button size="small" text @click="archive(row)" :disabled="row.status === 'archived'">归档</el-button>
            <el-button size="small" text type="danger" @click="remove(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="dialogVisible" :title="editing ? '项目设置' : '新建项目'" width="640">
      <el-form label-width="100">
        <el-form-item label="名称" required>
          <el-input v-model="form.name" placeholder="项目名称" maxlength="60" show-word-limit />
        </el-form-item>
        <el-form-item label="类型" required>
          <el-radio-group :model-value="form.type" @update:model-value="onTypeChange(String($event) as 'ai_video' | 'repaint')">
            <el-radio-button value="ai_video">AI 视频</el-radio-button>
            <el-radio-button value="repaint">视频转绘</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="类型说明">
          <span style="font-size: 12px; color: var(--el-text-color-secondary)">
            {{ form.type === 'repaint'
              ? '上传实拍/现有视频，用角色与造型做 AI 替换（人物替换、风格化、声音策略）'
              : '从剧本出发：分镜 → 首尾帧 → 镜头视频生成 → 剪辑成片' }}
          </span>
        </el-form-item>
        <el-form-item label="描述"><el-input v-model="form.description" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="画幅">
          <el-select v-model="form.aspect_ratio" style="width: 160px">
            <el-option v-for="r in ['16:9', '9:16', '1:1', '2.35:1']" :key="r" :label="r" :value="r" />
          </el-select>
          <el-select v-model="form.fps" style="width: 120px; margin-left: 10px">
            <el-option v-for="f in [24, 25, 30, 60]" :key="f" :label="`${f} fps`" :value="f" />
          </el-select>
        </el-form-item>
        <el-form-item label="画质目标">
          <el-select v-model="form.quality_target" style="width: 160px">
            <el-option v-for="q in ['720p', '1080p', '4K']" :key="q" :label="q" :value="q" />
          </el-select>
        </el-form-item>
        <el-form-item label="风格指南"><el-input v-model="form.style_guide" type="textarea" :rows="2" placeholder="整体风格、色调、参考" /></el-form-item>
        <el-divider style="margin: 8px 0 16px" />
        <el-form-item label="模型配置">
          <span style="font-size: 12px; color: var(--el-text-color-secondary)">项目专属模型；未绑定的能力使用「模型管理」中的全局默认模型，创建后可随时修改</span>
        </el-form-item>
        <el-form-item v-for="opt in capOptions" :key="opt.key" :label="opt.label">
          <el-select v-model="form.model_bindings[opt.key]" clearable placeholder="跟随全局默认" style="width: 320px">
            <el-option
              v-for="m in (modelsByCap[opt.key] ?? [])"
              :key="m.id"
              :label="opt.key === 'text' ? m.model_id : `${m.display_name}（${m.model_id}）`"
              :value="m.id"
            />
          </el-select>
          <span v-if="opt.hint" style="font-size: 12px; color: var(--el-text-color-secondary); margin-left: 10px">{{ opt.hint }}</span>
          <span v-if="!(modelsByCap[opt.key]?.length)" style="font-size: 12px; color: var(--el-text-color-secondary); margin-left: 10px">暂无已启用的该能力模型</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>
