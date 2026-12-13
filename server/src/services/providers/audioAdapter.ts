/**
 * 声音 / TTS 模型适配器：
 * 支持 OpenAI Audio (/audio/speech)、ElevenLabs (/text-to-speech/{voice_id})、
 * MiniMax / 火山 / Fish Audio / 自定义 HTTP 声音接口。
 */
import type { ModelConfig, ModelProvider } from '../../domain/types.js';
import { joinEndpointUrl, resolveAuth } from '../models/auth.js';

export interface TtsSynthesizeRequest {
  text: string;
  voice?: string;
  speed?: number;
  format?: string;
}

export interface TtsSynthesizeResult {
  bytes: Buffer;
  extension: string;
  mime: string;
}

function extensionForMime(contentType: string, fallbackFormat: string): { extension: string; mime: string } {
  const ct = contentType.toLowerCase();
  if (ct.includes('wav')) return { extension: 'wav', mime: 'audio/wav' };
  if (ct.includes('flac')) return { extension: 'flac', mime: 'audio/flac' };
  if (ct.includes('ogg') || ct.includes('opus')) return { extension: 'opus', mime: 'audio/ogg' };
  if (ct.includes('mpeg') || ct.includes('mp3')) return { extension: 'mp3', mime: 'audio/mpeg' };
  const fmt = fallbackFormat.toLowerCase();
  if (fmt === 'wav') return { extension: 'wav', mime: 'audio/wav' };
  if (fmt === 'flac') return { extension: 'flac', mime: 'audio/flac' };
  if (fmt === 'opus') return { extension: 'opus', mime: 'audio/ogg' };
  return { extension: 'mp3', mime: 'audio/mpeg' };
}

export async function synthesizeRemoteSpeech(
  model: ModelConfig,
  provider: ModelProvider,
  apiKey: string | null,
  req: TtsSynthesizeRequest,
): Promise<TtsSynthesizeResult> {
  const base = (provider.base_url || '').trim();
  if (!base) throw new Error(`声音模型供应商「${provider.name}」未配置 base_url`);

  const cfg = model.audio_config ?? {};
  const protocol = model.api_protocol || (provider.provider_type === 'elevenlabs' ? 'elevenlabs_audio' : 'openai_audio');
  const voice = req.voice || cfg.default_voice || cfg.voices?.[0]?.id || 'alloy';
  const format = req.format || cfg.default_format || 'mp3';
  const speed = req.speed ?? cfg.default_speed ?? 1.0;

  if (cfg.max_chars && req.text.length > cfg.max_chars) {
    throw new Error(`文本长度 ${req.text.length} 超过声音模型「${model.display_name}」单次上限 ${cfg.max_chars} 字`);
  }

  const auth = resolveAuth(provider, apiKey);

  if (protocol === 'elevenlabs_audio') {
    const rawPath = cfg.speech_path || '/text-to-speech/{voice_id}';
    const path = rawPath.replace('{voice_id}', encodeURIComponent(voice));
    const url = joinEndpointUrl(base, path, auth.queryParams);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg', ...auth.headers },
      body: JSON.stringify({
        text: req.text,
        model_id: model.model_id,
      }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      throw new Error(`ElevenLabs 语音合成失败 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const meta = extensionForMime(res.headers.get('content-type') || 'audio/mpeg', format);
    return { bytes, ...meta };
  }

  // OpenAI Audio / MiniMax / 火山 / Fish / 自定义 HTTP
  const path = cfg.speech_path || '/audio/speech';
  const url = joinEndpointUrl(base, path, auth.queryParams);
  const body: Record<string, unknown> = {
    model: model.model_id,
    input: req.text,
    voice,
    response_format: format,
    speed,
  };
  if (cfg.sample_rate) body.sample_rate = cfg.sample_rate;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth.headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    throw new Error(`语音合成失败 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const json = (await res.json()) as {
      audio_url?: string;
      url?: string;
      audio?: string;
      data?: { audio?: string; url?: string };
    };
    const audioUrl = json.audio_url || json.url || json.data?.url;
    if (audioUrl) {
      const dl = await fetch(audioUrl, { signal: AbortSignal.timeout(120000) });
      if (!dl.ok) throw new Error(`语音文件下载失败 HTTP ${dl.status}`);
      const bytes = Buffer.from(await dl.arrayBuffer());
      const meta = extensionForMime(dl.headers.get('content-type') || '', format);
      return { bytes, ...meta };
    }
    const b64OrHex = json.audio || json.data?.audio;
    if (b64OrHex) {
      const isHex = /^[0-9a-fA-F]+$/.test(b64OrHex) && b64OrHex.length % 2 === 0;
      const bytes = Buffer.from(b64OrHex, isHex ? 'hex' : 'base64');
      const meta = extensionForMime('', format);
      return { bytes, ...meta };
    }
    throw new Error('声音模型 JSON 响应中未找到音频 URL 或音频数据');
  }

  const bytes = Buffer.from(await res.arrayBuffer());
  const meta = extensionForMime(contentType, format);
  return { bytes, ...meta };
}
