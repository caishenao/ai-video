import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { col } from '../core/store.js';
import { nowIso } from '../core/ids.js';
import type { AuditLog } from '../domain/types.js';

/** async 路由错误包装 */
export function h(fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function parseId(req: Request, name = 'id'): string {
  const v = req.params[name];
  if (!v) throw new HttpError(400, `缺少路径参数 ${name}`);
  return v;
}

export function audit(actor: string, action: string, resourceType: string, resourceId?: string, detail?: Record<string, unknown>): void {
  col<AuditLog>('audit_logs').insert({
    id: `audit_${Math.random().toString(36).slice(2, 12)}`,
    created_at: nowIso(),
    updated_at: nowIso(),
    actor,
    action,
    resource_type: resourceType,
    resource_id: resourceId,
    detail,
  });
}

/** 当前操作者（MVP：请求头指定，生产环境接 JWT/RBAC） */
export function actorOf(req: Request): string {
  return String(req.headers['x-user'] ?? 'admin');
}

export function ok(res: Response, data: unknown): void {
  res.json({ success: true, data });
}

export function listQuery<T extends { id: string }>(
  allItems: T[],
  req: Request,
  filters: Array<{ key: string; field?: string }>,
): { items: T[]; total: number } {
  let items = allItems;
  for (const f of filters) {
    const v = req.query[f.key];
    if (v == null || v === '') continue;
    const field = f.field ?? f.key;
    items = items.filter((it) => (it as Record<string, unknown>)[field] === v);
  }
  const q = req.query['q'];
  if (typeof q === 'string' && q.trim()) {
    const kw = q.trim().toLowerCase();
    items = items.filter((it) => JSON.stringify(it).toLowerCase().includes(kw));
  }
  const total = items.length;
  if (req.query['page'] != null) {
    const page = Math.max(1, parseInt(String(req.query['page'] ?? '1'), 10));
    const pageSize = Math.max(1, parseInt(String(req.query['page_size'] ?? '100'), 10));
    items = items.slice((page - 1) * pageSize, page * pageSize);
  }
  return { items, total };
}
