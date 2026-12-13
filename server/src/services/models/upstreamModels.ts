import type { ModelProvider } from '../../domain/types.js';
import { joinEndpointUrl, resolveAuth } from './auth.js';

interface UpstreamModelEntry {
  id?: string;
  name?: string;
  supportedGenerationMethods?: string[];
}

interface UpstreamModelPage {
  data?: UpstreamModelEntry[];
  models?: UpstreamModelEntry[];
  has_more?: boolean;
  last_id?: string;
  nextPageToken?: string;
}

export async function listUpstreamModelIds(provider: ModelProvider, apiKey: string | null): Promise<string[]> {
  const { headers, queryParams } = resolveAuth(provider, apiKey);
  const isGemini = provider.provider_type === 'gemini';
  const isAnthropic = provider.provider_type === 'anthropic';
  const endpoint = joinEndpointUrl(provider.base_url!, '/models', queryParams);
  const signal = AbortSignal.timeout(10_000);
  const ids = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  if (isAnthropic) headers['anthropic-version'] ??= '2023-06-01';

  do {
    const url = new URL(endpoint);
    if (cursor) {
      if (seenCursors.has(cursor)) throw new Error('上游重复返回同一个模型列表分页游标');
      seenCursors.add(cursor);
      url.searchParams.set(isGemini ? 'pageToken' : 'after_id', cursor);
    }

    const response = await fetch(url, { headers, signal, redirect: 'error' }).catch(() => {
      throw new Error(signal.aborted ? '获取上游模型列表超时' : '连接上游失败，请检查供应商的 Base URL 和网络连接');
    });
    if (!response.ok) throw new Error(`上游模型列表请求失败（HTTP ${response.status}）`);

    const page = await response.json().catch(() => null) as UpstreamModelPage | null;
    const entries = isGemini ? page?.models : page?.data;
    if (!Array.isArray(entries)) throw new Error('上游返回的模型列表格式无效');

    for (const entry of entries) {
      const rawId = isGemini ? entry?.name : entry?.id;
      if (typeof rawId !== 'string') continue;
      if (isGemini && Array.isArray(entry.supportedGenerationMethods)
        && !entry.supportedGenerationMethods.includes('generateContent')) continue;
      const id = isGemini ? rawId.trim().replace(/^models\//, '') : rawId.trim();
      if (id) ids.add(id);
    }

    cursor = isGemini ? page?.nextPageToken : isAnthropic && page?.has_more ? page.last_id : undefined;
    if (isAnthropic && page?.has_more && !cursor) throw new Error('上游模型列表缺少下一页游标');
  } while (cursor);

  return [...ids].sort((a, b) => a.localeCompare(b));
}
