import assert from 'node:assert/strict';
import test from 'node:test';
import { col } from '../../core/store.js';
import type { ModelConfig, ModelProvider, Project } from '../../domain/types.js';
import { resolveLLM, routeModel, routeModelForProject, validateModelBindings } from './registry.js';

test('text routing accepts multimodal models while vision routing still requires an image-capable model', async (t) => {
  const provider: ModelProvider = {
    id: 'provider', name: 'Test gateway', provider_type: 'openai_compatible',
    base_url: 'https://gateway.invalid/v1', enabled: true, created_at: '', updated_at: '',
  };
  const mockProvider: ModelProvider = { ...provider, id: 'mock', provider_type: 'mock' };
  const text: ModelConfig = {
    id: 'text', provider_id: provider.id, model_id: 'text-model', capability: 'text', enabled: true,
    name: 'text-model', display_name: 'text-model', is_default: true, created_at: '', updated_at: '',
  };
  const vision: ModelConfig = { ...text, id: 'vision', model_id: 'multimodal-model', capability: 'vision' };
  const mockText: ModelConfig = { ...text, id: 'mock-text', provider_id: mockProvider.id };
  const models = [mockText, vision, text];
  const collection = col<ModelConfig>('model_configs');
  t.mock.method(collection, 'all', () => models);
  t.mock.method(collection, 'get', (id: string) => models.find((m) => m.id === id));
  t.mock.method(col<ModelProvider>('model_providers'), 'get', (id: string) => [provider, mockProvider].find((p) => p.id === id));

  const project: Project = {
    id: 'project', model_bindings: { text: vision.id }, type: 'ai_video', name: 'Test project',
    aspect_ratio: '16:9', fps: 24, status: 'active', workspace_id: 'workspace', created_at: '', updated_at: '',
  };
  t.mock.method(col<Project>('projects'), 'get', (id: string) => id === project.id ? project : undefined);

  assert.equal(routeModel('text')?.id, text.id);
  assert.equal(routeModel('text', vision.id)?.id, vision.id);
  assert.equal(routeModel('vision', text.id)?.id, vision.id);
  assert.equal(routeModelForProject('text', project.id, text.id)?.id, text.id);
  assert.doesNotThrow(() => validateModelBindings({ text: vision.id }));
  assert.throws(() => validateModelBindings({ vision: text.id }), /不能绑定为项目的 vision 模型/);
  assert.equal((await resolveLLM(undefined, project.id)).adapter.modelId, vision.model_id);

  text.enabled = false;
  assert.equal(routeModel('text')?.id, vision.id);
  vision.enabled = false;
  assert.equal(routeModel('vision', text.id), null);
  assert.equal(routeModelForProject('text', project.id)?.id, mockText.id);
});
