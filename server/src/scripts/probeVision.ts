/**
 * 临时诊断：探测已配置的文本模型网关是否支持多模态（image_url）。
 * 用法：npx tsx src/scripts/probeVision.ts
 */
import { col } from '../core/store.js';
import { decryptSecret, routeModel } from '../services/models/registry.js';
import type { ModelProvider } from '../domain/types.js';

const model = routeModel('text');
if (!model) throw new Error('没有可用的文本模型');
const provider = col<ModelProvider>('model_providers').get(model.provider_id);
if (!provider) throw new Error('provider 不存在');
const apiKey = decryptSecret(provider.encrypted_credential);
const base = (provider.base_url ?? '').replace(/\/$/, '');
const modelId = model.model_id;

console.log(`模型: ${model.display_name} (${model.model_id})`);
console.log(`端点: ${base}/chat/completions`);
console.log(`有密钥: ${apiKey ? '是' : '否'}`);

// 1x1 红色 PNG
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const dataUrl = `data:image/png;base64,${png}`;

async function probe(label: string, content: unknown) {
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: '你是视觉助手，只回答你看到的画面主色。' },
          { role: 'user', content },
        ],
        max_tokens: 200,
      }),
    });
    const text = await res.text();
    console.log(`\n--- ${label} ---`);
    console.log(`HTTP ${res.status}`);
    console.log(text.slice(0, 500));
  } catch (e) {
    console.log(`\n--- ${label} ---`);
    console.log(`请求失败: ${(e as Error).message}`);
  }
}

await probe('纯文本', '你好');
await probe('多模态 image_url', [
  { type: 'text', text: '这张图的主色是什么？' },
  { type: 'image_url', image_url: { url: dataUrl } },
]);
