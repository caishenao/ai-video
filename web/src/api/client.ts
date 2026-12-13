/** 统一 API 客户端（fetch 封装 + SSE） */
export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: body != null ? { 'Content-Type': 'application/json' } : undefined,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({ success: false, error: { message: `HTTP ${res.status}` } }))) as {
    success: boolean;
    data?: T;
    error?: { message: string };
  };
  if (!res.ok || !json.success) {
    throw new ApiError(res.status, json.error?.message ?? `请求失败 (${res.status})`);
  }
  return json.data as T;
}

export const api = {
  get: <T = any>(path: string) => request<T>('GET', path),
  post: <T = any>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T = any>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T = any>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  delete: <T = any>(path: string) => request<T>('DELETE', path),
};

/** 分页返回的通用形状 */
export interface ListResult<T> { items: T[]; total: number }

export function mediaUrl(storageUri?: string | null): string | null {
  if (!storageUri) return null;
  return `/media/${storageUri.replace(/^media\//, '')}`;
}

/** SSE 订阅（任务进度），返回取消函数 */
export function subscribeTasks(onEvent: (ev: { type: string; scope?: string; data: Record<string, unknown>; ts: string }) => void): () => void {
  const es = new EventSource('/api/v1/tasks/events');
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch { /* 忽略心跳等 */ }
  };
  return () => es.close();
}

/** 上传文件 */
export async function uploadFile(file: File, workspaceId?: string): Promise<{ id: string; filename: string; media_type: string; url: string; width?: number; height?: number; duration?: number }> {
  const fd = new FormData();
  fd.append('file', file);
  if (workspaceId) fd.append('workspace_id', workspaceId);
  const res = await fetch('/api/v1/upload', { method: 'POST', body: fd });
  const json = await res.json();
  if (!json.success) throw new ApiError(res.status, json.error?.message ?? '上传失败');
  return json.data;
}
