/**
 * 首次启动种子数据：默认工作空间、内置模型、演示项目。
 * 演示数据便于快速验收全流程；生产部署可通过 SEED_DEMO=false 关闭。
 */
import { col } from '../core/store.js';
import { newId, nowIso } from '../core/ids.js';
import { ensureBuiltinProviders } from '../services/models/registry.js';
import { createSceneVersion, officeTemplate, streetTemplate } from '../services/scene/sceneOps.js';
import type {
  Asset, AssetVersion, Character, CharacterLook, CharacterVersion, Project, Scene, Script, Shot, StoryScene, Timeline, VoiceProfile, Workspace, WorkflowGraph,
} from '../domain/types.js';

export function seedIfEmpty(): void {
  if (col<Workspace>('workspaces').count() > 0) return;
  console.log('[seed] 初始化种子数据...');
  const ts = nowIso();
  const base = () => ({ created_at: ts, updated_at: ts });

  const ws = col<Workspace>('workspaces').insert({
    id: newId('ws'),
    ...base(),
    name: '默认工作空间',
    owner_id: 'admin',
    settings: { storage_quota_gb: 100 },
  } as Workspace);

  // 模型
  ensureBuiltinProviders();
  col('model_providers').insert({
    id: newId('prov'),
    ...base(),
    name: 'OpenAI 兼容网关（GPT/Claude/vLLM/Ollama）',
    provider_type: 'openai_compatible',
    base_url: '',
    encrypted_credential: null,
    credential_masked: null,
    enabled: false,
    notes: '在"模型管理"中填入 base_url 与 API Key 后启用，即可替换 Mock 模型生成真实内容',
  });

  // 演示项目
  const project = col<Project>('projects').insert({
    id: newId('proj'),
    ...base(),
    workspace_id: ws.id,
    name: '城市奇遇（演示项目）',
    type: 'ai_video',
    description: '演示项目：从剧本到分镜、生成、剪辑的完整闭环样例',
    aspect_ratio: '16:9',
    fps: 24,
    style_guide: '现代都市，温暖色调，轻喜剧质感',
    quality_target: '1080p',
    model_bindings: {},
    status: 'active',
  } as Project);

  // 角色：Identity / Look / Voice 分层
  const char1 = col<Character>('characters').insert({
    id: newId('char'),
    ...base(),
    workspace_id: ws.id,
    project_id: project.id,
    name: '林晓',
    handle: '@linxiao',
    identity_profile: {
      age_band: '青年（约20-30岁，供造型参考，非身份判断）',
      gender: '女',
      stable_appearance: '利落短发，眼睛明亮，右眉有一颗小痣',
      body_features: '身高中等偏瘦，体态挺拔',
      identity_notes: '身份特征以主参考图为准；切换造型不改变身份',
    },
    status: 'ready',
  } as Character);
  col<CharacterVersion>('character_versions').insert({
    id: newId('cver'),
    ...base(),
    character_id: char1.id,
    version: 1,
    identity_refs: [],
    description: '初始身份版本：短发青年创作者形象',
    model_refs: [],
    status: 'active',
  } as CharacterVersion);
  const look1 = col<CharacterLook>('character_looks').insert({
    id: newId('look'),
    ...base(),
    character_id: char1.id,
    name: '日常便装',
    hair: '齐耳短发，微乱',
    makeup: '裸妆',
    accessories: '帆布单肩包，机械键盘挂件',
    season_time: '秋季',
    valid_story_range: '第1-3集',
    reference_media_ids: [],
  } as CharacterLook);
  col<CharacterLook>('character_looks').insert({
    id: newId('look'),
    ...base(),
    character_id: char1.id,
    name: '雨夜出行',
    hair: '短发带雨水痕迹',
    makeup: '裸妆',
    accessories: '深色风衣，折叠伞',
    season_time: '秋季',
    valid_story_range: '第3集夜戏',
    reference_media_ids: [],
  } as CharacterLook);
  col<VoiceProfile>('voice_profiles').insert({
    id: newId('voice'),
    ...base(),
    character_id: char1.id,
    language: 'zh-CN',
    style_notes: '清亮偏中性，语速中等，情绪范围：平静-急切',
    consent_id: null,
  } as VoiceProfile);

  const char2 = col<Character>('characters').insert({
    id: newId('char'),
    ...base(),
    workspace_id: ws.id,
    project_id: project.id,
    name: '陈默',
    handle: '@chenmo',
    identity_profile: {
      age_band: '青年（约25-35岁）',
      gender: '男',
      stable_appearance: '寸头，方脸，左耳后有小疤痕',
      body_features: '高大健壮，肩宽',
      identity_notes: '',
    },
    status: 'ready',
  } as Character);
  col<CharacterVersion>('character_versions').insert({
    id: newId('cver'),
    ...base(),
    character_id: char2.id,
    version: 1,
    identity_refs: [],
    description: '初始身份版本',
    model_refs: [],
    status: 'active',
  } as CharacterVersion);

  // 场景（白模）
  const scene1 = col<Scene>('scenes').insert({
    id: newId('scene'),
    ...base(),
    workspace_id: ws.id,
    project_id: project.id,
    name: '创意工作室',
    scene_mode: 'whitebox',
    description: '开放式工作室，长桌与白板，窗外是城市天际线',
    status: undefined,
  } as unknown as Scene);
  const sv1 = createSceneVersion(scene1.id, officeTemplate(), '初始模板：办公室');
  col<Scene>('scenes').update(scene1.id, { active_version_id: sv1.id });

  const scene2 = col<Scene>('scenes').insert({
    id: newId('scene'),
    ...base(),
    workspace_id: ws.id,
    project_id: project.id,
    name: '城市街道（夜）',
    scene_mode: 'whitebox',
    description: '两侧楼宇的街道，路灯，夜戏',
  } as unknown as Scene);
  const sv2 = createSceneVersion(scene2.id, streetTemplate(), '初始模板：街道');
  col<Scene>('scenes').update(scene2.id, { active_version_id: sv2.id });

  // 资产
  const asset1 = col<Asset>('assets').insert({
    id: newId('asset'),
    ...base(),
    workspace_id: ws.id,
    project_id: project.id,
    asset_type: 'product',
    name: '甲方品牌冰箱',
    category: '家电',
    brand: '晶致电器',
    description: '植入广告道具：银灰色双开门冰箱，正面 Logo 位于右上角',
    tags: ['品牌', '植入', '冰箱'],
    rights_json: { source: '甲方提供', license: '项目内使用', scope: '本剧全部分镜与成片' },
    meta_json: { 尺寸: '90×70×180cm', 颜色: '银灰', 可见特征: '右上角发光 Logo' },
  } as Asset);
  col<AssetVersion>('asset_versions').insert({
    id: newId('aver'),
    ...base(),
    asset_id: asset1.id,
    version: 1,
    media_ids: [],
    note: '初始版本',
  } as AssetVersion);
  col<Asset>('assets').update(asset1.id, { active_version_id: col<AssetVersion>('asset_versions').find((v) => v.asset_id === asset1.id)[0]?.id });

  // 剧本 + 场次 + 镜头
  const script = col<Script>('scripts').insert({
    id: newId('script'),
    ...base(),
    project_id: project.id,
    title: '城市奇遇',
    logline: '一位年轻创作者在Deadline之夜发现城市另有脾气',
    status: 'draft',
    version: 1,
    structured_content: {
      synopsis: '（待生成）',
      genres: ['轻喜剧', '都市'],
      characters: [{ name: '林晓', bio: '青年创作者' }, { name: '陈默', bio: '技术合伙人' }],
      episodes: [],
    },
    source_brief: '讲述两位年轻创作者为一支广告短片极限赶工，意外发现甲方冰箱藏着一个秘密。',
  } as Script);

  const storyScene = col<StoryScene>('story_scenes').insert({
    id: newId('ss'),
    ...base(),
    project_id: project.id,
    script_id: script.id,
    episode_index: 1,
    order_no: 1,
    title: '第1场：深夜工作室',
    scene_id: scene1.id,
    time_of_day: '夜晚',
    environment_state: '灯全开，桌面散乱',
    summary: '林晓与陈默赶工，发现冰箱异响',
  } as StoryScene);

  const shot1 = col<Shot>('shots').insert({
    id: newId('shot'),
    ...base(),
    project_id: project.id,
    story_scene_id: storyScene.id,
    order_no: 1,
    title: '开场：工作室全景',
    duration: 4,
    duration_frames: 4 * 24,
    fps: 24,
    continuity_type: 'CUT',
    budget_source: 'manual',
    status: 'draft',
    shot_language_json: {
      shot_size: '全景',
      camera_angle: '平拍',
      camera_move: '缓推',
      composition: '对称构图，冰箱入画',
      subject_action: '林晓伏案工作，陈默调试设备',
      environment: '创意工作室夜景',
      lighting: '暖色台灯，窗外城市光斑',
    },
    first_frame_prompt: '深夜创意工作室全景，暖色台灯',
    motion_prompt: '缓推',
    negative_prompt: '模糊, 变形, 水印',
    character_refs: [{ character_id: char1.id, look_id: look1.id, state_json: { emotion: '专注', action: '伏案速写' } }],
    asset_refs: [{ asset_id: asset1.id, role_in_shot: '画面右侧入画' }],
  } as Shot);
  const shot2 = col<Shot>('shots').insert({
    id: newId('shot'),
    ...base(),
    project_id: project.id,
    story_scene_id: storyScene.id,
    order_no: 2,
    title: '冰箱特写',
    duration: 3,
    duration_frames: 3 * 24,
    fps: 24,
    continuity_type: 'CUT',
    budget_source: 'manual',
    status: 'draft',
    shot_language_json: {
      shot_size: '特写',
      camera_angle: '微仰',
      camera_move: '固定',
      composition: '冰箱正面占满画幅，Logo 清晰',
      subject_action: '冰箱门缝透出微光，轻微震动',
      environment: '创意工作室夜景',
      lighting: '冷光从门缝渗出',
    },
    first_frame_prompt: '品牌冰箱特写，门缝透出蓝光',
    motion_prompt: '固定镜头，微光呼吸感',
    character_refs: [],
    asset_refs: [{ asset_id: asset1.id, role_in_shot: '主体' }],
  } as Shot);
  const shot3 = col<Shot>('shots').insert({
    id: newId('shot'),
    ...base(),
    project_id: project.id,
    story_scene_id: storyScene.id,
    order_no: 3,
    title: '两人对视',
    duration: 3,
    duration_frames: 3 * 24,
    fps: 24,
    continuity_type: 'CUT',
    budget_source: 'manual',
    status: 'draft',
    shot_language_json: {
      shot_size: '近景',
      camera_angle: '过肩',
      camera_move: '手持微晃',
      composition: '过肩构图',
      subject_action: '两人对视，各自停下手里的活',
      environment: '创意工作室夜景',
      lighting: '侧光，面部半明半暗',
    },
    first_frame_prompt: '过肩近景，两人对视',
    motion_prompt: '手持跟拍微晃',
    character_refs: [
      { character_id: char1.id, look_id: look1.id, state_json: { emotion: '惊讶' } },
      { character_id: char2.id, state_json: { emotion: '警觉', action: '放下耳机' } },
    ],
    asset_refs: [],
  } as Shot);

  // 默认时间线（空）
  col<Timeline>('timelines').insert({
    id: newId('tl'),
    ...base(),
    project_id: project.id,
    name: '主线时间线',
    fps: 24,
    width: 1920,
    height: 1080,
    tracks: [
      { id: newId('trk'), kind: 'video', name: '视频轨 1', clips: [] },
      { id: newId('trk'), kind: 'subtitle', name: '字幕轨', clips: [] },
    ],
  } as Timeline);

  // 示例画布
  col<WorkflowGraph>('workflow_graphs').insert({
    id: newId('wf'),
    ...base(),
    project_id: project.id,
    name: '示例：分镜生成流程',
    status: 'draft',
    version: 1,
    graph_json: {
      nodes: [
        { id: 'n1', node_type: 'input.character', label: '林晓', position: { x: 40, y: 60 }, config: { character_id: char1.id } },
        { id: 'n2', node_type: 'input.asset', label: '品牌冰箱', position: { x: 40, y: 220 }, config: { asset_id: asset1.id } },
        { id: 'n3', node_type: 'gen.image', label: '分镜图生成', position: { x: 360, y: 120 }, config: { prompt: '深夜工作室，冰箱入画，电影感', width: 960, height: 540 } },
        { id: 'n4', node_type: 'gen.video', label: '图生视频', position: { x: 680, y: 120 }, config: { motion: '缓推', duration: 4, fps: 12 } },
        { id: 'n5', node_type: 'review.approve', label: '人工审核', position: { x: 980, y: 120 }, config: { note: '检查分镜与视频' } },
      ],
      edges: [
        { id: 'e1', source: 'n1', source_port: 'character', target: 'n3', target_port: 'character' },
        { id: 'e2', source: 'n2', source_port: 'asset', target: 'n3', target_port: 'asset' },
        { id: 'e3', source: 'n3', source_port: 'image', target: 'n4', target_port: 'image' },
        { id: 'e4', source: 'n4', source_port: 'video', target: 'n5', target_port: 'video' },
      ],
      viewport: { x: 0, y: 0, zoom: 0.9 },
    },
  } as WorkflowGraph);

  console.log(`[seed] 完成：项目「${project.name}」，角色 2，场景 2，资产 1，镜头 3`);
  void shot1; void shot2; void shot3;
}
