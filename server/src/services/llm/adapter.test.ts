import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';
import { createLLMAdapter, extractResponsesText } from './adapter.js';

function makeProvider(baseUrl: string, provider_type: ModelProvider['provider_type'] = 'openai_compatible'): ModelProvider {
  return {
    id: 'prov_test',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    name: 'Test Provider',
    provider_type,
    base_url: baseUrl,
    enabled: true,
  };
}

function makeModel(api_protocol: ModelConfig['api_protocol'], llm_config?: ModelConfig['llm_config']): ModelConfig {
  return {
    id: 'mconf_test',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    provider_id: 'prov_test',
    name: 'test-model',
    model_id: 'test-model-id',
    display_name: 'Test Model',
    capability: 'text',
    api_protocol,
    llm_config,
    enabled: true,
  };
}

async function withMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}/v1`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('extractResponsesText 支持 output_text 与嵌套 output[].content[].text', () => {
  assert.equal(extractResponsesText({ output_text: 'direct hello' }), 'direct hello');
  assert.equal(
    extractResponsesText({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'part1-' }, { type: 'output_text', text: 'part2' }] }],
    }),
    'part1-part2',
  );
});

test('OpenAI Responses 适配器：调用 /responses 并支持 responseId 续接上下文', async () => {
  const received: Array<{ url?: string; auth?: string; body: Record<string, unknown> }> = [];
  let seq = 0;
  await withMockServer(
    (req, raw, res) => {
      seq++;
      received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `resp_${seq}`, output_text: `reply_${seq}` }));
    },
    async (baseUrl) => {
      const adapter = createLLMAdapter(
        makeProvider(baseUrl, 'openai_responses'),
        'sk-resp-key',
        'gpt-5',
        makeModel('openai_responses', { use_response_id: true, store_response: true, reasoning_effort: 'medium' }),
      );
      assert.equal(adapter.kind, 'openai_responses');
      const r1 = await adapter.chatWithMeta!('sys prompt', 'turn 1');
      assert.equal(r1.text, 'reply_1');
      assert.equal(r1.responseId, 'resp_1');
      assert.equal(adapter.lastResponseId, 'resp_1');

      const r2 = await adapter.chatWithMeta!('sys prompt', 'turn 2');
      assert.equal(r2.text, 'reply_2');
      assert.equal(r2.responseId, 'resp_2');

      assert.equal(received[0].url, '/v1/responses');
      assert.equal(received[0].auth, 'Bearer sk-resp-key');
      assert.equal(received[0].body.store, true);
      assert.deepEqual(received[0].body.reasoning, { effort: 'medium' });
      assert.equal(received[0].body.previous_response_id, undefined);
      assert.equal(received[1].body.previous_response_id, 'resp_1');
    },
  );
});

test('OpenAI 兼容网关返回通用 upstream_error 时回退到 Chat Completions', async () => {
  const seen: Array<{ url?: string; body: Record<string, unknown> }> = [];
  await withMockServer(
    (req, raw, res) => {
      seen.push({ url: req.url, body: JSON.parse(raw) });
      if (req.url === '/v1/responses') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream request failed', type: 'upstream_error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    },
    async (baseUrl) => {
      const adapter = createLLMAdapter(
        makeProvider(baseUrl),
        'sk-test-key',
        'gpt-6.1-sol',
        makeModel('openai_responses', {
          endpoint_path: '/responses',
          use_response_id: true,
          store_response: true,
          default_temperature: 0.7,
        }),
      );

      assert.deepEqual(await adapter.chatJSON<{ ok: boolean }>('system prompt', 'user prompt'), { ok: true });
      assert.deepEqual(seen.map((request) => request.url), ['/v1/responses', '/v1/chat/completions']);
      assert.equal(seen[1]?.body.model, 'gpt-6.1-sol');
      assert.deepEqual(seen[1]?.body.messages, [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'user prompt' },
      ]);
    },
  );
});

test('OpenAI 兼容网关的多模态 Responses 回退会保留图像输入', async () => {
  const seen: Array<{ url?: string; body: Record<string, unknown> }> = [];
  await withMockServer(
    (req, raw, res) => {
      seen.push({ url: req.url, body: JSON.parse(raw) });
      if (req.url === '/v1/responses') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream request failed', type: 'upstream_error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    },
    async (baseUrl) => {
      const model = makeModel('openai_responses', {
        endpoint_path: '/responses',
        store_response: true,
      });
      model.capability = 'vision';
      const adapter = createLLMAdapter(makeProvider(baseUrl), 'sk-test-key', 'vision-model', model);

      assert.deepEqual(
        await adapter.chatVisionJSON!<{ ok: boolean }>(
          'inspect image',
          'describe it',
          [{ url: 'data:image/png;base64,AA==', caption: 'reference' }],
        ),
        { ok: true },
      );
      assert.equal(seen[1]?.url, '/v1/chat/completions');
      assert.deepEqual(seen[1]?.body.messages, [
        { role: 'system', content: 'inspect image' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe it' },
            { type: 'text', text: 'reference' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
          ],
        },
      ]);
    },
  );
});

test('普通 Responses 参数错误会原样返回，不触发 Chat Completions 回退', async () => {
  const seenUrls: string[] = [];
  await withMockServer(
    (req, _raw, res) => {
      seenUrls.push(req.url ?? '');
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid temperature', type: 'invalid_request_error' } }));
    },
    async (baseUrl) => {
      const adapter = createLLMAdapter(
        makeProvider(baseUrl),
        'sk-test-key',
        'test-model',
        makeModel('openai_responses', { endpoint_path: '/responses' }),
      );

      await assert.rejects(adapter.chatText('system prompt', 'user prompt'), /invalid_request_error/);
      assert.deepEqual(seenUrls, ['/v1/responses']);
    },
  );
});

test('Anthropic Claude 适配器：发送 x-api-key + anthropic-version 并解析 content', async () => {
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  await withMockServer(
    (req, raw, res) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? '';
      seenBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'hello from claude' }] }));
    },
    async (baseUrl) => {
      const adapter = createLLMAdapter(
        makeProvider(baseUrl, 'anthropic'),
        'sk-ant-123',
        'claude-sonnet-4-5',
        makeModel('anthropic_claude', { anthropic_version: '2023-06-01' }),
      );
      assert.equal(adapter.kind, 'anthropic_claude');
      const text = await adapter.chatText('be concise', 'hi claude');
      assert.equal(text, 'hello from claude');
      assert.equal(seenUrl, '/v1/messages');
      assert.equal(seenHeaders['x-api-key'], 'sk-ant-123');
      assert.equal(seenHeaders['anthropic-version'], '2023-06-01');
      assert.equal(seenBody.system, 'be concise');
    },
  );
});

test('Google Gemini 适配器：调用 :generateContent 并发送 x-goog-api-key', async () => {
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  await withMockServer(
    (req, raw, res) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? '';
      seenBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello from gemini' }] } }] }));
    },
    async (baseUrl) => {
      const adapter = createLLMAdapter(
        makeProvider(baseUrl, 'gemini'),
        'AIza-test-key',
        'gemini-2.5-pro',
        makeModel('google_gemini'),
      );
      assert.equal(adapter.kind, 'google_gemini');
      const text = await adapter.chatText('system rule', 'hi gemini');
      assert.equal(text, 'hello from gemini');
      assert.equal(seenUrl, '/v1/models/gemini-2.5-pro:generateContent');
      assert.equal(seenHeaders['x-goog-api-key'], 'AIza-test-key');
      assert.deepEqual(seenBody.systemInstruction, { parts: [{ text: 'system rule' }] });
    },
  );
});
