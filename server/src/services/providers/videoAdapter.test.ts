import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEditForm,
  buildGenerationBody,
  buildGenerationBodyWithReference,
  hasReference,
  parseDataUrl,
  toReferenceDataUrl,
} from '../gen/imageRequest.js';
import {
  applyTemplate,
  pickVideoOutput,
  secondsToFrames,
} from '../providers/comfyuiVideoAdapter.js';
import {
  buildVideoSubmitBody,
  isFailedStatus,
  isTerminalStatus,
  pickArtifact,
} from '../providers/openaiCompatibleVideoAdapter.js';
import type { ModelConfig } from '../../domain/types.js';

const BASE_IMAGE_OPTS = {
  model: 'gpt-image-1',
  prompt: '深夜工作室的旧冰箱，冷色调',
  width: 960,
  height: 540,
};

// ---------- 图生图请求体构造 ----------

test('文生图请求体：model/prompt/n/size + 可选 quality/negative_prompt/seed', () => {
  const body = buildGenerationBody({
    ...BASE_IMAGE_OPTS,
    quality: 'high',
    negativePrompt: '模糊',
    seed: 42,
  });
  assert.equal(body.model, 'gpt-image-1');
  assert.equal(body.prompt, BASE_IMAGE_OPTS.prompt);
  assert.equal(body.n, 1);
  assert.equal(body.size, '960x540');
  assert.equal(body.quality, 'high');
  assert.equal(body.negative_prompt, '模糊');
  assert.equal(body.seed, 42);
});

test('文生图请求体：可选字段缺省时不出现在 body 中', () => {
  const body = buildGenerationBody(BASE_IMAGE_OPTS);
  assert.equal('quality' in body, false);
  assert.equal('negative_prompt' in body, false);
  assert.equal('seed' in body, false);
});

test('图生图 multipart 表单：含 model/prompt/size/image 文件与参考图', () => {
  const form = buildEditForm({
    ...BASE_IMAGE_OPTS,
    negativePrompt: '变形',
    seed: 7,
    referenceImage: { base64: Buffer.from('fake-png').toString('base64'), mime: 'image/png', filename: 'first.png' },
  });
  assert.equal(form.get('model'), 'gpt-image-1');
  assert.equal(form.get('prompt'), BASE_IMAGE_OPTS.prompt);
  assert.equal(form.get('n'), '1');
  assert.equal(form.get('size'), '960x540');
  assert.equal(form.get('negative_prompt'), '变形');
  assert.equal(form.get('seed'), '7');
  const file = form.get('image');
  assert.ok(file instanceof Blob, 'image 应为文件字段');
  assert.equal((file as File).name, 'first.png');
});

test('图生图 JSON 变体：referenceImage 以 data URL 放入 image 字段', () => {
  const body = buildGenerationBodyWithReference({
    ...BASE_IMAGE_OPTS,
    referenceImage: { base64: 'AAAA', mime: 'image/png' },
  });
  assert.ok(String(body.image).startsWith('data:image/png;base64,'));
  assert.equal(body.size, '960x540');
});

test('参考图归一化与 data URL 解析', () => {
  assert.equal(toReferenceDataUrl(undefined), undefined);
  assert.equal(toReferenceDataUrl({ base64: 'AAA', mime: 'image/jpeg' }), 'data:image/jpeg;base64,AAA');
  assert.equal(toReferenceDataUrl({ dataUrl: 'data:image/webp;base64,BBB' }), 'data:image/webp;base64,BBB');
  const parsed = parseDataUrl('data:image/png;base64,CCC');
  assert.equal(parsed.mime, 'image/png');
  assert.equal(parsed.base64, 'CCC');
  assert.equal(hasReference({ ...BASE_IMAGE_OPTS }), false);
  assert.equal(hasReference({ ...BASE_IMAGE_OPTS, referenceImage: { base64: 'A' } }), true);
});

// ---------- ComfyUI 适配器 ----------

test('ComfyUI 模板注入：时长→帧数、prompt/seed/尺寸/首尾帧', () => {
  const template = {
    n1: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', negative: '{{negative_prompt}}' } },
    n2: { class_type: 'EmptyLatentImage', inputs: { width: '{{width}}', height: '{{height}}', batch_size: 1 } },
    n3: { class_type: 'KSampler', inputs: { seed: '{{seed}}', steps: 20 } },
    n4: { class_type: 'VHS_VideoCombine', inputs: { frame_load_cap: '{{frames}}', fps: '{{fps}}', first: '{{first_frame}}', last: '{{last_frame}}', refs: '{{reference_images}}' } },
  };
  const out = applyTemplate(template, {
    prompt: '镜头提示词',
    negative_prompt: '负面',
    seed: 123,
    width: 960,
    height: 540,
    frames: secondsToFrames(4, 24),
    fps: 24,
    first_frame: 'media_first',
    last_frame: 'media_last',
    reference_images: ['reference_a', 'reference_b'],
  });
  assert.equal(out.n1.inputs!.text, '镜头提示词');
  assert.equal(out.n1.inputs!.negative, '负面');
  assert.equal(out.n2.inputs!.width, 960);
  assert.equal(out.n3.inputs!.seed, 123);
  assert.equal(out.n4.inputs!.frame_load_cap, 96);
  assert.equal(out.n4.inputs!.fps, 24);
  assert.equal(out.n4.inputs!.first, 'media_first');
  assert.equal(out.n4.inputs!.last, 'media_last');
  assert.deepEqual(out.n4.inputs!.refs, ['reference_a', 'reference_b']);
  // 未提供的占位符替换为空串
  const out2 = applyTemplate({ x: { inputs: { a: '{{last_frame}}' } } }, {
    prompt: 'p', seed: 1, width: 1, height: 1, frames: 1, fps: 1,
  });
  assert.equal(out2.x.inputs!.a, '');
});

test('ComfyUI 秒→帧换算与产物定位', () => {
  assert.equal(secondsToFrames(4, 24), 96);
  assert.equal(secondsToFrames(10, 24), 240);
  const history = {
    p1: { outputs: { n9: { videos: [{ filename: 'v.mp4', subfolder: 'out', type: 'output' }] } } },
  };
  const picked = pickVideoOutput(history);
  assert.equal(picked?.filename, 'v.mp4');
  assert.equal(picked?.subfolder, 'out');
  assert.equal(picked?.type, 'output');
  // 指定节点 id 时只在该节点里找
  assert.equal(pickVideoOutput(history, 'other'), undefined);
  // 兼容 gifs 字段
  assert.equal(pickVideoOutput({ p1: { outputs: { n1: { gifs: [{ filename: 'g.mp4' }] } } } })?.filename, 'g.mp4');
});

// ---------- OpenAI 兼容视频适配器 ----------

const videoModel = {
  id: 'm1', provider_id: 'p1', name: 'v', model_id: 'video-model-x', display_name: 'VideoX',
  capability: 'video_gen', enabled: true, created_at: '', updated_at: '',
} as unknown as ModelConfig;

test('视频提交体：时长/尺寸/帧率/首尾帧/seed 映射', () => {
  const body = buildVideoSubmitBody({
    prompt: 'P',
    motion: '缓推',
    duration_sec: 4,
    fps: 24,
    width: 960,
    height: 540,
    first_frame_media_id: 'media_first',
    last_frame_media_id: 'media_last',
    seed: 9,
    model_id: 'm1',
    provider_id: 'p1',
  }, videoModel);
  assert.equal(body.model, 'video-model-x');
  assert.equal(body.prompt, 'P');
  assert.equal(body.seconds, 4);
  assert.equal(body.size, '960x540');
  assert.equal(body.fps, 24);
  assert.equal(body.image, 'media_first');
  assert.equal(body.last_frame, 'media_last');
  assert.equal(body.seed, 9);
  assert.equal(body.motion, '缓推');
});

test('视频提交体：无首尾帧时不带 image 字段', () => {
  const body = buildVideoSubmitBody({
    prompt: 'P', duration_sec: 2, fps: 24, width: 512, height: 512,
    model_id: 'm1', provider_id: 'p1',
  }, videoModel);
  assert.equal('image' in body, false);
  assert.equal('last_frame' in body, false);
});

test('视频修改提交体：映射源视频和额外参考图片', () => {
  const configuredModel = {
    ...videoModel,
    video_config: { video_field: 'source_clip', reference_images_field: 'image_references' },
  } as ModelConfig;
  const body = buildVideoSubmitBody({
    prompt: '改成慢动作', duration_sec: 4, fps: 24, width: 960, height: 540,
    source_video_media_id: 'source_video', reference_image_media_ids: ['ref_1', 'ref_2'],
    model_id: 'm1', provider_id: 'p1',
  }, configuredModel);
  assert.equal(body.source_clip, 'source_video');
  assert.deepEqual(body.image_references, ['ref_1', 'ref_2']);
});

test('视频状态判定与产物提取', () => {
  assert.equal(isTerminalStatus('succeeded'), true);
  assert.equal(isTerminalStatus('failed'), true);
  assert.equal(isTerminalStatus('in_progress'), false);
  assert.equal(isFailedStatus('failed'), true);
  assert.equal(isFailedStatus('cancelled'), true);
  assert.equal(isFailedStatus('succeeded'), false);
  assert.equal(pickArtifact({ url: 'http://x/v.mp4' })?.url, 'http://x/v.mp4');
  assert.equal(pickArtifact({ data: [{ b64_json: 'AAA' }] })?.b64, 'AAA');
  assert.equal(pickArtifact({}), undefined);
});
