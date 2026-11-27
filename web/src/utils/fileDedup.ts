/**
 * 上传文件去重工具（纯函数，可独立测试）。
 *
 * 背景：Element Plus 2.14.x 的 `<el-upload drag>` 在拖拽场景下会对同一文件
 * 触发两次 `on-change`（drag 区 drop 事件与内部文件列表各触发一次），
 * 若直接 push 会导致"拖一张图显示两个缩略图"。
 * 这里以「文件名 + 大小 + 修改时间」为签名做去重，语义上同一份素材只保留一条。
 */

export interface FileSignature {
  name: string;
  size: number;
  lastModified: number;
}

/** 计算文件签名 */
export function fileKey(f: FileSignature): string {
  return `${f.name}::${f.size}::${f.lastModified}`;
}

/** 判断是否为重复文件（已存在同签名文件则视为重复） */
export function isDuplicateFile(existing: Array<{ key: string }>, incoming: FileSignature): boolean {
  const key = fileKey(incoming);
  return existing.some((x) => x.key === key);
}

/**
 * 把一批（可能重复的）文件条目归约为去重后的列表。
 * 保留首次出现的顺序。
 */
export function dedupeFiles<T extends FileSignature>(files: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const f of files) {
    const key = fileKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}
