/**
 * 视频素材组与素材接口服务：
 * 根据视频模型配置中的 `video_config.material_api` 驱动外部素材组与素材（图片/视频/音频）接口，
 * 方便后续「根据图片生成视频（I2V）」与「根据视频生成视频（V2V）」直接上传/引用素材 ID。
 */
import fs from 'node:fs/promises';
import type { ApiEndpointSpec, ModelConfig, ModelProvider, VideoMaterialApiConfig } from '../../domain/types.js';
import { decryptSecret } from '../models/registry.js';
import { joinEndpointUrl, pickByPath, resolveAuth } from '../models/auth.js';
import { getMedia, withMediaFile } from '../media/mediaService.js';

export interface MaterialCallResult {
  ok: boolean;
  status_code: number;
  url: string;
  method: string;
  remote_id?: string;
  remote_status?: string;
  data: unknown;
}

function requireMaterialApi(model: ModelConfig): VideoMaterialApiConfig {
  const cfg = model.video_config?.material_api;
  if (!cfg || !cfg.enabled) {
    throw new Error(`视频模型「${model.display_name}」未启用素材组/素材接口配置`);
  }
  return cfg;
}

function resolveMaterialBase(cfg: VideoMaterialApiConfig, provider: ModelProvider): string {
  const base = (cfg.base_url || provider.base_url || '').trim();
  if (!base) {
    throw new Error(`未配置素材接口 Base URL（也未在供应商「${provider.name}」配置 base_url）`);
  }
  return base;
}

function buildEndpointUrl(
  base: string,
  spec: ApiEndpointSpec,
  params: Record<string, string>,
  query: Record<string, string>,
): string {
  let path = spec.path;
  for (const [k, v] of Object.entries(params)) {
    path = path.replaceAll(`{${k}}`, encodeURIComponent(v));
  }
  const mergedQuery: Record<string, string> = { ...query };
  if (spec.action) mergedQuery.Action = spec.action;
  return joinEndpointUrl(base, path, mergedQuery);
}

function extractRemoteId(data: unknown, cfg: VideoMaterialApiConfig): string | undefined {
  const candidates = [
    cfg.id_response_path,
    'id',
    'data.id',
    'Result.Id',
    'Result.GroupId',
    'Result.AssetId',
    'asset_id',
    'group_id',
    'material_id',
    'file_id',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    const val = pickByPath(data, p);
    if (typeof val === 'string' && val) return val;
    if (typeof val === 'number') return String(val);
  }
  return undefined;
}

function extractRemoteStatus(data: unknown, cfg: VideoMaterialApiConfig): string | undefined {
  const candidates = [
    cfg.status_response_path,
    'status',
    'data.status',
    'Result.Status',
    'state',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    const val = pickByPath(data, p);
    if (typeof val === 'string' && val) return val;
  }
  return undefined;
}

async function parseResponseBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw_text: text };
  }
}

async function callJsonEndpoint(
  model: ModelConfig,
  provider: ModelProvider,
  spec: ApiEndpointSpec | undefined,
  label: string,
  opts?: {
    pathParams?: Record<string, string>;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
  },
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  if (!spec?.path) {
    throw new Error(`视频模型「${model.display_name}」未配置「${label}」接口路径`);
  }
  const base = resolveMaterialBase(cfg, provider);
  const apiKey = decryptSecret(provider.encrypted_credential);
  const auth = resolveAuth(provider, apiKey, cfg.auth_mode, cfg.auth_header);
  const url = buildEndpointUrl(base, spec, opts?.pathParams ?? {}, { ...auth.queryParams, ...(opts?.query ?? {}) });
  const method = spec.method || 'GET';
  const hasBody = method !== 'GET' && method !== 'DELETE' && opts?.body != null;
  const headers: Record<string, string> = { ...auth.headers };
  if (hasBody) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method,
    headers,
    body: hasBody ? JSON.stringify(opts!.body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const data = await parseResponseBody(res);
  if (!res.ok) {
    const detail = typeof data === 'string' ? data : JSON.stringify(data).slice(0, 400);
    throw new Error(`${label}失败 HTTP ${res.status}: ${detail}`);
  }
  return {
    ok: true,
    status_code: res.status,
    url,
    method,
    remote_id: extractRemoteId(data, cfg),
    remote_status: extractRemoteStatus(data, cfg),
    data,
  };
}

// ==================== 素材组（Material Group） ====================

export async function createMaterialGroup(
  model: ModelConfig,
  provider: ModelProvider,
  payload: { name: string; description?: string; type?: string; extra?: Record<string, unknown> },
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const body: Record<string, unknown> = {
    name: payload.name,
    ...(payload.description ? { description: payload.description } : {}),
    ...(payload.type ? { type: payload.type } : {}),
    ...(payload.extra ?? {}),
  };
  return callJsonEndpoint(model, provider, cfg.group_endpoints?.create, '创建素材组', { body });
}

export async function listMaterialGroups(
  model: ModelConfig,
  provider: ModelProvider,
  query?: Record<string, string>,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.group_endpoints?.list;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '查询素材组列表', isPost ? { body: query ?? {} } : { query });
}

export async function getMaterialGroup(
  model: ModelConfig,
  provider: ModelProvider,
  groupId: string,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.group_endpoints?.get;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '查询素材组详情', {
    pathParams: { group_id: groupId, id: groupId },
    ...(isPost ? { body: { [cfg.group_id_field || 'group_id']: groupId } } : {}),
  });
}

export async function updateMaterialGroup(
  model: ModelConfig,
  provider: ModelProvider,
  groupId: string,
  payload: Record<string, unknown>,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  return callJsonEndpoint(model, provider, cfg.group_endpoints?.update, '更新素材组', {
    pathParams: { group_id: groupId, id: groupId },
    body: { ...payload, [cfg.group_id_field || 'group_id']: groupId },
  });
}

export async function deleteMaterialGroup(
  model: ModelConfig,
  provider: ModelProvider,
  groupId: string,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.group_endpoints?.delete;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '删除素材组', {
    pathParams: { group_id: groupId, id: groupId },
    ...(isPost ? { body: { [cfg.group_id_field || 'group_id']: groupId } } : {}),
  });
}

// ==================== 素材（Material：图片 / 视频 / 音频） ====================

export interface UploadMaterialInput {
  media_id?: string;
  url?: string;
  media_type: 'image' | 'video' | 'audio';
  name?: string;
  group_id?: string;
  extra?: Record<string, unknown>;
}

/**
 * 上传或登记素材到视频模型的素材库，返回远程素材 ID。
 * 支持三种上传方式：multipart（直接上传本地/S3 媒体字节）、json_url（传公网 URL）、json_base64（传 data URL）。
 */
export async function uploadMaterial(
  model: ModelConfig,
  provider: ModelProvider,
  input: UploadMaterialInput,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.material_endpoints?.upload;
  if (!spec?.path) {
    throw new Error(`视频模型「${model.display_name}」未配置「上传/创建素材」接口路径`);
  }
  const base = resolveMaterialBase(cfg, provider);
  const apiKey = decryptSecret(provider.encrypted_credential);
  const auth = resolveAuth(provider, apiKey, cfg.auth_mode, cfg.auth_header);
  const groupId = input.group_id || cfg.default_group_id || '';
  const groupField = cfg.group_id_field || 'group_id';
  const uploadMode = cfg.upload_mode || (input.media_id ? 'multipart' : 'json_url');
  const url = buildEndpointUrl(
    base,
    spec,
    groupId ? { group_id: groupId } : {},
    auth.queryParams,
  );
  const method = spec.method || 'POST';

  // 1. multipart 文件上传（适合本地已上传的图片或视频素材）
  if (uploadMode === 'multipart' && input.media_id) {
    const media = getMedia(input.media_id);
    if (!media) throw new Error(`本地媒体不存在: ${input.media_id}`);
    const bytes = await withMediaFile(media.storage_uri, (p) => fs.readFile(p));
    const form = new FormData();
    form.append(
      cfg.file_field || 'file',
      new Blob([bytes], { type: media.mime || (input.media_type === 'video' ? 'video/mp4' : 'image/png') }),
      input.name || media.filename || `material.${input.media_type === 'video' ? 'mp4' : 'png'}`,
    );
    form.append('media_type', input.media_type);
    form.append('type', input.media_type);
    if (input.name) form.append('name', input.name);
    if (groupId) form.append(groupField, groupId);
    if (input.extra) {
      for (const [k, v] of Object.entries(input.extra)) {
        if (v != null) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
    }
    const res = await fetch(url, {
      method,
      headers: { ...auth.headers },
      body: form,
      signal: AbortSignal.timeout(180000),
    });
    const data = await parseResponseBody(res);
    if (!res.ok) {
      throw new Error(`上传素材失败 HTTP ${res.status}: ${JSON.stringify(data).slice(0, 400)}`);
    }
    return {
      ok: true,
      status_code: res.status,
      url,
      method,
      remote_id: extractRemoteId(data, cfg),
      remote_status: extractRemoteStatus(data, cfg),
      data,
    };
  }

  // 2. JSON Base64 或 JSON URL
  let mediaPayloadUrl = input.url;
  let filename = input.name;
  if (uploadMode === 'json_base64' && input.media_id) {
    const media = getMedia(input.media_id);
    if (!media) throw new Error(`本地媒体不存在: ${input.media_id}`);
    const bytes = await withMediaFile(media.storage_uri, (p) => fs.readFile(p));
    const mime = media.mime || (input.media_type === 'video' ? 'video/mp4' : 'image/png');
    mediaPayloadUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    filename = filename || media.filename;
  }

  if (!mediaPayloadUrl) {
    throw new Error('请提供本地媒体 media_id 或可访问的素材 url');
  }

  const body: Record<string, unknown> = {
    [cfg.url_field || 'url']: mediaPayloadUrl,
    type: input.media_type,
    media_type: input.media_type,
    ...(filename ? { name: filename } : {}),
    ...(groupId ? { [groupField]: groupId } : {}),
    ...(input.extra ?? {}),
  };

  return callJsonEndpoint(model, provider, spec, '创建/上传素材', {
    pathParams: groupId ? { group_id: groupId } : {},
    body,
  });
}

export async function listMaterials(
  model: ModelConfig,
  provider: ModelProvider,
  query?: { group_id?: string; media_type?: string },
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.material_endpoints?.list;
  const groupId = query?.group_id || cfg.default_group_id || '';
  const groupField = cfg.group_id_field || 'group_id';
  const params: Record<string, string> = {};
  if (groupId) params[groupField] = groupId;
  if (query?.media_type) params.type = query.media_type;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '查询素材列表', {
    pathParams: groupId ? { group_id: groupId } : {},
    ...(isPost ? { body: params } : { query: params }),
  });
}

export async function getMaterial(
  model: ModelConfig,
  provider: ModelProvider,
  materialId: string,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.material_endpoints?.get;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '查询素材详情', {
    pathParams: { material_id: materialId, asset_id: materialId, id: materialId },
    ...(isPost ? { body: { id: materialId } } : {}),
  });
}

export async function deleteMaterial(
  model: ModelConfig,
  provider: ModelProvider,
  materialId: string,
): Promise<MaterialCallResult> {
  const cfg = requireMaterialApi(model);
  const spec = cfg.material_endpoints?.delete;
  const isPost = spec?.method === 'POST';
  return callJsonEndpoint(model, provider, spec, '删除素材', {
    pathParams: { material_id: materialId, asset_id: materialId, id: materialId },
    ...(isPost ? { body: { id: materialId } } : {}),
  });
}
