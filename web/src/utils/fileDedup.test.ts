/**
 * 上传去重逻辑测试：拖一张图只应显示一条。
 * 运行：node --import tsx --test web/src/utils/fileDedup.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { dedupeFiles, fileKey, isDuplicateFile } from './fileDedup';

const IMG = { name: '奶龙.png', size: 20480, lastModified: 1710000000000 };

test('文件签名：文件名 + 大小 + 修改时间', () => {
  assert.equal(fileKey(IMG), '奶龙.png::20480::1710000000000');
  assert.notEqual(fileKey({ ...IMG, size: 20481 }), fileKey(IMG));
  assert.notEqual(fileKey({ ...IMG, lastModified: 1 }), fileKey(IMG));
});

test('重复判定：同一文件被触发两次 -> 第二次判为重复', () => {
  const existing = [{ key: fileKey(IMG) }];
  assert.equal(isDuplicateFile(existing, IMG), true);
  assert.equal(isDuplicateFile(existing, { ...IMG, name: 'other.png' }), false);
  assert.equal(isDuplicateFile([], IMG), false);
});

test('归约：重复触发两次只保留一条（修复“拖一张图显示两张”）', () => {
  const result = dedupeFiles([IMG, { ...IMG }, { ...IMG }]);
  assert.equal(result.length, 1);
});

test('归约：不同文件全部保留，且保持顺序', () => {
  const a = { name: 'a.png', size: 1, lastModified: 1 };
  const b = { name: 'b.png', size: 2, lastModified: 2 };
  const c = { name: 'c.png', size: 3, lastModified: 3 };
  const result = dedupeFiles([a, b, a, c, b]);
  assert.equal(result.length, 3);
  assert.deepEqual(result.map((f) => f.name), ['a.png', 'b.png', 'c.png']);
});

test('归约：同名但大小不同视为不同文件', () => {
  const a = { name: 'x.png', size: 1, lastModified: 1 };
  const b = { name: 'x.png', size: 2, lastModified: 1 };
  assert.equal(dedupeFiles([a, b]).length, 2);
});
