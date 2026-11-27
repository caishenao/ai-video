<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, type ListResult } from '@/api/client';
import type { Project, GenerationTask } from '@/api/types';
import { useTaskStore } from '@/stores/tasks';
import { useProjectStore, PROJECT_TYPE_LABEL } from '@/stores/project';

const router = useRouter();
const taskStore = useTaskStore();
const projectStore = useProjectStore();

interface Stats {
  counts: Record<string, number>;
  tasks: Record<string, number>;
  storage_bytes: number;
  ffmpeg_available: boolean;
}

const stats = ref<Stats | null>(null);
const projects = ref<Project[]>([]);
const loading = ref(true);

onMounted(async () => {
  try {
    const [s, pr] = await Promise.all([
      api.get<Stats>('/admin/stats'),
      api.get<ListResult<Project>>('/projects'),
    ]);
    stats.value = s;
    projects.value = pr.items.slice(0, 5);
  } finally {
    loading.value = false;
  }
});

const recentTasks = () => taskStore.tasks.slice(0, 8);

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function taskTag(status: string): string {
  return { Succeeded: 'success', Failed: 'danger', Running: 'primary', Queued: 'info', Cancelled: 'warning' }[status] ?? 'info';
}

const quickEntries = [
  { title: '维护角色', desc: 'Identity / Look / Voice', icon: 'User', color: '#c88ab4', path: '/characters' },
  { title: '搭建白模场景', desc: 'Three.js 可编辑 3D', icon: 'OfficeBuilding', color: '#8ab6d8', path: '/scenes' },
  { title: '导演台', desc: '剧本 → 分镜 → 生成', icon: 'Film', color: '#fbbf24', path: '/director' },
  { title: '无限画布', desc: '节点 DAG 编排执行', icon: 'Share', color: '#9f7aea', path: '/canvas' },
  { title: '剪辑导出', desc: '时间线 / FFmpeg 成片', icon: 'Scissor', color: '#38b2ac', path: '/editor' },
  { title: '视频转绘', desc: '人物替换 / 声音策略', icon: 'Switch', color: '#ed8936', path: '/repaint' },
  { title: '长视频制作中心', desc: '计划 / 编排 / 成片交付', icon: 'VideoCamera', color: '#9b6cff', path: '/long-video' },
];

const statCards = () => [
  { label: '项目', value: stats.value?.counts.projects, color: 'rgba(109,141,255,0.2)', icon: 'Folder' },
  { label: '角色', value: stats.value?.counts.characters, color: 'rgba(200,138,180,0.2)', icon: 'User' },
  { label: '场景', value: stats.value?.counts.scenes, color: 'rgba(138,182,216,0.2)', icon: 'OfficeBuilding' },
  { label: '镜头', value: stats.value?.counts.shots, color: 'rgba(251,191,36,0.2)', icon: 'Film' },
  { label: '媒体资产', value: stats.value?.counts.media, color: 'rgba(139,92,246,0.2)', icon: 'Picture' },
  { label: '存储用量', value: fmtBytes(stats.value?.storage_bytes ?? 0), color: 'rgba(56,178,172,0.2)', icon: 'Coin' },
];
</script>

<template>
  <div v-loading="loading">
    <div class="page-title">
      <h2>工作台首页</h2>
      <el-button type="primary" @click="router.push('/projects')">
        <el-icon><Plus /></el-icon>&nbsp;新建项目
      </el-button>
    </div>

    <!-- Hero -->
    <div class="wb-hero" style="margin-bottom: 18px">
      <div style="position: relative">
        <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 8px">
          <span class="wb-hero-title">从创意到成片，一个工作台完成</span>
          <el-tag size="small" :type="stats?.ffmpeg_available ? 'success' : 'danger'" effect="plain">
            FFmpeg {{ stats?.ffmpeg_available ? '就绪' : '未安装' }}
          </el-tag>
        </div>
        <div class="wb-hero-desc">
          角色 Identity/Look/State 分层维护 · 结构化白模与自然语言编辑 · 剧本/分镜/镜头资产绑定 ·
          无限画布 DAG 执行 · 图生视频 · 时间线剪辑与 FFmpeg 导出
        </div>
        <div style="display: flex; gap: 10px; margin-top: 16px">
          <el-button type="primary" @click="router.push('/director')">进入导演台</el-button>
          <el-button @click="router.push('/canvas')">打开无限画布</el-button>
        </div>
      </div>
    </div>

    <!-- 统计 -->
    <div class="stat-grid" style="margin-bottom: 18px">
      <div v-for="c in statCards()" :key="c.label" class="stat-card" :style="{ '--chip-color': c.color }">
        <div style="display: flex; align-items: center; gap: 12px">
          <div :style="{ width: 38, height: 38, borderRadius: 10, background: c.color, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }">
            <el-icon :size="18" style="color: var(--wb-text)"><component :is="c.icon" /></el-icon>
          </div>
          <div>
            <div class="num" style="font-size: 21px">{{ c.value ?? '-' }}</div>
            <div class="label">{{ c.label }}</div>
          </div>
        </div>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 1fr 1.25fr; gap: 16px">
      <div class="wb-card">
        <h3>快速入口</h3>
        <div class="stat-grid" style="grid-template-columns: 1fr 1fr">
          <div
            v-for="e in quickEntries"
            :key="e.path"
            class="hover-lift"
            style="display: flex; gap: 11px; align-items: center; padding: 12px; border: 1px solid var(--wb-border); border-radius: 10px; cursor: pointer"
            @click="router.push(e.path)"
          >
            <div :style="{ width: 34, height: 34, borderRadius: 9, background: `${e.color}22`, border: `1px solid ${e.color}55`, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }">
              <el-icon :size="16" :color="e.color"><component :is="e.icon" /></el-icon>
            </div>
            <div style="min-width: 0">
              <div style="font-size: 13px; font-weight: 600; color: var(--wb-text)">{{ e.title }}</div>
              <div style="font-size: 11px; color: var(--wb-text-faint)">{{ e.desc }}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="wb-card">
        <h3>最近任务（实时推送）</h3>
        <el-table :data="recentTasks()" size="small" empty-text="暂无任务">
          <el-table-column prop="task_type" label="类型" width="175">
            <template #default="{ row }"><span class="mono">{{ row.task_type }}</span></template>
          </el-table-column>
          <el-table-column label="状态" width="105">
            <template #default="{ row }"><el-tag size="small" :type="taskTag(row.status)">{{ row.status }}</el-tag></template>
          </el-table-column>
          <el-table-column label="进度" min-width="140">
            <template #default="{ row }"><el-progress :percentage="row.progress" :stroke-width="8" /></template>
          </el-table-column>
          <el-table-column prop="stage" label="阶段" min-width="110" />
        </el-table>
        <el-button text type="primary" style="margin-top: 8px" @click="router.push('/tasks')">查看全部 →</el-button>
      </div>
    </div>

    <div class="wb-card" style="margin-top: 16px">
      <h3>最近项目</h3>
      <el-table :data="projects" size="small" @row-click="(row: Project) => { projectStore.switchTo(row.id); router.push('/director'); }">
        <el-table-column prop="name" label="项目" min-width="200" />
        <el-table-column label="类型" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="row.type === 'repaint' ? 'warning' : 'primary'">{{ PROJECT_TYPE_LABEL[row.type] ?? row.type }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="aspect_ratio" label="画幅" width="90" />
        <el-table-column prop="fps" label="帧率" width="80" />
        <el-table-column label="状态" width="100">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">{{ row.status === 'active' ? '进行中' : '已归档' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="style_guide" label="风格指南" min-width="180" show-overflow-tooltip />
      </el-table>
    </div>
  </div>
</template>
