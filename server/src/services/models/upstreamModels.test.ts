import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelProvider } from '../../domain/types.js';
import { listUpstreamModelIds } from './upstreamModels.js';

function provider(provider_type: ModelProvider['provider_type'], version = 'v1'): ModelProvider {
  return {
    id: 'prov_test',
    name: 'Test gateway',
    provider_type,
    base_url: `https://gateway.invalid/${version}/`,
    created_at: '',
    updated_at: '',
    enabled: true,
  };
}

test('model discovery uses the configured OpenAI-compatible endpoint and returns unique IDs', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, '/api/v3/models');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-credential');
    return Response.json({ data: [{ id: 'z/model' }, { id: 'alpha' }, { id: 'alpha' }, { id: '' }] });
  });
  assert.deepEqual(await listUpstreamModelIds(provider('openai_compatible', 'api/v3'), 'test-credential'), ['alpha', 'z/model']);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Claude model discovery carries its API headers across pages', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, '/v1/models');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('x-api-key'), 'test-credential');
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    return url.searchParams.has('after_id')
      ? Response.json({ data: [{ id: 'claude-b' }], has_more: false })
      : Response.json({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' });
  });
  assert.deepEqual(await listUpstreamModelIds(provider('anthropic'), 'test-credential'), ['claude-a', 'claude-b']);
});

test('Gemini model discovery follows pagination and returns IDs usable by generateContent', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.pathname, '/v1beta/models');
    assert.equal(url.searchParams.get('key'), 'test-credential');
    return url.searchParams.has('pageToken')
      ? Response.json({ models: [{ name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] }] })
      : Response.json({
          models: [
            { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
          ],
          nextPageToken: 'page-2',
        });
  });
  assert.deepEqual(await listUpstreamModelIds({
    ...provider('gemini', 'v1beta'),
    auth_config: { mode: 'query_key' },
  }, 'test-credential'), ['gemini-a', 'gemini-b']);
});

test('a provider HTTP error reports status without relaying the upstream response body', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'private upstream response' }, { status: 401 }));
  await assert.rejects(() => listUpstreamModelIds(provider('openai_compatible'), null), {
    message: '上游模型列表请求失败（HTTP 401）',
  });
});
