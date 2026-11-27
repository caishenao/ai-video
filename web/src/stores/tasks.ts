import { defineStore } from 'pinia';
import { api, subscribeTasks, type ListResult } from '@/api/client';
import type { GenerationTask } from '@/api/types';

/** 全局任务中心 store：SSE 实时更新 + 拉取兜底 */
export const useTaskStore = defineStore('tasks', {
  state: () => ({
    tasks: [] as GenerationTask[],
    runningCount: 0,
    unsubscribe: null as null | (() => void),
    _started: false,
  }),
  actions: {
    async refresh() {
      const res = await api.get<ListResult<GenerationTask>>('/tasks?page_size=100');
      this.tasks = res.items;
      this.runningCount = res.items.filter((t) => t.status === 'Running' || t.status === 'Queued').length;
    },
    start() {
      if (this._started) return;
      this._started = true;
      void this.refresh();
      this.unsubscribe = subscribeTasks((ev) => {
        if (ev.type !== 'task:update') return;
        const d = ev.data as { id: string; status?: string; progress?: number; stage?: string; error?: string };
        const idx = this.tasks.findIndex((t) => t.id === d.id);
        if (idx >= 0) {
          const t = this.tasks[idx];
          if (d.status != null) t.status = d.status;
          if (d.progress != null) t.progress = d.progress;
          if (d.stage != null) t.stage = d.stage;
          if (d.error) t.error = { code: 'TASK_FAILED', message: d.error };
        } else {
          void this.refresh();
        }
        this.runningCount = this.tasks.filter((t) => t.status === 'Running' || t.status === 'Queued').length;
      });
    },
    async cancel(id: string) {
      await api.post(`/tasks/${id}/cancel`);
      void this.refresh();
    },
    async retry(id: string) {
      await api.post(`/tasks/${id}/retry`);
      void this.refresh();
    },
  },
});
