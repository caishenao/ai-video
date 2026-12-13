import assert from 'node:assert/strict';
import test from 'node:test';
import { col } from '../../core/store.js';
import type { Character, ModelConfig, Scene } from '../../domain/types.js';
import { alignDurationToModel } from '../models/registry.js';
import { screenplayDurationLimits, screenplayInput, screenplaySections } from './screenplay.js';

const video: ModelConfig = {
  id: 'video', provider_id: 'provider', name: 'Video', model_id: 'video-model', display_name: 'Video',
  capability: 'video_gen', enabled: true, created_at: '', updated_at: '',
  limits: { min_duration: 2, max_duration: 7, duration_step: 1 },
};

test('screenplay planning uses the last model tier inside the configured ceiling', () => {
  const tiered = { ...video, limits: { ...video.limits, supported_durations: [12, 6, 4, 2] } };
  assert.deepEqual(screenplayDurationLimits(tiered, 5).tiers, [2, 4]);
  assert.equal(screenplayDurationLimits(tiered, 5).maximum, 4);
  assert.equal(alignDurationToModel(tiered, 2.25).durationSec, 4);
  assert.throws(() => alignDurationToModel(tiered, 6.25), /没有可用档位/);
  assert.throws(() => screenplayDurationLimits({ ...video, limits: { ...video.limits, supported_durations: [8, 12] } }), /没有可用/);
});

test('one second steps also align fractional durations, and planning rounds a ceiling down', () => {
  assert.equal(alignDurationToModel(video, 3.1).durationSec, 4);
  assert.equal(alignDurationToModel(video, 1.9).durationSec, 2);
  assert.equal(screenplayDurationLimits(video, 6.5).maximum, 6);
});

test('long script sections preserve all text and keep reference tokens whole', () => {
  const content = '前'.repeat(35) + '@「角色·林」' + '后'.repeat(90);
  const sections = screenplaySections(content, 40);
  assert.equal(sections.join(''), content);
  assert.ok(sections.some((section) => section.includes('@「角色·林」')));
});

test('only referenced assets from the current project survive saving the script', (t) => {
  t.mock.method(col<Character>('characters'), 'find', () => [{ id: 'char_1', name: '林', project_id: 'project_1' }]);
  t.mock.method(col<Scene>('scenes'), 'find', () => [{ id: 'scene_1', name: '房间', project_id: 'project_1' }]);
  const references = [
    { id: 'char_1', label: '角色·林', kind: 'character' },
    { id: 'scene_1', label: '场景·房间', kind: 'scene' },
  ];
  assert.deepEqual(screenplayInput('project_1', '@「角色·林」走进门。', references).references, [references[0]]);
  assert.deepEqual(screenplayInput('project_1', '地点 @「场景·房间」', []).references, [references[1]]);
  assert.throws(() => screenplayInput('project_1', '@「角色·林」', [{ ...references[0], id: 'other_project' }]), /不可用/);
});
