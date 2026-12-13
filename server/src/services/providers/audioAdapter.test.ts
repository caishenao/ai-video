import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';
import { synthesizeRemoteSpeech } from './audioAdapter.js';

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

test('声音适配器：OpenAI Audio 与 ElevenLabs 协议语音合成', async () => {
  const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  await withMockServer(
    (req, raw, res) => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('FAKE_MP3_BYTES'));
    },
    async (baseUrl) => {
      const openaiProv: ModelProvider = {
        id: 'prov_tts',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        name: 'OpenAI Audio',
        provider_type: 'openai_compatible',
        base_url: baseUrl,
        enabled: true,
      };
      const openaiModel: ModelConfig = {
        id: 'mconf_tts',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        provider_id: openaiProv.id,
        name: 'gpt-4o-mini-tts',
        model_id: 'gpt-4o-mini-tts',
        display_name: 'GPT TTS',
        capability: 'tts',
        api_protocol: 'openai_audio',
        enabled: true,
        audio_config: { speech_path: '/audio/speech', default_voice: 'nova', default_format: 'mp3', sample_rate: 24000 },
      };

      const r1 = await synthesizeRemoteSpeech(openaiModel, openaiProv, 'sk-audio-1', { text: '你好世界' });
      assert.equal(r1.extension, 'mp3');
      assert.equal(r1.bytes.toString('utf-8'), 'FAKE_MP3_BYTES');
      assert.equal(seen[0].url, '/v1/audio/speech');
      assert.equal(seen[0].body.voice, 'nova');
      assert.equal(seen[0].headers.authorization, 'Bearer sk-audio-1');

      const elevenProv: ModelProvider = {
        ...openaiProv,
        id: 'prov_11',
        provider_type: 'elevenlabs',
      };
      const elevenModel: ModelConfig = {
        ...openaiModel,
        id: 'mconf_11',
        provider_id: elevenProv.id,
        model_id: 'eleven_multilingual_v2',
        api_protocol: 'elevenlabs_audio',
        audio_config: { speech_path: '/text-to-speech/{voice_id}', default_voice: 'voice_Rachel' },
      };

      const r2 = await synthesizeRemoteSpeech(elevenModel, elevenProv, 'xi-secret-99', { text: 'Hello world' });
      assert.equal(r2.extension, 'mp3');
      assert.equal(seen[1].url, '/v1/text-to-speech/voice_Rachel');
      assert.equal(seen[1].headers['xi-api-key'], 'xi-secret-99');
    },
  );
});
