import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { ModelConfig, ModelProvider } from '../../domain/types.js';
import { encryptSecret } from '../models/registry.js';
import {
  createMaterialGroup,
  listMaterialGroups,
  uploadMaterial,
  getMaterial,
  deleteMaterial,
} from './videoMaterialService.js';
import { buildVideoSubmitBody } from './openaiCompatibleVideoAdapter.js';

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
    await fn(`http://127.0.0.1:${addr.port}/api/v3`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('视频素材组与图片/视频素材接口：创建组 -> 上传图片/视频素材 -> 查询状态 -> 删除素材', async () => {
  const calls: Array<{ method?: string; url?: string; body?: string; auth?: string }> = [];
  await withMockServer(
    (req, body, res) => {
      calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('/asset_groups') && req.method === 'POST') {
        res.end(JSON.stringify({ Result: { Id: 'grp_001', Status: 'Active' } }));
      } else if (req.url?.includes('/asset_groups') && req.method === 'GET') {
        res.end(JSON.stringify({ Result: { Items: [{ Id: 'grp_001', Name: '角色库' }] } }));
      } else if (req.url?.includes('/assets') && req.method === 'POST') {
        res.end(JSON.stringify({ Result: { Id: 'mat_video_99', Status: 'Processing' } }));
      } else if (req.url?.includes('/assets/mat_video_99') && req.method === 'GET') {
        res.end(JSON.stringify({ Result: { Id: 'mat_video_99', Status: 'Active' } }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    },
    async (baseUrl) => {
      const provider: ModelProvider = {
        id: 'prov_volc',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        name: '火山方舟',
        provider_type: 'volcengine',
        base_url: baseUrl,
        encrypted_credential: encryptSecret('sk-volc-test'),
        enabled: true,
      };
      const model: ModelConfig = {
        id: 'mconf_seedance',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        provider_id: provider.id,
        name: 'Seedance 2.0',
        model_id: 'doubao-seedance-2.0',
        display_name: 'Seedance 2.0',
        capability: 'video_gen',
        api_protocol: 'volcengine_seedance',
        enabled: true,
        limits: { max_duration: 15 },
        video_config: {
          image_input_mode: 'material_id',
          video_input_mode: 'material_id',
          image_field: 'first_frame_asset_id',
          video_field: 'reference_video_asset_id',
          material_group_field: 'asset_group_id',
          material_ids_field: 'asset_ids',
          material_api: {
            enabled: true,
            preset: 'volcengine_ark',
            upload_mode: 'json_url',
            url_field: 'URL',
            group_id_field: 'GroupId',
            id_response_path: 'Result.Id',
            status_response_path: 'Result.Status',
            supported_media_types: ['image', 'video'],
            group_endpoints: {
              create: { method: 'POST', path: '/asset_groups', action: 'CreateAssetGroup' },
              list: { method: 'GET', path: '/asset_groups', action: 'ListAssetGroups' },
              delete: { method: 'DELETE', path: '/asset_groups/{group_id}', action: 'DeleteAssetGroup' },
            },
            material_endpoints: {
              upload: { method: 'POST', path: '/assets', action: 'CreateAsset' },
              list: { method: 'GET', path: '/assets', action: 'ListAssets' },
              get: { method: 'GET', path: '/assets/{material_id}', action: 'GetAsset' },
              delete: { method: 'DELETE', path: '/assets/{material_id}', action: 'DeleteAsset' },
            },
          },
        },
      };

      const grp = await createMaterialGroup(model, provider, { name: '角色与参考视频组' });
      assert.equal(grp.remote_id, 'grp_001');
      assert.equal(grp.remote_status, 'Active');

      const grpList = await listMaterialGroups(model, provider);
      assert.equal(grpList.ok, true);

      const mat = await uploadMaterial(model, provider, {
        url: 'https://cdn.example.com/ref-clip.mp4',
        media_type: 'video',
        name: '运镜参考片段',
        group_id: grp.remote_id,
      });
      assert.equal(mat.remote_id, 'mat_video_99');
      assert.equal(mat.remote_status, 'Processing');
      const uploadBody = JSON.parse(calls[2].body!);
      assert.equal(uploadBody.URL, 'https://cdn.example.com/ref-clip.mp4');
      assert.equal(uploadBody.GroupId, 'grp_001');
      assert.equal(uploadBody.media_type, 'video');

      const detail = await getMaterial(model, provider, 'mat_video_99');
      assert.equal(detail.remote_status, 'Active');

      const del = await deleteMaterial(model, provider, 'mat_video_99');
      assert.equal(del.ok, true);
      assert.equal(calls[4].method, 'DELETE');

      // 验证视频生成提交体正确映射 I2V / V2V 与素材组/素材 ID 字段
      const submitBody = buildVideoSubmitBody(
        {
          prompt: '镜头缓缓推近',
          duration_sec: 5,
          fps: 24,
          width: 1280,
          height: 720,
          first_frame_media_id: 'mat_img_01',
          source_video_media_id: 'mat_video_99',
          material_group_id: 'grp_001',
          material_ids: ['mat_img_01', 'mat_video_99'],
          model_id: model.id,
          provider_id: provider.id,
        },
        model,
      );
      assert.equal(submitBody.first_frame_asset_id, 'mat_img_01');
      assert.equal(submitBody.reference_video_asset_id, 'mat_video_99');
      assert.equal(submitBody.asset_group_id, 'grp_001');
      assert.deepEqual(submitBody.asset_ids, ['mat_img_01', 'mat_video_99']);
    },
  );
});
