import type { Response } from 'express';

/**
 * 进程内事件总线 + SSE 客户端管理。
 * 生产环境替换为 Redis Pub/Sub 或消息队列，SSE/Ws 网关不变。
 */
export type ServerEvent = {
  type: string;
  scope?: string; // e.g. task:{id}, project:{id}
  data: unknown;
  ts: string;
};

type Client = {
  res: Response;
  scopes: Set<string>; // 空集合 = 订阅全部
};

const clients = new Set<Client>();

export function addSseClient(res: Response, scopes: string[]): Client {
  const client: Client = { res, scopes: new Set(scopes) };
  clients.add(client);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`data: ${JSON.stringify({ type: 'connected', ts: new Date().toISOString() })}\n\n`);
  return client;
}

export function removeSseClient(client: Client): void {
  clients.delete(client);
}

export function emit(type: string, data: unknown, scope?: string): void {
  const event: ServerEvent = { type, scope, data, ts: new Date().toISOString() };
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) {
    if (client.scopes.size === 0 || (scope && client.scopes.has(scope))) {
      try {
        client.res.write(payload);
      } catch {
        clients.delete(client);
      }
    }
  }
}
