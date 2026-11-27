import { createRouter, createWebHistory } from 'vue-router';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'dashboard', component: () => import('@/views/DashboardView.vue'), meta: { title: '工作台首页' } },
    { path: '/projects', name: 'projects', component: () => import('@/views/ProjectsView.vue'), meta: { title: '项目管理' } },
    { path: '/characters', name: 'characters', component: () => import('@/views/CharactersView.vue'), meta: { title: '角色管理' } },
    { path: '/scenes', name: 'scenes', component: () => import('@/views/ScenesView.vue'), meta: { title: '场景管理' } },
    { path: '/assets', name: 'assets', component: () => import('@/views/AssetsView.vue'), meta: { title: '资产管理' } },
    { path: '/director', name: 'director', component: () => import('@/views/DirectorView.vue'), meta: { title: '导演台' } },
    { path: '/long-video', name: 'longvideo', component: () => import('@/views/LongVideoView.vue'), meta: { title: '长视频制作中心' } },
    { path: '/long-video/:id', name: 'longvideoDetail', component: () => import('@/views/LongVideoDetail.vue'), meta: { title: '长视频制作' } },
    { path: '/canvas', name: 'canvas', component: () => import('@/views/CanvasView.vue'), meta: { title: '无限画布' } },
    { path: '/repaint', name: 'repaint', component: () => import('@/views/RepaintView.vue'), meta: { title: '视频转绘' } },
    { path: '/editor', name: 'editor', component: () => import('@/views/EditorView.vue'), meta: { title: '剪辑台' } },
    { path: '/models', name: 'models', component: () => import('@/views/ModelsView.vue'), meta: { title: '模型管理' } },
    { path: '/tasks', name: 'tasks', component: () => import('@/views/TasksView.vue'), meta: { title: '任务中心' } },
    { path: '/admin', name: 'admin', component: () => import('@/views/AdminView.vue'), meta: { title: '系统管理' } },
  ],
});

export default router;
