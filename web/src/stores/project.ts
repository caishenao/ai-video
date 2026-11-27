import { defineStore } from 'pinia';
import { api, type ListResult } from '@/api/client';
import type { Project } from '@/api/types';

const CURRENT_KEY = 'wb.currentProjectId';

/** 项目类型展示名 */
export const PROJECT_TYPE_LABEL: Record<string, string> = {
  ai_video: 'AI 视频',
  repaint: '视频转绘',
};

/**
 * 全局项目 store：「当前项目」是角色 / 场景 / 资产 / 导演台 / 无限画布 / 剪辑台的共同上下文。
 * 选中项持久化到 localStorage，切换项目后各业务页通过 watch(currentId) 重新加载各自数据。
 */
export const useProjectStore = defineStore('projects', {
  state: () => ({
    projects: [] as Project[],
    currentId: localStorage.getItem(CURRENT_KEY) ?? '',
    loaded: false,
    loading: false,
  }),
  getters: {
    /** 当前项目（未选择或已失效时为 null，业务页据此显示引导态） */
    current(state): Project | null {
      return state.projects.find((p) => p.id === state.currentId) ?? null;
    },
    currentTypeLabel(): string {
      return this.current ? PROJECT_TYPE_LABEL[this.current.type] ?? this.current.type : '';
    },
  },
  actions: {
    async load() {
      this.loading = true;
      try {
        const res = await api.get<ListResult<Project>>('/projects?page_size=200');
        this.projects = res.items;
        // 恢复持久化的选中项；失效（已删除）或未选择时回退第一个进行中的项目
        if (!this.projects.some((p) => p.id === this.currentId)) {
          this.currentId = this.projects.find((p) => p.status === 'active')?.id ?? this.projects[0]?.id ?? '';
        }
        localStorage.setItem(CURRENT_KEY, this.currentId);
        this.loaded = true;
      } finally {
        this.loading = false;
      }
    },
    /** 切换当前项目（顶栏选择器 / 项目列表快捷进入共用） */
    switchTo(id: string) {
      if (!id || id === this.currentId) return;
      this.currentId = id;
      localStorage.setItem(CURRENT_KEY, id);
    },
    /** 当前项目是否绑定了某能力的模型（业务页提示用） */
    bindingOf(capability: string): string {
      return this.current?.model_bindings?.[capability as keyof NonNullable<Project['model_bindings']>] ?? '';
    },
  },
});
