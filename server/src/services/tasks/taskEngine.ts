/**
 * 统一任务系统。
 * 状态机：Draft -> Validating -> Queued -> Running -> Succeeded/Failed/Cancelled/PartialSucceeded
 * - 队列分类（CPU-MEDIA / GPU-IMAGE / GPU-VIDEO ...）与并发上限
 * - 输入快照不可变；日志/进度/阶段可查询；SSE 实时推送
 * - 取消、重试、幂等键；服务重启后 Running 任务标记失败（可重试）
 * 生产环境：Celery/RabbitMQ 或 Temporal + Redis，接口不变。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { emit } from '../../core/events.js';
import { QUEUE_CONCURRENCY } from '../../config.js';
import { pipelineStore } from '../director/productionProfile.js';
import type { GenerationTask } from '../../domain/types.js';

export interface TaskContext {
  readonly task: GenerationTask;
  setProgress(progress: number, stage?: string): void;
  log(message: string, level?: 'info' | 'warn' | 'error'): void;
  cancelled(): boolean;
  throwIfCancelled(): void;
}

type TaskHandler = (ctx: TaskContext, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

const handlers = new Map<string, TaskHandler>();

export function registerHandler(taskType: string, queue: string, fn: TaskHandler): void {
  handlers.set(taskType, fn);
  queueByType.set(taskType, queue);
}

const queueByType = new Map<string, string>();

const runningCount = new Map<string, number>();
const cancelFlags = new Set<string>();

export function taskStore() {
  return col<GenerationTask>('generation_tasks');
}

export function submitTask(opts: {
  task_type: string;
  queue?: string;
  input: Record<string, unknown>;
  project_id?: string | null;
  idempotency_key?: string;
  provider_id?: string | null;
  model_id?: string | null;
  max_retries?: number;
  cost_estimate?: number;
}): GenerationTask {
  // 幂等：同键未完成任务直接复用
  if (opts.idempotency_key) {
    const existing = taskStore()
      .find((t) => t.idempotency_key === opts.idempotency_key && ['Queued', 'Running', 'Validating'].includes(t.status))
      .at(0);
    if (existing) return existing;
  }
  const queue = opts.queue ?? queueByType.get(opts.task_type) ?? 'CPU-MEDIA';
  const task: GenerationTask = {
    id: newId('task'),
    created_at: nowIso(),
    updated_at: nowIso(),
    task_type: opts.task_type,
    queue,
    status: 'Queued',
    progress: 0,
    project_id: opts.project_id ?? null,
    input_snapshot: structuredClone(opts.input),
    output_media_ids: [],
    error: null,
    retry_count: 0,
    max_retries: opts.max_retries ?? 1,
    idempotency_key: opts.idempotency_key,
    provider_id: opts.provider_id ?? null,
    model_id: opts.model_id ?? null,
    worker: null,
    logs: [{ ts: nowIso(), level: 'info', message: `任务创建，进入队列 ${queue}` }],
    started_at: null,
    finished_at: null,
    cost_estimate: opts.cost_estimate ?? 0,
  };
  taskStore().insert(task);
  emit('task:update', { id: task.id, status: task.status, task_type: task.task_type, progress: 0 }, `task:${task.id}`);
  emit('task:update', { id: task.id, status: task.status, task_type: task.task_type, progress: 0 });
  setImmediate(() => pump());
  return task;
}

export function pump(): void {
  const tasks = taskStore().all();
  const queued = tasks.filter((t) => t.status === 'Queued').sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const task of queued) {
    const limit = QUEUE_CONCURRENCY[task.queue] ?? 1;
    const cur = runningCount.get(task.queue) ?? 0;
    if (cur >= limit) continue;
    void runTask(task.id);
  }
}

async function runTask(taskId: string): Promise<void> {
  const task = taskStore().get(taskId);
  if (!task || task.status !== 'Queued') return;
  const queue = task.queue;
  runningCount.set(queue, (runningCount.get(queue) ?? 0) + 1);
  cancelFlags.delete(taskId);

  const ctx: TaskContext = {
    task,
    setProgress(progress, stage) {
      const t = taskStore().get(taskId);
      if (!t) return;
      taskStore().update(taskId, { progress: Math.max(0, Math.min(100, Math.round(progress))), stage: stage ?? t.stage });
      emit('task:update', { id: taskId, status: taskStore().get(taskId)!.status, progress, stage }, `task:${taskId}`);
      emit('task:update', { id: taskId, status: taskStore().get(taskId)!.status, progress, stage });
    },
    log(message, level = 'info') {
      const t = taskStore().get(taskId);
      if (!t) return;
      const logs = [...t.logs, { ts: nowIso(), level, message }].slice(-200);
      taskStore().update(taskId, { logs });
      emit('task:log', { id: taskId, level, message }, `task:${taskId}`);
    },
    cancelled() {
      return cancelFlags.has(taskId) || taskStore().get(taskId)?.status === 'Cancelled';
    },
    throwIfCancelled() {
      if (this.cancelled()) throw new CancelledError();
    },
  };

  try {
    taskStore().update(taskId, { status: 'Running', started_at: nowIso(), stage: '初始化' });
    emit('task:update', { id: taskId, status: 'Running' }, `task:${taskId}`);
    emit('task:update', { id: taskId, status: 'Running' });

    const handler = handlers.get(task.task_type);
    if (!handler) throw new Error(`没有注册任务处理器: ${task.task_type}`);
    const input = (taskStore().get(taskId) ?? task).input_snapshot;
    const result = await handler(ctx, input);
    const outIds = (result.output_media_ids as string[] | undefined) ?? [];
    taskStore().update(taskId, {
      status: 'Succeeded',
      progress: 100,
      stage: '完成',
      result,
      output_media_ids: outIds,
      finished_at: nowIso(),
    });
    ctx.log('任务成功');
  } catch (err) {
    const cur = taskStore().get(taskId);
    if (!cur) return;
    if (err instanceof CancelledError || cancelFlags.has(taskId)) {
      taskStore().update(taskId, { status: 'Cancelled', finished_at: nowIso(), stage: '已取消' });
      emit('task:update', { id: taskId, status: 'Cancelled' }, `task:${taskId}`);
      emit('task:update', { id: taskId, status: 'Cancelled' });
    } else {
      const message = (err as Error).message ?? String(err);
      const canRetry = cur.retry_count < cur.max_retries;
      if (canRetry) {
        taskStore().update(taskId, { retry_count: cur.retry_count + 1, status: 'Queued', stage: '等待重试' });
        ctx.log(`任务失败将重试（第 ${cur.retry_count + 1} 次）：${message}`, 'warn');
        setImmediate(() => pump());
        runningCount.set(queue, Math.max(0, (runningCount.get(queue) ?? 1) - 1));
        return;
      }
      taskStore().update(taskId, {
        status: 'Failed',
        error: { code: 'TASK_FAILED', message: message.slice(0, 800) },
        finished_at: nowIso(),
        stage: '失败',
      });
      emit('task:update', { id: taskId, status: 'Failed', error: message }, `task:${taskId}`);
      emit('task:update', { id: taskId, status: 'Failed', error: message });
    }
  } finally {
    runningCount.set(queue, Math.max(0, (runningCount.get(queue) ?? 1) - 1));
    setImmediate(() => pump());
  }
}

export class CancelledError extends Error {
  constructor() {
    super('任务已取消');
  }
}

export function cancelTask(taskId: string): boolean {
  const task = taskStore().get(taskId);
  if (!task) return false;
  if (task.status === 'Queued' || task.status === 'Validating' || task.status === 'Draft') {
    cancelFlags.add(taskId);
    taskStore().update(taskId, { status: 'Cancelled', finished_at: nowIso(), stage: '已取消' });
    emit('task:update', { id: taskId, status: 'Cancelled' }, `task:${taskId}`);
    emit('task:update', { id: taskId, status: 'Cancelled' });
    return true;
  }
  if (task.status === 'Running') {
    cancelFlags.add(taskId);
    return true; // handler 在检查点自行抛出
  }
  return false;
}

export function retryTask(taskId: string): GenerationTask | undefined {
  const task = taskStore().get(taskId);
  if (!task) return undefined;
  if (!['Failed', 'Cancelled'].includes(task.status)) return task;
  return taskStore().update(taskId, {
    status: 'Queued',
    error: null,
    stage: '重新排队',
    retry_count: 0,
    logs: [...task.logs, { ts: nowIso(), level: 'info', message: '人工重试，重新排队' }],
  });
}

/** 服务启动时恢复任务状态：Running/Queued 中断任务标记失败（可重试） */
export function recoverTasksOnBoot(): void {
  const interrupted = taskStore().find((t) => ['Running', 'Queued', 'Validating', 'Draft'].includes(t.status));
  for (const t of interrupted) {
    taskStore().update(t.id, {
      status: 'Failed',
      error: { code: 'SERVER_RESTART', message: '服务重启导致任务中断，可重试（已完成产物已保留）' },
      finished_at: nowIso(),
      stage: '中断',
    });
    // 关联的导演台流水线同步标记为失败（可重跑），避免 UI 停留在 RUNNING
    const pipelineId = (t.input_snapshot as { pipeline_id?: string } | undefined)?.pipeline_id;
    if (pipelineId) {
      try {
        const p = pipelineStore().get(pipelineId);
        if (p && ['RUNNING', 'QUEUED', 'PAUSED'].includes(p.status)) {
          pipelineStore().update(pipelineId, {
            status: 'FAILED',
            errors: [
              ...(p.errors ?? []),
              { code: 'SERVER_RESTART', message: '服务重启导致流水线中断，可重跑当前阶段（已完成产物已保留）' },
            ],
          });
        }
      } catch { /* ignore */ }
    }
  }
  if (interrupted.length) console.log(`[tasks] 已将 ${interrupted.length} 个中断任务标记为失败（可重试）`);
}

export function taskById(id: string): GenerationTask | undefined {
  return taskStore().get(id);
}
