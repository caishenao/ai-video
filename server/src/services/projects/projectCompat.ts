/**
 * 项目数据兼容层。
 * v0.2 起项目携带 type（ai_video / repaint）与项目级模型绑定 model_bindings；
 * 存量项目缺省回填为 ai_video、绑定置空（路由时回退全局默认模型）。
 */
import { col } from '../../core/store.js';
import type { Project } from '../../domain/types.js';

/** 库内回填（幂等）：启动时调用一次 */
export function backfillProjects(): number {
  const projects = col<Project>('projects').all();
  let patched = 0;
  for (const p of projects) {
    if (p.type && p.model_bindings) continue;
    col<Project>('projects').update(p.id, {
      type: p.type ?? 'ai_video',
      model_bindings: p.model_bindings ?? {},
    });
    patched += 1;
  }
  return patched;
}
