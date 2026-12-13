/**
 * 统一的供应商/模型鉴权与路径拼接工具。
 * 被 LLM、生图、生视频、视频素材接口、声音适配器及连通性测试复用。
 */
import type { ModelAuthMode, ModelProvider, ProviderAuthConfig } from '../../domain/types.js';

export interface AuthResolution {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
}

export function resolveAuth(
  provider: Pick<ModelProvider, 'provider_type' | 'auth_config'>,
  apiKey: string | null | undefined,
  overrideMode?: ModelAuthMode,
  overrideHeader?: string,
): AuthResolution {
  const headers: Record<string, string> = {};
  const queryParams: Record<string, string> = {};
  const provAuth: ProviderAuthConfig = provider.auth_config ?? {};

  if (provAuth.extra_headers) {
    for (const [k, v] of Object.entries(provAuth.extra_headers)) {
      if (k && v != null) headers[k] = String(v);
    }
  }

  let mode: Exclude<ModelAuthMode, 'inherit'> | undefined =
    overrideMode && overrideMode !== 'inherit' ? overrideMode : provAuth.mode;

  if (!mode) {
    if (provider.provider_type === 'anthropic') mode = 'x-api-key';
    else if (provider.provider_type === 'gemini') mode = 'x-goog-api-key';
    else if (provider.provider_type === 'elevenlabs') mode = 'custom_header';
    else mode = 'bearer';
  }

  if (!apiKey || mode === 'none') {
    return { headers, queryParams };
  }

  if (mode === 'bearer') {
    headers['Authorization'] = `Bearer ${apiKey}`;
  } else if (mode === 'x-api-key') {
    headers['x-api-key'] = apiKey;
  } else if (mode === 'x-goog-api-key') {
    headers['x-goog-api-key'] = apiKey;
  } else if (mode === 'query_key') {
    queryParams[provAuth.query_param || 'key'] = apiKey;
  } else if (mode === 'custom_header') {
    const headerName = overrideHeader || provAuth.header_name || (provider.provider_type === 'elevenlabs' ? 'xi-api-key' : 'Authorization');
    headers[headerName] = headerName.toLowerCase() === 'authorization' && !apiKey.includes(' ')
      ? `Bearer ${apiKey}`
      : apiKey;
  }

  return { headers, queryParams };
}

/** 安全拼接 baseUrl 与 path，避免双斜杠或重复 /v1 前缀 */
export function joinEndpointUrl(
  baseUrl: string,
  pathOrUrl: string,
  queryParams?: Record<string, string>,
): string {
  const trimmedPath = pathOrUrl.trim();
  let full: string;
  if (/^https?:\/\//i.test(trimmedPath)) {
    full = trimmedPath;
  } else {
    const base = baseUrl.trim().replace(/\/+$/, '');
    let rel = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
    // 若 base 已含 /v1 且 path 也以 /v1/ 开头，避免拼出 /v1/v1/...
    if (/\/v1$/i.test(base) && /^\/v1(\/|$)/i.test(rel)) {
      rel = rel.slice(3) || '/';
    }
    full = `${base}${rel}`;
  }

  if (!queryParams || Object.keys(queryParams).length === 0) {
    return full;
  }
  const u = new URL(full);
  for (const [k, v] of Object.entries(queryParams)) {
    if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  }
  return u.toString();
}

/** 按点分路径从 JSON 响应中提取字段值（如 "data.id"、"Result.Id"） */
export function pickByPath(obj: unknown, pathStr: string | undefined): unknown {
  if (!obj || !pathStr) return undefined;
  const parts = pathStr.split('.').map((p) => p.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}
