import { api } from '@/api/client';
import type { GenerationTask } from '@/api/types';

export const isPending = (status?: string) => status === 'Queued' || status === 'Running' || status === 'Validating';

export async function followDirectorTask(taskId: string, active: () => boolean, progress?: (task: GenerationTask) => void) {
  while (active()) {
    const task = await api.get<GenerationTask>('/tasks/' + taskId);
    if (!active()) return;
    progress?.(task);
    if (!isPending(task.status)) {
      if (task.status === 'Succeeded' || task.status === 'PartialSucceeded') return task;
      throw new Error(task.error?.message || (task.status === 'Cancelled' ? '任务已取消' : '生成任务失败'));
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}
