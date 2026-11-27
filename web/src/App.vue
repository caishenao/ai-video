<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useTaskStore } from '@/stores/tasks';
import { useProjectStore, PROJECT_TYPE_LABEL } from '@/stores/project';
import { useTheme } from '@/theme';

const route = useRoute();
const router = useRouter();
const taskStore = useTaskStore();
const projectStore = useProjectStore();
const { theme, toggle: toggleTheme } = useTheme();

const menus = [
  { path: '/', title: '工作台首页', icon: 'HomeFilled' },
  { path: '/projects', title: '项目管理', icon: 'Folder' },
  { path: '/characters', title: '角色管理', icon: 'User' },
  { path: '/scenes', title: '场景管理', icon: 'OfficeBuilding' },
  { path: '/assets', title: '资产管理', icon: 'Box' },
  { path: '/director', title: '导演台', icon: 'Film' },
  { path: '/long-video', title: '长视频制作中心', icon: 'VideoCamera' },
  { path: '/canvas', title: '无限画布', icon: 'Share' },
  { path: '/repaint', title: '视频转绘', icon: 'Switch' },
  { path: '/editor', title: '剪辑台', icon: 'Scissor' },
  { path: '/models', title: '模型管理', icon: 'Cpu' },
  { path: '/tasks', title: '任务中心', icon: 'List' },
  { path: '/admin', title: '系统管理', icon: 'Setting' },
];

const active = computed(() => route.path);
const currentTitle = computed(() => (route.meta.title as string) ?? '');

onMounted(() => {
  taskStore.start();
  void projectStore.load();
});
</script>

<template>
  <div class="wb-layout">
    <aside class="wb-aside">
      <div class="wb-logo">
        <div class="wb-logo-mark">AI</div>
        <div>
          <div class="wb-logo-title">AI 视频工作台</div>
          <div class="wb-logo-sub">AI VIDEO WORKBENCH · V0.1</div>
        </div>
      </div>
      <nav class="wb-menu">
        <router-link
          v-for="m in menus"
          :key="m.path"
          :to="m.path"
          class="wb-menu-item"
          :class="{ active: active === m.path }"
        >
          <el-icon><component :is="m.icon" /></el-icon>
          <span>{{ m.title }}</span>
        </router-link>
      </nav>
    </aside>
    <div class="wb-main">
      <header class="wb-header">
        <div class="wb-header-title">{{ currentTitle }}</div>
        <div style="display: flex; align-items: center; gap: 14px">
          <!-- 全局当前项目：角色/场景/资产/导演台/画布/剪辑台均基于该项目工作 -->
          <el-select
            :model-value="projectStore.currentId"
            placeholder="选择当前项目"
            size="small"
            style="width: 220px"
            filterable
            @update:model-value="projectStore.switchTo(String($event))"
          >
            <el-option v-for="p in projectStore.projects" :key="p.id" :label="p.name" :value="p.id" :disabled="p.status !== 'active'">
              <span style="display: inline-flex; align-items: center; gap: 8px">
                <span>{{ p.name }}</span>
                <el-tag size="small" effect="plain" :type="p.type === 'repaint' ? 'warning' : 'primary'">{{ PROJECT_TYPE_LABEL[p.type] ?? p.type }}</el-tag>
              </span>
            </el-option>
          </el-select>
          <el-tooltip :content="theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'" placement="bottom">
            <button class="wb-theme-toggle" type="button" @click="toggleTheme">
              <el-icon :size="16"><Sunny v-if="theme === 'dark'" /><Moon v-else /></el-icon>
            </button>
          </el-tooltip>
          <el-badge :value="taskStore.runningCount" :hidden="taskStore.runningCount === 0">
            <el-button text @click="router.push('/tasks')">
              <el-icon><List /></el-icon>&nbsp;任务
            </el-button>
          </el-badge>
          <el-tag size="small" type="info" effect="plain">admin</el-tag>
        </div>
      </header>
      <main class="wb-page" :class="{ nopad: route.path === '/canvas' || route.path === '/editor' }">
        <router-view />
      </main>
    </div>
  </div>
</template>
