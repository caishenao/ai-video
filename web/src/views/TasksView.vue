<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '@/api/client';
import type { GenerationTask } from '@/api/types';
import { useTaskStore } from '@/stores/tasks';

const taskStore = useTaskStore();
const tasks = ref<GenerationTask[]>([]);
const loading = ref(false);
const status = ref('');
const taskType = ref('');
const logTask = ref<GenerationTask | null>(null);
const logVisible = ref(false);

const TYPES = ['', 'image.generate', 'video.generate', 'audio.tts', 'script.generate', 'scene.generate', 'scene.nl_operations', 'scene.render_view', 'canvas.execute', 'timeline.render', 'video.repaint', 'character.ingest', 'media.gen3d'];
const STATUSES = ['', 'Queued', 'Running', 'Succeeded', 'Failed', 'Cancelled'];

async function load() {
  loading.value = true;
  try {
    const qs = new URLSearchParams({ page_size: '60' });
    if (status.value) qs.set('status', status.value);
    if (taskType.value) qs.set('task_type', taskType.value);
    const res = await api.get<{ items: GenerationTask[] }>(`/tasks?${qs.toString()}`);
    tasks.value = res.items;
  } finally {
    loading.value = false;
  }
}

onMounted(load);

async function openLogs(t: GenerationTask) {
  const fresh = await api.get<GenerationTask>(`/tasks/${t.id}`);
  logTask.value = fresh;
  logVisible.value = true;
}

async function cancel(t: GenerationTask) {
  await taskStore.cancel(t.id);
  ElMessage.success('已请求取消');
  await load();
}

async function retry(t: GenerationTask) {
  await taskStore.retry(t.id);
  ElMessage.success('已重新排队');
  await load();
}

function tagType(s: string): string {
  return { Succeeded: 'success', Failed: 'danger', Running: 'primary', Queued: 'info', Cancelled: 'warning', Validating: 'info' }[s] ?? 'info';
}

function fmtTime(t?: string | null): string {
  return t ? new Date(t).toLocaleTimeString('zh-CN') : '—';
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>任务中心</h2>
      <el-button @click="load"><el-icon><Refresh /></el-icon>&nbsp;刷新</el-button>
    </div>

    <div class="toolbar">
      <el-select v-model="status" placeholder="全部状态" clearable style="width: 150px" @change="load">
        <el-option v-for="s in STATUSES" :key="s" :label="s || '全部状态'" :value="s" />
      </el-select>
      <el-select v-model="taskType" placeholder="全部类型" clearable style="width: 220px" @change="load">
        <el-option v-for="t in TYPES" :key="t" :label="t || '全部类型'" :value="t" />
      </el-select>
      <span style="color: var(--wb-text-dim); font-size: 12px">
        进行中 {{ taskStore.runningCount }} 个 · SSE 实时推送已连接
      </span>
    </div>

    <div class="wb-card">
      <el-table v-loading="loading" :data="tasks" size="small">
        <el-table-column label="任务" min-width="220">
          <template #default="{ row }">
            <div style="font-family: monospace; font-size: 12px">{{ row.id.slice(0, 18) }}</div>
            <div>{{ row.task_type }}</div>
          </template>
        </el-table-column>
        <el-table-column prop="queue" label="队列" width="100" />
        <el-table-column label="状态" width="110">
          <template #default="{ row }">
            <el-tag size="small" :type="tagType(row.status)">{{ row.status }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="进度" min-width="160">
          <template #default="{ row }">
            <el-progress :percentage="row.progress" :stroke-width="8" :status="row.status === 'Failed' ? 'exception' : row.status === 'Succeeded' ? 'success' : undefined" />
          </template>
        </el-table-column>
        <el-table-column prop="stage" label="阶段" min-width="130" show-overflow-tooltip />
        <el-table-column label="重试" width="70">
          <template #default="{ row }">{{ row.retry_count }}/{{ row.max_retries }}</template>
        </el-table-column>
        <el-table-column label="开始" width="90">
          <template #default="{ row }">{{ fmtTime(row.started_at) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="200" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="openLogs(row)">日志</el-button>
            <el-button v-if="['Queued', 'Running'].includes(row.status)" size="small" text type="warning" @click="cancel(row)">取消</el-button>
            <el-button v-if="['Failed', 'Cancelled'].includes(row.status)" size="small" text type="primary" @click="retry(row)">重试</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-drawer v-model="logVisible" :title="`任务日志 ${logTask?.id.slice(0, 16) ?? ''}`" size="520">
      <template v-if="logTask">
        <el-descriptions :column="2" border size="small" style="margin-bottom: 14px">
          <el-descriptions-item label="类型">{{ logTask.task_type }}</el-descriptions-item>
          <el-descriptions-item label="状态"><el-tag size="small" :type="tagType(logTask.status)">{{ logTask.status }}</el-tag></el-descriptions-item>
          <el-descriptions-item label="队列">{{ logTask.queue }}</el-descriptions-item>
          <el-descriptions-item label="幂等键">{{ logTask.idempotency_key ?? '—' }}</el-descriptions-item>
        </el-descriptions>
        <el-alert v-if="logTask.error" type="error" :title="logTask.error.message" style="margin-bottom: 12px" :closable="false" />
        <div v-if="logTask.result && Object.keys(logTask.result).length" class="wb-card" style="padding: 10px">
          <h3>结果</h3>
          <pre style="font-size: 11px; color: var(--wb-text-dim); white-space: pre-wrap; margin: 0">{{ JSON.stringify(logTask.result, null, 2).slice(0, 1500) }}</pre>
        </div>
        <el-timeline>
          <el-timeline-item v-for="(l, i) in logTask.logs" :key="i" :timestamp="new Date(l.ts).toLocaleTimeString('zh-CN')" :type="l.level === 'error' ? 'danger' : l.level === 'warn' ? 'warning' : 'primary'">
            {{ l.message }}
          </el-timeline-item>
        </el-timeline>
      </template>
    </el-drawer>
  </div>
</template>
