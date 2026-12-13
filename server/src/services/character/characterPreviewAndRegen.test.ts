import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import { encryptSecret } from '../models/registry.js';
import { defaultWorkspaceId, saveMediaBuffer } from '../media/mediaService.js';
import { renderStoryboard } from '../media/generators.js';
import { registerAllHandlers } from '../tasks/handlers.js';
import { submitTask, taskById } from '../tasks/taskEngine.js';
import { listActions, listExpressions, listViews, scheduleViewCompletion } from './characterKit.js';
import { buildCharacterActionPrompt, buildFaceExpressionPrompt } from '../../routes/entities.js';
import type { Character, CharacterAction, CharacterExpression, CharacterView, ModelConfig, ModelProvider } from '../../domain/types.js';

registerAllHandlers();

async function waitDone(taskId: string) {
  for (let i = 0; i < 120; i++) {
    const t = taskById(taskId);
    if (t && ['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('task timeout');
}

test('新建角色候选主图（文生图 & 多参考图图生图）-> 选主图派生多视角 -> 单视角原地调整重生成', async () => {
  const samplePng = renderStoryboard({ seed: 42, width: 64, height: 64, caption: 'ref', frameLabel: 'REF' });
  const outPngB64 = renderStoryboard({ seed: 99, width: 64, height: 64, caption: 'gen', frameLabel: 'GEN' }).toString('base64');

  const hitPaths: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hitPaths.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: outPngB64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const provId = newId('prov');
  const modelId = newId('mconf');
  const charId = newId('char');
  const ts = nowIso();

  try {
    col<ModelProvider>('model_providers').insert({
      id: provId,
      created_at: ts,
      updated_at: ts,
      name: 'Mock Image Server',
      provider_type: 'openai_compatible',
      base_url: `http://127.0.0.1:${port}/v1`,
      encrypted_credential: encryptSecret('sk-img-test'),
      enabled: true,
    });
    col<ModelConfig>('model_configs').insert({
      id: modelId,
      created_at: ts,
      updated_at: ts,
      provider_id: provId,
      name: 'test-img-pro',
      model_id: 'test-img-pro',
      display_name: 'Test Image Pro',
      capability: 'image_gen',
      api_protocol: 'openai_images',
      enabled: true,
      limits: { max_images: 1, max_input_images: 4, concurrency: 2 },
      feature_flags: { text_to_image: true, reference_image: true, multi_reference: true },
    });

    // 1. 纯大段文字描述生成角色候选主图
    const t1 = submitTask({
      task_type: 'character.preview.generate',
      queue: 'GPU-IMAGE',
      input: {
        name: '机甲少女',
        prompt: '银白色短发少女，穿未来机甲夹克，柔和棚拍光，干净浅灰背景，影视级人物立绘',
        model_id: modelId,
        width: 1024,
        height: 1024,
      },
      model_id: modelId,
    });
    const done1 = await waitDone(t1.id);
    assert.equal(done1.status, 'Succeeded');
    const previewMedia1 = (done1.result as { media_id?: string; storage_uri?: string })?.media_id;
    assert.ok(previewMedia1, '应返回生成的候选主图 media_id');
    assert.ok(hitPaths.includes('/v1/images/generations'), '纯文字应走 /images/generations');

    // 2. 上传多张参考图 + 文字描述生成第二张候选主图
    const refA = await saveMediaBuffer(defaultWorkspaceId(), 'ref_a.png', samplePng);
    const refB = await saveMediaBuffer(defaultWorkspaceId(), 'ref_b.png', samplePng);
    const t2 = submitTask({
      task_type: 'character.preview.generate',
      queue: 'GPU-IMAGE',
      input: {
        name: '机甲少女',
        prompt: '结合两张参考图的人物脸型和配色，改为微笑正面肖像',
        model_id: modelId,
        reference_media_ids: [refA.id, refB.id],
        width: 1024,
        height: 1024,
      },
      model_id: modelId,
    });
    const done2 = await waitDone(t2.id);
    assert.equal(done2.status, 'Succeeded');
    const chosenMainId = (done2.result as { media_id?: string })?.media_id!;
    assert.ok(chosenMainId);
    assert.ok(hitPaths.includes('/v1/images/edits'), '带参考图应走 /images/edits');

    // 3. 创建角色 + 写入选定主图 -> 按主图与选定模型派生多视角
    col<Character>('characters').insert({
      id: charId,
      created_at: ts,
      updated_at: ts,
      workspace_id: defaultWorkspaceId(),
      name: '机甲少女',
      identity_profile: {},
      status: 'ready',
    });
    col<CharacterView>('character_views').insert({
      id: newId('cview'),
      created_at: ts,
      updated_at: ts,
      character_id: charId,
      view_type: 'front_portrait',
      media_id: chosenMainId,
      label: '正面头像（角色主图）',
      is_primary: true,
      source: 'ai_generated',
      model_id: modelId,
      status: 'ready',
    });

    const submitted = scheduleViewCompletion(charId, {
      viewTypes: ['profile', 'full_body'],
      anchorMediaId: chosenMainId,
      modelId,
    });
    assert.equal(submitted.length, 2);
    for (const s of submitted) {
      const done = await waitDone(s.task_id);
      assert.equal(done.status, 'Succeeded');
    }
    const viewsAfterCreate = listViews(charId);
    assert.equal(viewsAfterCreate.length, 3);
    const profileView = viewsAfterCreate.find((v) => v.view_type === 'profile')!;
    const oldProfileMedia = profileView.media_id;
    assert.ok(oldProfileMedia);

    // 4. 单独调整并重新生成单个视角（profile）：应原地更新，不产生重复行
    const regenTask = submitTask({
      task_type: 'character.view.generate',
      queue: 'GPU-IMAGE',
      input: {
        character_id: charId,
        view_id: profileView.id,
        view_type: 'profile',
        label: '侧面',
        prompt: '严格正侧面 90 度，突出机甲领口细节，纯白背景',
        model_id: modelId,
        reference_media_ids: [chosenMainId],
        width: 1024,
        height: 1024,
      },
      model_id: modelId,
    });
    const regenDone = await waitDone(regenTask.id);
    assert.equal(regenDone.status, 'Succeeded');

    const viewsAfterRegen = listViews(charId);
    assert.equal(viewsAfterRegen.length, 3, '原地重生成不得产生重复视角记录');
    const updatedProfile = viewsAfterRegen.find((v) => v.id === profileView.id)!;
    assert.equal(updatedProfile.status, 'ready');
    assert.notEqual(updatedProfile.media_id, oldProfileMedia);
    assert.equal(updatedProfile.note, '严格正侧面 90 度，突出机甲领口细节，纯白背景');
  } finally {
    for (const v of listViews(charId)) col('character_views').delete(v.id);
    col('characters').delete(charId);
    col('model_configs').delete(modelId);
    col('model_providers').delete(provId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('纯脸部表情生成：强约束脸部特写提示词、仅传入截取脸部主图+表情参考图，并支持原地调整重生成', async () => {
  const built = buildFaceExpressionPrompt({
    characterName: '奶龙',
    label: '惊讶',
    detailPrompt: '圆眼睛瞪大，嘴巴张开呈 O 形',
    hasExpressionRefs: true,
  });
  assert.match(built.prompt, /纯脸部特写/);
  assert.match(built.prompt, /禁止出现全身/);
  assert.match(built.prompt, /表情与神态参考/);
  assert.match(built.prompt, /圆眼睛瞪大/);
  assert.match(built.defaultNegative, /full body/);

  const samplePng = renderStoryboard({ seed: 7, width: 64, height: 64, caption: 'face', frameLabel: 'FACE' });
  const outPngB64 = renderStoryboard({ seed: 88, width: 64, height: 64, caption: 'expr', frameLabel: 'EXPR' }).toString('base64');

  const receivedBodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBodies.push(Buffer.concat(chunks).toString('latin1'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: outPngB64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const provId = newId('prov');
  const modelId = newId('mconf');
  const charId = newId('char');
  const ts = nowIso();

  try {
    col<ModelProvider>('model_providers').insert({
      id: provId,
      created_at: ts,
      updated_at: ts,
      name: 'Face Expr Mock',
      provider_type: 'openai_compatible',
      base_url: `http://127.0.0.1:${port}/v1`,
      encrypted_credential: encryptSecret('sk-face-test'),
      enabled: true,
    });
    col<ModelConfig>('model_configs').insert({
      id: modelId,
      created_at: ts,
      updated_at: ts,
      provider_id: provId,
      name: 'face-img-v1',
      model_id: 'face-img-v1',
      display_name: 'Face Img',
      capability: 'image_gen',
      api_protocol: 'openai_images',
      enabled: true,
      limits: { max_images: 1, max_input_images: 4, concurrency: 2 },
    });

    const faceCrop = await saveMediaBuffer(defaultWorkspaceId(), 'face_crop.png', samplePng);
    const exprRef = await saveMediaBuffer(defaultWorkspaceId(), 'surprise_ref.png', samplePng);
    col<Character>('characters').insert({
      id: charId,
      created_at: ts,
      updated_at: ts,
      workspace_id: defaultWorkspaceId(),
      name: '奶龙',
      identity_profile: {},
      face_anchor_media_id: faceCrop.id,
      status: 'ready',
    });

    // 1. 生成新表情（仅传入截取脸部主图 + 表情参考图）
    const t1 = submitTask({
      task_type: 'character.expression.generate',
      queue: 'GPU-IMAGE',
      input: {
        character_id: charId,
        label: '惊讶',
        prompt: built.prompt,
        user_prompt: '圆眼睛瞪大，嘴巴张开呈 O 形',
        negative_prompt: built.defaultNegative,
        model_id: modelId,
        face_anchor_media_id: faceCrop.id,
        expression_reference_media_ids: [exprRef.id],
        reference_media_ids: [faceCrop.id, exprRef.id],
      },
      model_id: modelId,
    });
    const d1 = await waitDone(t1.id);
    assert.equal(d1.status, 'Succeeded');
    const exprs1 = listExpressions(charId);
    assert.equal(exprs1.length, 1);
    assert.equal(exprs1[0].face_anchor_media_id, faceCrop.id);
    assert.deepEqual(exprs1[0].reference_media_ids, [exprRef.id]);
    assert.equal(exprs1[0].prompt, '圆眼睛瞪大，嘴巴张开呈 O 形');
    // multipart 请求应包含两张参考图文件名（脸部主图 + 表情参考图）
    assert.match(receivedBodies[0], /face_crop\.png/);
    assert.match(receivedBodies[0], /surprise_ref\.png/);

    // 2. 原地调整重生成该表情，不产生重复表情记录
    const oldMediaId = exprs1[0].media_id;
    const t2 = submitTask({
      task_type: 'character.expression.generate',
      queue: 'GPU-IMAGE',
      input: {
        character_id: charId,
        expression_id: exprs1[0].id,
        label: '惊讶',
        prompt: built.prompt,
        user_prompt: '瞳孔进一步缩小，张嘴更夸张',
        negative_prompt: built.defaultNegative,
        model_id: modelId,
        face_anchor_media_id: faceCrop.id,
        expression_reference_media_ids: [exprRef.id],
        reference_media_ids: [faceCrop.id, exprRef.id],
      },
      model_id: modelId,
    });
    const d2 = await waitDone(t2.id);
    assert.equal(d2.status, 'Succeeded');
    const exprs2 = listExpressions(charId);
    assert.equal(exprs2.length, 1, '调整重生成表情应原地覆盖而非新增重复条');
    assert.notEqual(exprs2[0].media_id, oldMediaId);
    assert.equal(exprs2[0].prompt, '瞳孔进一步缩小，张嘴更夸张');
  } finally {
    for (const e of listExpressions(charId)) col<CharacterExpression>('character_expressions').delete(e.id);
    col('characters').delete(charId);
    col('model_configs').delete(modelId);
    col('model_providers').delete(provId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('动作视频重构：根据选定角色多视角照片 + 表情图片生成动作视频，并支持原地调整重生成', async () => {
  const built = buildCharacterActionPrompt({
    characterName: '奶龙',
    label: '惊讶跳起',
    detailPrompt: '双脚起跳并抬起双手，表情从平静变为惊讶',
    viewLabels: ['全身', '正面头像', '左侧 45°'],
    expressionLabels: ['惊讶', '开心'],
  });
  assert.match(built.videoPrompt, /全身、正面头像、左侧 45°/);
  assert.match(built.videoPrompt, /惊讶、开心/);
  assert.match(built.videoPrompt, /双脚起跳/);
  assert.match(built.poseFramePrompt, /动作起势姿态首帧图/);
  assert.match(built.poseFramePrompt, /惊讶、开心/);

  const samplePng = renderStoryboard({ seed: 11, width: 64, height: 64, caption: 'view', frameLabel: 'VIEW' });
  const outPngB64 = renderStoryboard({ seed: 22, width: 64, height: 64, caption: 'pose', frameLabel: 'POSE' }).toString('base64');
  const fakeMp4B64 = Buffer.from('00000018667479706d703432', 'hex').toString('base64');

  let videoCalls = 0;
  let lastVideoBody: Record<string, unknown> = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.includes('/images/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: outPngB64 }] }));
        return;
      }
      if (req.url?.includes('/videos')) {
        videoCalls++;
        lastVideoBody = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'succeeded', b64_json: fakeMp4B64 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const provId = newId('prov');
  const imgModelId = newId('mconf');
  const vidModelId = newId('mconf');
  const charId = newId('char');
  const ts = nowIso();

  try {
    col<ModelProvider>('model_providers').insert({
      id: provId,
      created_at: ts,
      updated_at: ts,
      name: 'Action Mock Server',
      provider_type: 'openai_compatible',
      base_url: `http://127.0.0.1:${port}/v1`,
      encrypted_credential: encryptSecret('sk-act-test'),
      enabled: true,
    });
    col<ModelConfig>('model_configs').insert({
      id: imgModelId,
      created_at: ts,
      updated_at: ts,
      provider_id: provId,
      name: 'act-img-v1',
      model_id: 'act-img-v1',
      display_name: 'Act Img',
      capability: 'image_gen',
      api_protocol: 'openai_images',
      enabled: true,
      limits: { max_images: 1, max_input_images: 6, concurrency: 2 },
    });
    col<ModelConfig>('model_configs').insert({
      id: vidModelId,
      created_at: ts,
      updated_at: ts,
      provider_id: provId,
      name: 'act-vid-v1',
      model_id: 'act-vid-v1',
      display_name: 'Act Vid',
      capability: 'video_gen',
      api_protocol: 'openai_video',
      enabled: true,
      limits: { max_duration: 10, min_duration: 1, duration_step: 1, fps: 24, max_resolution: '1080p', max_input_images: 6, concurrency: 2 },
      feature_flags: { first_frame: true, last_frame: true, image_to_video: true },
    });

    col<Character>('characters').insert({
      id: charId,
      created_at: ts,
      updated_at: ts,
      workspace_id: defaultWorkspaceId(),
      name: '奶龙',
      identity_profile: {},
      status: 'ready',
    });

    const viewMedia = await saveMediaBuffer(defaultWorkspaceId(), 'full_body_view.png', samplePng);
    const exprMedia = await saveMediaBuffer(defaultWorkspaceId(), 'surprise_expr.png', samplePng);
    const vRec = col<CharacterView>('character_views').insert({
      id: newId('cview'),
      created_at: ts,
      updated_at: ts,
      character_id: charId,
      view_type: 'full_body',
      media_id: viewMedia.id,
      label: '全身',
      source: 'upload',
      status: 'ready',
    });
    const eRec = col<CharacterExpression>('character_expressions').insert({
      id: newId('cexpr'),
      created_at: ts,
      updated_at: ts,
      character_id: charId,
      label: '惊讶',
      media_id: exprMedia.id,
      source: 'ai_generated',
    });

    // 1. 融合勾选的视角照片 + 表情图片生成动作视频（auto_pose）
    const t1 = submitTask({
      task_type: 'character.action.generate',
      queue: 'GPU-VIDEO',
      input: {
        character_id: charId,
        label: '惊讶跳起',
        prompt: built.videoPrompt,
        pose_frame_prompt: built.poseFramePrompt,
        user_prompt: '双脚起跳并抬起双手',
        duration: 4,
        fps: 12,
        aspect_ratio: '9:16',
        first_frame_mode: 'auto_pose',
        base_image_media_id: viewMedia.id,
        view_ids: [vRec.id],
        expression_ids: [eRec.id],
        expression_labels: ['惊讶'],
        reference_media_ids: [viewMedia.id, exprMedia.id],
        identity_reference_media_ids: [viewMedia.id, exprMedia.id],
        model_id: vidModelId,
        image_model_id: imgModelId,
      },
      model_id: vidModelId,
    });
    const d1 = await waitDone(t1.id);
    assert.equal(d1.status, 'Succeeded');
    assert.equal(videoCalls, 1);
    assert.ok(lastVideoBody.image, '应携带姿态首帧进入视频生成');

    const acts1 = listActions(charId);
    assert.equal(acts1.length, 1);
    assert.deepEqual(acts1[0].view_ids, [vRec.id]);
    assert.deepEqual(acts1[0].expression_ids, [eRec.id]);
    assert.deepEqual(acts1[0].expression_labels, ['惊讶']);
    assert.equal(acts1[0].aspect_ratio, '9:16');
    assert.equal(acts1[0].prompt, '双脚起跳并抬起双手');

    // 2. 原地调整重生成（direct_view 模式），不产生重复动作记录
    const oldVideoId = acts1[0].media_id;
    const t2 = submitTask({
      task_type: 'character.action.generate',
      queue: 'GPU-VIDEO',
      input: {
        character_id: charId,
        action_id: acts1[0].id,
        label: '惊讶跳起',
        prompt: built.videoPrompt,
        user_prompt: '改为原地小跳挥手',
        duration: 5,
        fps: 12,
        aspect_ratio: '16:9',
        first_frame_mode: 'direct_view',
        base_image_media_id: viewMedia.id,
        view_ids: [vRec.id],
        expression_ids: [eRec.id],
        expression_labels: ['惊讶'],
        reference_media_ids: [viewMedia.id, exprMedia.id],
        identity_reference_media_ids: [viewMedia.id, exprMedia.id],
        model_id: vidModelId,
      },
      model_id: vidModelId,
    });
    const d2 = await waitDone(t2.id);
    assert.equal(d2.status, 'Succeeded');
    const acts2 = listActions(charId);
    assert.equal(acts2.length, 1, '调整重生成动作应原地覆盖而非新增重复条');
    assert.notEqual(acts2[0].media_id, oldVideoId);
    assert.equal(acts2[0].frame_media_id, viewMedia.id, 'direct_view 模式应直接使用指定视角图作首帧');
    assert.equal(acts2[0].aspect_ratio, '16:9');
    assert.equal(acts2[0].prompt, '改为原地小跳挥手');
  } finally {
    for (const a of listActions(charId)) col<CharacterAction>('character_actions').delete(a.id);
    for (const e of listExpressions(charId)) col<CharacterExpression>('character_expressions').delete(e.id);
    for (const v of listViews(charId)) col<CharacterView>('character_views').delete(v.id);
    col('characters').delete(charId);
    col('model_configs').delete(imgModelId);
    col('model_configs').delete(vidModelId);
    col('model_providers').delete(provId);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
