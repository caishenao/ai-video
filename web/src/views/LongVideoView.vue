<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '@/api/client';

interface LvpProject {
  id: string; name: string; description?: string; status: string; mode: string;
  aspect_ratio: string; resolution: string; fps: number;
  target_duration_frames: number;
  durations?: { target_seconds: number; planned_seconds: number; approved_seconds: number; timeline_seconds: number };
  progress?: { total: number; succeeded: number; needs_review: number; failed: number; running: number; pending: number };
  updated_at: string;
}

const router = useRouter();
const projects = ref<LvpProject[]>([]);
const loading = ref(false);
const wizard = ref(false);
const creating = ref(false);

const STATUS_TAG: Record<string, string> = {
  DRAFT: 'info', PLANNED: 'primary', GENERATING: 'warning', REVIEWING: 'warning', PARTIAL: 'warning',
  EDITING: 'primary', RENDERING: 'warning', COMPLETED: 'success', PAUSED: 'info', FAILED: 'danger', ARCHIVED: 'info',
};

const form = reactive({
  name: '', description: '', brief: '',
  target_duration_seconds: 180,
  preset: '180',
  aspect_ratio: '16:9', fps: 24, resolution: '1080p', mode: 'hybrid',
  style_guide: '', review_policy: 'manual',
});

async function load() {
  loading.value = true;
  try {
    const res = await api.get<{ items: LvpProject[] }>('/long-video/projects');
    projects.value = res.items;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function openWizard() {
  Object.assign(form, { name: '', description: '', brief: '', target_duration_seconds: 180, preset: '180', aspect_ratio: '16:9', fps: 24, resolution: '1080p', mode: 'hybrid', style_guide: '', review_policy: 'manual' });
  wizard.value = true;
}

function applyPreset(v: string) {
  if (v !== 'custom') form.target_duration_seconds = parseInt(v, 10);
}

async function create() {
  if (!form.name.trim()) {
    ElMessage.warning('请输入项目名称');
    return;
  }
  creating.value = true;
  try {
    const p = await api.post<LvpProject>('/long-video/projects', {
      name: form.name,
      description: form.description,
      brief: form.brief,
      target_duration_seconds: form.target_duration_seconds,
      aspect_ratio: form.aspect_ratio,
      fps: form.fps,
      resolution: form.resolution,
      mode: form.mode,
      style_guide: form.style_guide,
      review_policy: form.review_policy,
    });
    ElMessage.success('长视频项目已创建（目标时长已按帧固化）');
    wizard.value = false;
    await router.push(`/long-video/${p.id}`);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    creating.value = false;
  }
}

async function archive(p: LvpProject) {
  await ElMessageBox.confirm(`归档项目「${p.name}」？归档后只读。`, '确认', { type: 'warning' });
  await api.patch(`/long-video/projects/${p.id}`, { status: 'ARCHIVED' });
  await load();
}

function fmtDur(sec?: number): string {
  if (sec == null) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}

function pct(p?: LvpProject['progress']): number {
  if (!p || p.total === 0) return 0;
  return Math.round(((p.succeeded + p.failed) / p.total) * 100);
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>长视频制作中心</h2>
      <el-button type="primary" @click="openWizard"><el-icon><Plus /></el-icon>&nbsp;新建长视频项目</el-button>
    </div>

    <el-alert type="info" :closable="false" style="margin-bottom: 14px"
      title="长视频 = 结构化计划（章节/场景/镜头）+ 镜头级生成版本 + 连续性管理 + 审核门 + 帧级时间线 + FFmpeg 渲染。目标时长 ≠ 单次模型生成时长；重生成不覆盖历史版本。" />

    <div class="wb-card">
      <el-table v-loading="loading" :data="projects" @row-click="(row: LvpProject) => router.push(`/long-video/${row.id}`)" style="cursor: pointer">
        <el-table-column prop="name" label="项目" min-width="200" />
        <el-table-column label="状态" width="110">
          <template #default="{ row }"><el-tag size="small" :type="STATUS_TAG[row.status] ?? 'info'">{{ row.status }}</el-tag></template>
        </el-table-column>
        <el-table-column label="目标时长" width="110">
          <template #default="{ row }">{{ fmtDur(row.durations?.target_seconds) }}</template>
        </el-table-column>
        <el-table-column label="计划/审核时长" width="140">
          <template #default="{ row }">
            <span class="mono">{{ fmtDur(row.durations?.planned_seconds) }} / {{ fmtDur(row.durations?.approved_seconds) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="生产进度" min-width="180">
          <template #default="{ row }">
            <el-progress :percentage="pct(row.progress)" :stroke-width="8" />
            <div style="font-size: 11px; color: var(--wb-text-faint); margin-top: 2px">
              {{ row.progress?.total ?? 0 }} 镜头 · 通过 {{ row.progress?.succeeded ?? 0 }} · 待审 {{ row.progress?.needs_review ?? 0 }} · 失败 {{ row.progress?.failed ?? 0 }}
            </div>
          </template>
        </el-table-column>
        <el-table-column prop="aspect_ratio" label="画幅" width="80" />
        <el-table-column prop="resolution" label="规格" width="80" />
        <el-table-column label="操作" width="110" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click.stop="router.push(`/long-video/${row.id}`)">制作</el-button>
            <el-button size="small" text @click.stop="archive(row)" :disabled="row.status === 'ARCHIVED'">归档</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 新建向导 -->
    <el-dialog v-model="wizard" title="新建长视频项目" width="640">
      <el-form label-width="105" size="small">
        <el-form-item label="项目名称"><el-input v-model="form.name" placeholder="如：霓虹之下" /></el-form-item>
        <el-form-item label="创作简报"><el-input v-model="form.brief" type="textarea" :rows="3" placeholder="故事创意 / 小说片段 / 人物关系；AI 将据此生成结构化计划" /></el-form-item>
        <el-form-item label="目标时长">
          <el-select v-model="form.preset" style="width: 130px" @change="applyPreset">
            <el-option label="30 秒" value="30" />
            <el-option label="60 秒" value="60" />
            <el-option label="3 分钟" value="180" />
            <el-option label="5 分钟" value="300" />
            <el-option label="自定义" value="custom" />
          </el-select>
          <el-input-number v-model="form.target_duration_seconds" :min="10" :max="3600" :step="10" style="width: 150px; margin-left: 10px" />
          <span style="font-size: 11px; color: var(--wb-text-faint); margin-left: 8px">秒（期望长度，非单次生成时长）</span>
        </el-form-item>
        <el-form-item label="画幅/规格">
          <el-select v-model="form.aspect_ratio" style="width: 110px">
            <el-option v-for="a in ['16:9', '9:16', '1:1']" :key="a" :label="a" :value="a" />
          </el-select>
          <el-select v-model="form.resolution" style="width: 110px; margin-left: 8px">
            <el-option v-for="r in ['720p', '1080p', '4K']" :key="r" :label="r" :value="r" />
          </el-select>
          <el-select v-model="form.fps" style="width: 110px; margin-left: 8px">
            <el-option v-for="f in [24, 25, 30]" :key="f" :label="`${f} fps`" :value="f" />
          </el-select>
        </el-form-item>
        <el-form-item label="制作模式">
          <el-select v-model="form.mode" style="width: 220px">
            <el-option label="混合模式（AI 规划 + 人工审核）" value="hybrid" />
            <el-option label="自动导演（快速初稿）" value="auto" />
            <el-option label="人工导演（全手动控制）" value="manual" />
          </el-select>
        </el-form-item>
        <el-form-item label="审核策略">
          <el-select v-model="form.review_policy" style="width: 220px">
            <el-option label="人工确认后进入时间线" value="manual" />
            <el-option label="QC 全 PASS 自动通过" value="auto_pass_low_risk" />
          </el-select>
        </el-form-item>
        <el-form-item label="风格指南"><el-input v-model="form.style_guide" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="wizard = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="create">创建项目</el-button>
      </template>
    </el-dialog>
  </div>
</template>
