import test from 'node:test';
import assert from 'node:assert/strict';
import type { SceneGraph } from '../../domain/types.js';
import type { LLMAdapter } from '../llm/adapter.js';
import { generateSceneDraft } from './sceneDraft.js';

const graph: SceneGraph = {
  unit: 'meter',
  background: '#161b24',
  objects: [{
    id: 'object-floor',
    name: '路面',
    object_type: 'floor',
    position: [0, -0.1, 0],
    rotation: [0, 0, 0],
    size: [12, 0.2, 12],
    geometry: 'box',
    material: { color: '#858585', roughness: 0.9 },
  }],
  cameras: [{
    id: 'camera-main',
    name: '主视角',
    position: [8, 6, 9],
    target: [0, 1, 0],
    fov: 48,
  }],
};

test('scene draft keeps a compact scene context and accepts nested operation objects', async () => {
  let userPrompt = '';
  let systemPrompt = '';
  const adapter: LLMAdapter = {
    kind: 'openai_compatible',
    modelId: 'test-model',
    async chatText() { return ''; },
    async chatJSON<T>(system: string, user: string): Promise<T> {
      systemPrompt = system;
      userPrompt = user;
      return {
        operations: [
          { set_background: { color: '#262626' } },
          { add_object: {
            object_type: 'building',
            name: '火山锥体',
            position: [0, 4, 0],
            size: [8, 8, 8],
            geometry: 'cone',
            color: '#a0a0a0',
          } },
        ],
        note: '已生成火山白模。',
      } as T;
    },
  };

  const result = await generateSceneDraft(adapter, graph, '生成火山白模', { name: '测试场景' });
  const contextEnd = userPrompt.indexOf('\n本轮要求：');
  const context = JSON.parse(userPrompt.slice('当前场景：'.length, contextEnd)) as {
    objects: unknown[][];
    cameras: unknown[][];
  };

  assert.ok(userPrompt.length < 1000);
  assert.match(systemPrompt, /Three\.js 场景代码生成器/);
  assert.match(systemPrompt, /Y-up 坐标系/);
  assert.match(systemPrompt, /编译为可运行的 Three\.js 场景代码/);
  assert.deepEqual(context.objects[0], [
    'object-floor', '路面', 'floor', [0, -0.1, 0], [12, 0.2, 12], '#858585', 'box',
  ]);
  assert.deepEqual(context.cameras[0], [
    'camera-main', '主视角', [8, 6, 9], [0, 1, 0], 48,
  ]);
  assert.equal(result.graph.objects.length, 2);
  assert.equal(result.graph.background, '#262626');
  assert.equal(result.graph.objects[1]?.name, '火山锥体');
  assert.equal(result.note, '已生成火山白模。');
});
