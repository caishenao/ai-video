import { randomUUID } from 'node:crypto';

export type Id = string;

export function newId(prefix: string): Id {
  const uuid = randomUUID().replace(/-/g, '').slice(0, 20);
  return `${prefix}_${uuid}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
