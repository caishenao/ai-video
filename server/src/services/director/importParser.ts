/**
 * 小说 / 剧本导入解析 —— PRD《时长驱动的分镜生成》FR-E。
 *
 * 流程：章节切分 →（LLM）结构化为 synopsis/characters/episodes/story_scenes → 落库为 Script。
 * 解析结果需用户确认后才进入分镜设计（不静默绑定角色资产）。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { resolveLLM } from '../models/registry.js';
import type { Script } from '../../domain/types.js';

export type ImportFormat = 'plain' | 'markdown' | 'fountain';

export interface ImportOptions {
  projectId: string;
  title?: string;
  content: string;
  format?: ImportFormat;
  /** 文本模型（可选） */
  textModelId?: string | null;
  /** 单次解析的最大字符数，超出则分段解析 */
  maxCharsPerChunk?: number;
}

export interface ImportResult {
  scriptId: string;
  title: string;
  synopsis: string;
  characters: Array<{ name: string; bio: string }>;
  episodes: Array<{
    index: number; title: string; outline: string;
    story_scenes: Array<{ index: number; title: string; environment: string; time_of_day: string; summary: string }>;
  }>;
  warnings: string[];
  chunkCount: number;
}

const CHAPTER_SPLIT = /^\s*(?:第[零一二三四五六七八九十百千0-9]+[章节回卷幕]|Chapter\s+\d+|CHAPTER\s+\d+|#{1,3}\s+.+)/gm;

/** 按章节标题切分；无章节时按空行段落聚合成块 */
export function splitChapters(content: string): string[] {
  const text = content.replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const marks: number[] = [];
  CHAPTER_SPLIT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHAPTER_SPLIT.exec(text)) !== null) {
    if (m.index > 0) marks.push(m.index);
  }
  if (marks.length === 0) {
    // 无章节：按空行分段聚合
    const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const chunks: string[] = [];
    let buf = '';
    for (const p of paras) {
      if (buf.length + p.length > 4000 && buf) { chunks.push(buf); buf = p; }
      else buf += (buf ? '\n\n' : '') + p;
    }
    if (buf) chunks.push(buf);
    return chunks;
  }
  const chunks: string[] = [];
  const head = text.slice(0, marks[0]).trim();
  if (head) chunks.push(head);
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1] : text.length;
    const chunk = text.slice(marks[i], end).trim();
    if (chunk) chunks.push(chunk);
  }
  return chunks;
}

/** Fountain 剧本格式的轻量解析（INT./EXT. 场景头、角色对白） */
export function parseFountain(content: string): { scenes: string[]; body: string } {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const sceneHeads: string[] = [];
  const bodyLines: string[] = [];
  let current: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const isScene = /^(INT|EXT|INT\.EXT|EST|INT\/EXT)[\s.].+/i.test(line);
    if (isScene) {
      current = line;
      sceneHeads.push(line);
      continue;
    }
    bodyLines.push(line);
  }
  return { scenes: sceneHeads, body: bodyLines.join('\n') };
}

export async function importScript(opts: ImportOptions): Promise<ImportResult> {
  const content = opts.content?.trim();
  if (!content) throw new Error('导入内容为空');
  const format = opts.format ?? 'plain';
  const warnings: string[] = [];

  let source = content;
  if (format === 'fountain') {
    const parsed = parseFountain(content);
    if (parsed.scenes.length) {
      source = parsed.body;
      warnings.push(`识别到 ${parsed.scenes.length} 个 Fountain 场景头：${parsed.scenes.slice(0, 5).join(' / ')}${parsed.scenes.length > 5 ? ' …' : ''}`);
    }
  }

  const maxChars = opts.maxCharsPerChunk ?? 12000;
  const chunks = splitChapters(source);
  if (!chunks.length) throw new Error('未能从内容中切分出任何段落');
  const groups: string[] = [];
  let buf = '';
  for (const c of chunks) {
    if (buf.length + c.length > maxChars && buf) { groups.push(buf); buf = c; }
    else buf += (buf ? '\n\n' : '') + c;
  }
  if (buf) groups.push(buf);

  const { adapter, model } = await resolveLLM(opts.textModelId ?? undefined, opts.projectId);
  const collected: Array<Record<string, unknown>> = [];

  for (let gi = 0; gi < groups.length; gi++) {
    const system = `你是剧本结构化助手。输出 SCRIPT_SCHEMA JSON：{"title","logline","synopsis","characters":[{"name","bio"}],"episodes":[{"index","title","outline","story_scenes":[{"index","title","environment","time_of_day","summary"}]}]}。只输出 JSON。`;
    const user = [
      `作品标题（可修正）：${opts.title ?? '未命名'}`,
      gi === 0 ? '这是全文的首段，请给出整体梗概与主要角色。' : `这是第 ${gi + 1}/${groups.length} 段，请续写结构，保持与前文角色名一致。`,
      '原文：',
      groups[gi].slice(0, maxChars),
    ].join('\n');
    try {
      const parsed = await adapter.chatJSON<Record<string, unknown>>(system, user);
      collected.push(parsed);
    } catch (err) {
      warnings.push(`第 ${gi + 1} 段解析失败（${(err as Error).message}），已跳过`);
    }
  }
  if (!collected.length) throw new Error('所有段落解析均失败，无法导入');

  // 合并多段结果
  const merged = mergeParsed(collected);
  const title = (merged.title as string) || opts.title || '导入剧本';
  const script = col<Script>('scripts').insert({
    id: newId('script'),
    created_at: nowIso(),
    updated_at: nowIso(),
    project_id: opts.projectId,
    title,
    logline: (merged.logline as string) || undefined,
    status: 'review',
    version: 1,
    structured_content: {
      synopsis: (merged.synopsis as string) || '',
      genres: (merged.genres as string[]) || [],
      characters: (merged.characters as Script['structured_content']['characters']) || [],
      episodes: (merged.episodes as Script['structured_content']['episodes']) || [],
    },
    source_brief: source.slice(0, 20000),
  } as Script);

  const episodes = script.structured_content.episodes ?? [];
  const sceneCount = episodes.reduce((a, e) => a + (e.story_scenes?.length ?? 0), 0);
  if (!sceneCount) warnings.push('解析结果没有场次，请检查原文结构或手动补充');

  return {
    scriptId: script.id,
    title,
    synopsis: script.structured_content.synopsis ?? '',
    characters: script.structured_content.characters ?? [],
    episodes,
    warnings,
    chunkCount: groups.length,
  };
}

/** 合并多段结构化结果 */
function mergeParsed(parts: Array<Record<string, unknown>>): Record<string, unknown> {
  const first = parts[0] ?? {};
  const characters: Array<{ name: string; bio: string }> = [];
  const seen = new Set<string>();
  const episodes: Array<Record<string, unknown>> = [];
  let synopsis = '';
  let logline = '';
  let title = '';

  for (const p of parts) {
    if (!title && typeof p.title === 'string') title = p.title;
    if (!logline && typeof p.logline === 'string') logline = p.logline;
    if (!synopsis && typeof p.synopsis === 'string') synopsis = p.synopsis;
    for (const c of (p.characters ?? []) as Array<{ name: string; bio: string }>) {
      if (!c?.name || seen.has(c.name)) continue;
      seen.add(c.name);
      characters.push(c);
    }
    for (const e of (p.episodes ?? []) as Array<Record<string, unknown>>) {
      episodes.push(e);
    }
  }

  // 重新编号并归并场次
  const normalizedEpisodes = episodes.map((e, i) => {
    const scenes = ((e.story_scenes ?? []) as Array<Record<string, unknown>>).map((s, j) => ({
      index: j + 1,
      title: String(s.title ?? `场景 ${j + 1}`),
      environment: String(s.environment ?? ''),
      time_of_day: String(s.time_of_day ?? '白天'),
      summary: String(s.summary ?? ''),
    }));
    return {
      index: i + 1,
      title: String(e.title ?? `第 ${i + 1} 集`),
      outline: String(e.outline ?? ''),
      story_scenes: scenes,
    };
  });

  return { title, logline, synopsis, characters, episodes: normalizedEpisodes };
}
