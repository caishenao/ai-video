import fs from 'node:fs';
import path from 'node:path';
import { DB_DIR } from '../config.js';
import { nowIso } from './ids.js';

/**
 * 文件化持久化层（MVP）。
 * 生产环境按选型文档替换为 PostgreSQL：仓储接口保持不变，
 * 只需替换本实现（JSONB 字段 -> jsonb 列，集合 -> 表）。
 */
type Record_ = { id: string; [key: string]: unknown };

class Collection<T extends { id: string }> {
  private items = new Map<string, T>();
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(
    public readonly name: string,
    private file: string,
  ) {
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as T[];
        for (const item of raw) this.items.set(item.id, item);
      }
    } catch (err) {
      console.error(`[store] 加载集合 ${this.name} 失败:`, err);
    }
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 120);
  }

  flush(): void {
    if (!this.dirty) return;
    const arr = [...this.items.values()];
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(arr), 'utf-8');
      fs.renameSync(tmp, this.file); // 原子替换
      this.dirty = false;
    } catch (err) {
      console.error(`[store] 写入集合 ${this.name} 失败:`, err);
    }
  }

  all(): T[] {
    return [...this.items.values()];
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  find(pred: (item: T) => boolean): T[] {
    return this.all().filter(pred);
  }

  insert(item: T): T {
    if (this.items.has(item.id)) throw new Error(`集合 ${this.name} 中已存在 id=${item.id}`);
    this.items.set(item.id, item);
    this.scheduleFlush();
    return item;
  }

  update(id: string, patch: Partial<T>): T | undefined {
    const cur = this.items.get(id);
    if (!cur) return undefined;
    // undefined 字段不覆盖已有值
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) clean[k] = v;
    }
    const next = { ...cur, ...clean, id: cur.id, updated_at: nowIso() };
    this.items.set(id, next as T);
    this.scheduleFlush();
    return next as T;
  }

  delete(id: string): boolean {
    const ok = this.items.delete(id);
    if (ok) this.scheduleFlush();
    return ok;
  }

  count(): number {
    return this.items.size;
  }
}

const collections = new Map<string, Collection<Record_>>();

export function col(name: string): Collection<any>;
export function col<T extends { id: string }>(name: string): Collection<T>;
export function col(name: string): Collection<any> {
  let c = collections.get(name);
  if (!c) {
    c = new Collection(name, path.join(DB_DIR, `${name}.json`));
    collections.set(name, c);
  }
  return c;
}

export function flushAll(): void {
  for (const c of collections.values()) c.flush();
}

process.on('exit', () => flushAll());
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    flushAll();
    process.exit(0);
  });
}
