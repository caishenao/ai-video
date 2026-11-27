/**
 * 编排引擎 —— PRD §4.1 步骤7 / §5.11 / orchestration_job。
 * - 按计划批量提交镜头生成；无依赖镜头按队列并发调度（不超配）
 * - 暂停=取消尚未调度任务（运行中继续）；恢复=重新提交剩余镜头
 * - 断点恢复：进度从持久化状态聚合，重启后未完成任务标记失败可重试（taskEngine 负责）
 * - 上游重生成影响范围：状态依赖下游标记需复核（RECHECK），Extend 下游才标记需重建
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { emit } from '../../core/events.js';
import { cancelTask, taskStore } from '../tasks/taskEngine.js';
import { getProject, shotsOfPlan, aggregateShotProgress } from './plan.js';
import { createGeneration, submitGenerationTask } from './shoot.js';
import type { GenStrategy, LongVideoProject, OrchestrationJob, VideoGeneration, VideoShot } from '../../domain/lvp.js';

export function startOrchestration(projectId: string): OrchestrationJob {
  const project = getProject(projectId);
  if (!project.active_plan_version_id) throw new Error('请先生成并确认制作计划');
  const shots = shotsOfPlan(project.active_plan_version_id).filter((s) => s.status !== 'CANCELLED');
  if (shots.length === 0) throw new Error('计划没有任何镜头');

  // 已有 RUNNING 编排时不重复启动
  const running = col<OrchestrationJob>('orchestration_jobs')
    .find((j) => j.project_id === projectId && ['QUEUED', 'RUNNING', 'PAUSED'].includes(j.status))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (running && running.status !== 'PAUSED') throw new Error('该项目已有进行中的编排任务');

  let submitted = 0;
  let blocked = 0;
  for (const shot of shots) {
    if (shot.status === 'APPROVED') continue; // 已通过镜头不重跑（断点恢复/重复启动安全）
    try {
      const strategy = pickStrategy(shot);
      const pending = col<VideoGeneration>('video_generations')
        .find((g) => g.shot_id === shot.id && ['READY', 'QUEUED', 'PREPARING', 'GENERATING', 'POST_PROCESSING', 'AUTO_QC', 'NEEDS_REVIEW'].includes(g.status))
        .sort((a, b) => b.generation_no - a.generation_no)[0];
      if (pending) {
        // 已有进行中的 Generation：恢复场景下不重复创建，只补提交任务
        if (pending.status === 'READY') {
          submitGenerationTask(pending);
        }
        submitted += 1;
        continue;
      }
      createGeneration(shot.id, strategy, { submit: true });
      submitted += 1;
    } catch {
      blocked += 1;
      col<VideoShot>('video_shots').update(shot.id, { status: 'BLOCKED' });
    }
  }

  const job = col<OrchestrationJob>('orchestration_jobs').insert({
    id: newId('vorj'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: projectId,
    plan_version_id: project.active_plan_version_id,
    status: 'RUNNING',
    submitted_shots: submitted,
    blocked_shots: blocked,
    progress_json: aggregateShotProgress(projectId),
    retry_policy_json: { max_retries_per_generation: 1 },
  } satisfies OrchestrationJob);
  const nextStatus: LongVideoProject['status'] = project.status === 'PAUSED' || project.status === 'REVIEWING' || project.status === 'EDITING' ? 'GENERATING' : project.status === 'DRAFT' ? 'GENERATING' : 'GENERATING';
  col<LongVideoProject>('long_video_projects').update(projectId, { status: nextStatus });
  emit('lvp:orchestration_started', { job_id: job.id, submitted, blocked }, `project:${projectId}`);
  return job;
}

function pickStrategy(shot: VideoShot): GenStrategy {
  // 策略推荐：有对白/状态继承的近景优先 I2V（首帧约束构图）；其余 T2V
  if (shot.shot_type === '特写' || shot.shot_type === '近景') return 'I2V';
  return 'T2V';
}

/** 编排状态聚合 + 自动完成流转（读取时计算，重启安全） */
export function syncOrchestration(jobId: string): OrchestrationJob {
  const job = col<OrchestrationJob>('orchestration_jobs').get(jobId);
  if (!job) throw new Error('编排任务不存在');
  if (job.status === 'RUNNING') {
    const progress = aggregateShotProgress(job.project_id);
    const updated = col<OrchestrationJob>('orchestration_jobs').update(job.id, { progress_json: progress })!;
    const terminal = progress.running === 0 && progress.pending === 0 && progress.total > 0;
    if (terminal) {
      const done = col<OrchestrationJob>('orchestration_jobs').update(job.id, {
        status: progress.failed > 0 ? (progress.succeeded > 0 ? 'COMPLETED' : 'FAILED') : 'COMPLETED',
      })!;
      const projectStatus: LongVideoProject['status'] =
        progress.failed === progress.total ? 'FAILED'
          : progress.failed > 0 ? 'PARTIAL'
          : progress.needs_review > 0 || progress.succeeded > 0 ? 'REVIEWING'
          : 'PLANNED';
      col<LongVideoProject>('long_video_projects').update(job.project_id, { status: projectStatus });
      emit('lvp:orchestration_completed', { job_id: job.id, progress }, `project:${job.project_id}`);
      return done;
    }
    return updated;
  }
  return job;
}

export function pauseOrchestration(jobId: string): OrchestrationJob {
  const job = col<OrchestrationJob>('orchestration_jobs').get(jobId);
  if (!job) throw new Error('编排任务不存在');
  if (job.status !== 'RUNNING') throw new Error(`当前状态 ${job.status} 不允许暂停`);
  // 取消尚未调度（Queued）的镜头任务；运行中任务按供应商能力继续（Mock 立即完成或下一检查点取消）
  const tasks = taskStore().find((t) => t.project_id === job.project_id && t.status === 'Queued' && t.task_type === 'lvp.shoot');
  for (const t of tasks) cancelTask(t.id);
  col<OrchestrationJob>('orchestration_jobs').update(jobId, { status: 'PAUSED' });
  col<LongVideoProject>('long_video_projects').update(job.project_id, { status: 'PAUSED' });
  return col<OrchestrationJob>('orchestration_jobs').get(jobId)!;
}

export function resumeOrchestration(jobId: string): OrchestrationJob {
  const job = col<OrchestrationJob>('orchestration_jobs').get(jobId);
  if (!job) throw new Error('编排任务不存在');
  if (job.status !== 'PAUSED') throw new Error(`当前状态 ${job.status} 不允许恢复`);
  const project = getProject(job.project_id);
  const shots = shotsOfPlan(project.active_plan_version_id!).filter((s) => !['APPROVED', 'CANCELLED'].includes(s.status));
  for (const shot of shots) {
    const pending = col<VideoGeneration>('video_generations')
      .find((g) => g.shot_id === shot.id && ['READY', 'FAILED', 'CANCELLED', 'REJECTED'].includes(g.status))
      .sort((a, b) => b.generation_no - a.generation_no)[0];
    if (pending) {
      submitGenerationTask(pending);
    } else if (!col<VideoGeneration>('video_generations').find((g) => g.shot_id === shot.id).length) {
      createGeneration(shot.id, pickStrategy(shot), { submit: true });
    }
  }
  col<OrchestrationJob>('orchestration_jobs').update(jobId, { status: 'RUNNING' });
  col<LongVideoProject>('long_video_projects').update(job.project_id, { status: 'GENERATING' });
  return col<OrchestrationJob>('orchestration_jobs').get(jobId)!;
}

export function cancelOrchestration(jobId: string): OrchestrationJob {
  const job = col<OrchestrationJob>('orchestration_jobs').get(jobId);
  if (!job) throw new Error('编排任务不存在');
  const tasks = taskStore().find((t) => t.project_id === job.project_id && ['Queued', 'Running'].includes(t.status) && t.task_type === 'lvp.shoot');
  for (const t of tasks) cancelTask(t.id);
  col<OrchestrationJob>('orchestration_jobs').update(jobId, { status: 'CANCELLED' });
  col<LongVideoProject>('long_video_projects').update(job.project_id, { status: 'PARTIAL' });
  return col<OrchestrationJob>('orchestration_jobs').get(jobId)!;
}

/** 最新编排任务（供总览页轮询） */
export function latestOrchestration(projectId: string): OrchestrationJob | null {
  const job = col<OrchestrationJob>('orchestration_jobs')
    .find((j) => j.project_id === projectId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return job ? syncOrchestration(job.id) : null;
}
