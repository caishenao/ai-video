import type {
  CapabilityType,
  HttpMethod,
  ModelApiProtocol,
  ModelConfig,
  ModelProvider,
  ModelProviderType,
  VideoGenMode,
  VideoMaterialApiConfig,
  VoicePreset,
} from '@/api/types';

export type ModelDomain = 'video' | 'llm' | 'image' | 'audio' | 'other';

export const DOMAIN_META: Record<
  Exclude<ModelDomain, 'other'>,
  {
    key: Exclude<ModelDomain, 'other'>;
    label: string;
    shortLabel: string;
    description: string;
    defaultCapability: CapabilityType;
    capabilities: CapabilityType[];
    accent: string;
  }
> = {
  video: {
    key: 'video',
    label: '视频模型',
    shortLabel: '视频生成',
    description: '文生视频、图生视频（I2V）、视频生视频（V2V）与素材组/素材接口',
    defaultCapability: 'video_gen',
    capabilities: ['video_gen', 'video_repaint'],
    accent: 'rgba(139, 92, 246, 0.22)',
  },
  llm: {
    key: 'llm',
    label: 'LLM 大模型',
    shortLabel: 'LLM 对话',
    description: '生成剧本、代码等文本，同时支持多模态模型理解图像',
    defaultCapability: 'text',
    capabilities: ['text', 'vision'],
    accent: 'rgba(109, 141, 255, 0.22)',
  },
  image: {
    key: 'image',
    label: '图片生成',
    shortLabel: '图片生成',
    description: '文生图、图生图、多视角参考图、分镜首尾帧与图像编辑',
    defaultCapability: 'image_gen',
    capabilities: ['image_gen', 'image_edit'],
    accent: 'rgba(52, 211, 153, 0.22)',
  },
  audio: {
    key: 'audio',
    label: '声音模型',
    shortLabel: '声音/TTS',
    description: '角色配音 TTS、音色克隆、变声与语音识别转写（ASR）',
    defaultCapability: 'tts',
    capabilities: ['tts', 'voice_conversion', 'asr'],
    accent: 'rgba(251, 191, 36, 0.22)',
  },
};

export function domainOfCapability(cap?: string): ModelDomain {
  if (!cap) return 'other';
  if (cap === 'text' || cap === 'vision') return 'llm';
  if (cap === 'video_gen' || cap === 'video_repaint') return 'video';
  if (cap === 'image_gen' || cap === 'image_edit') return 'image';
  if (cap === 'tts' || cap === 'asr' || cap === 'voice_conversion') return 'audio';
  return 'other';
}

export const CAPABILITY_LABELS: Record<string, string> = {
  text: '纯文本模型',
  vision: '多模态模型（文本与图像）',
  image_gen: '图像生成',
  image_edit: '图像编辑 / 图生图',
  video_gen: '视频生成',
  video_repaint: '视频转绘 / V2V',
  tts: '语音合成 (TTS)',
  voice_conversion: '音色克隆 / 变声',
  asr: '语音识别 (ASR)',
  '3d_gen': '3D 生成',
  segmentation: '画面分割',
};

export function defaultLlmProtocolForProvider(providerType?: string): ModelApiProtocol {
  if (providerType === 'openai_responses') return 'openai_responses';
  if (providerType === 'anthropic') return 'anthropic_claude';
  if (providerType === 'gemini') return 'google_gemini';
  return 'openai_chat';
}

export const PROVIDER_TYPE_OPTIONS: Array<{
  value: ModelProviderType;
  label: string;
  desc: string;
  baseUrlPlaceholder: string;
  defaultAuthMode: 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'custom_header' | 'none';
  defaultHeaderName?: string;
}> = [
  {
    value: 'openai_compatible',
    label: 'OpenAI 兼容（Chat / 生图 / 视频 / 语音）',
    desc: 'OpenAI 官方、中转网关、vLLM、OneAPI / NewAPI 等',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'openai_responses',
    label: 'OpenAI Responses (responseId)',
    desc: '专用于 /v1/responses 协议，支持 previous_response_id 上下文链',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'anthropic',
    label: 'Anthropic Claude',
    desc: 'Claude Messages API（x-api-key + anthropic-version）',
    baseUrlPlaceholder: 'https://api.anthropic.com/v1',
    defaultAuthMode: 'x-api-key',
  },
  {
    value: 'gemini',
    label: 'Google Gemini',
    desc: 'Gemini generateContent API（x-goog-api-key 或 ?key=）',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com/v1beta',
    defaultAuthMode: 'x-goog-api-key',
  },
  {
    value: 'volcengine',
    label: '火山引擎方舟 / Seedance',
    desc: '支持 Seedance 视频生成、素材组与素材接口、豆包 LLM/生图',
    baseUrlPlaceholder: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'grsai',
    label: 'grsai 网关（MiniMax 海螺等）',
    desc: 'grsai 国内/全球视频与图片生成网关',
    baseUrlPlaceholder: 'https://grsai.dakka.com.cn',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'kling',
    label: '可灵 Kling / 异步视频平台',
    desc: '可灵或兼容异步视频任务与素材参考的视频服务',
    baseUrlPlaceholder: 'https://api.klingai.com/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'elevenlabs',
    label: 'ElevenLabs（语音 / 音色克隆）',
    desc: '高质量多语种 TTS 与音色克隆（xi-api-key）',
    baseUrlPlaceholder: 'https://api.elevenlabs.io/v1',
    defaultAuthMode: 'custom_header',
    defaultHeaderName: 'xi-api-key',
  },
  {
    value: 'minimax',
    label: 'MiniMax（海螺视频 / T2A 声音）',
    desc: 'MiniMax 视频生成与语音合成接口',
    baseUrlPlaceholder: 'https://api.minimax.chat/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'comfyui',
    label: 'ComfyUI（本地/私有工作流）',
    desc: '通过工作流模板执行图像或视频生成',
    baseUrlPlaceholder: 'http://127.0.0.1:8188',
    defaultAuthMode: 'none',
  },
  {
    value: 'ollama',
    label: 'Ollama（本地模型）',
    desc: '本地 OpenAI 兼容端点',
    baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
    defaultAuthMode: 'none',
  },
  {
    value: 'vllm',
    label: 'vLLM（自建推理集群）',
    desc: '高性能自托管 OpenAI 兼容服务',
    baseUrlPlaceholder: 'http://127.0.0.1:8000/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'custom',
    label: '自定义 HTTP 网关',
    desc: '自定义鉴权头与任意自定义端点路径',
    baseUrlPlaceholder: 'https://your-gateway.example.com/v1',
    defaultAuthMode: 'bearer',
  },
  {
    value: 'mock',
    label: 'Mock（内置离线模拟）',
    desc: '无需网络，用于离线演示与流程联调',
    baseUrlPlaceholder: '',
    defaultAuthMode: 'none',
  },
];

export function providerTypeLabel(type?: string): string {
  return PROVIDER_TYPE_OPTIONS.find((o) => o.value === type)?.label.split('（')[0] ?? type ?? '未知';
}

// ==================== 协议选项 ====================

export const LLM_PROTOCOLS: Array<{
  value: ModelApiProtocol;
  label: string;
  badge: string;
  defaultPath: string;
  tagType: '' | 'primary' | 'success' | 'warning' | 'info';
}> = [
  {
    value: 'openai_responses',
    label: 'OpenAI Responses',
    badge: 'Responses · responseId',
    defaultPath: '/responses',
    tagType: 'primary',
  },
  {
    value: 'openai_chat',
    label: 'OpenAI Chat Completions',
    badge: 'OpenAI Chat',
    defaultPath: '/chat/completions',
    tagType: 'success',
  },
  {
    value: 'anthropic_claude',
    label: 'Anthropic Claude',
    badge: 'Claude Messages',
    defaultPath: '/messages',
    tagType: 'warning',
  },
  {
    value: 'google_gemini',
    label: 'Google Gemini',
    badge: 'Gemini',
    defaultPath: '/models/{model}:generateContent',
    tagType: 'info',
  },
];

export const IMAGE_PROTOCOLS: Array<{
  value: ModelApiProtocol;
  label: string;
  badge: string;
  generatePath: string;
  editPath: string;
  desc: string;
}> = [
  {
    value: 'openai_images',
    label: 'OpenAI Images 标准',
    badge: 'OpenAI Images',
    generatePath: '/images/generations',
    editPath: '/images/edits',
    desc: '支持文生图 /images/generations 与图生图 /images/edits（自动回退）',
  },
  {
    value: 'google_gemini_image',
    label: 'Google Gemini Image',
    badge: 'Gemini Image',
    generatePath: '/models/{model}:generateContent',
    editPath: '/models/{model}:generateContent',
    desc: '通过 Gemini generateContent (IMAGE modality) 生成与编辑图片',
  },
  {
    value: 'grsai_image',
    label: 'grsai 图片网关',
    badge: 'grsai Image',
    generatePath: '/v1/draw/nano-banana',
    editPath: '/v1/draw/nano-banana',
    desc: '异步图片生成与多图参考网关',
  },
  {
    value: 'comfyui_image',
    label: 'ComfyUI 工作流',
    badge: 'ComfyUI',
    generatePath: '/prompt',
    editPath: '/prompt',
    desc: '通过 ComfyUI 工作流执行文生图/图生图',
  },
  {
    value: 'custom_image',
    label: '自定义 HTTP 生图',
    badge: '自定义生图',
    generatePath: '/images/generations',
    editPath: '/images/edits',
    desc: '自由填写生成路径、编辑路径与参考图传递方式',
  },
];

export const VIDEO_PROTOCOLS: Array<{
  value: ModelApiProtocol;
  label: string;
  badge: string;
  submitPath: string;
  statusPath: string;
  contentPath: string;
  cancelPath: string;
  desc: string;
}> = [
  {
    value: 'volcengine_seedance',
    label: '火山方舟 / Seedance（含素材组与素材）',
    badge: 'Seedance · 素材库',
    submitPath: '/contents/generations/tasks',
    statusPath: '/contents/generations/tasks/{id}',
    contentPath: '',
    cancelPath: '/contents/generations/tasks/{id}',
    desc: '支持文生视频、图生视频（I2V）、视频生视频（V2V）及素材组/素材接口',
  },
  {
    value: 'openai_video',
    label: 'OpenAI 兼容视频 (/videos)',
    badge: 'OpenAI Video',
    submitPath: '/videos',
    statusPath: '/videos/{id}',
    contentPath: '/videos/{id}/content',
    cancelPath: '/videos/{id}',
    desc: 'Sora / OpenAI 兼容三段式提交→轮询→取回接口',
  },
  {
    value: 'grsai_video',
    label: 'grsai 网关（MiniMax 海螺）',
    badge: 'grsai Video',
    submitPath: '/v1/api/generate',
    statusPath: '/v1/api/result',
    contentPath: '',
    cancelPath: '',
    desc: 'grsai 异步视频生成（支持首尾帧与最多 9 张参考图）',
  },
  {
    value: 'kling_video',
    label: '可灵 Kling 异步视频',
    badge: 'Kling Video',
    submitPath: '/videos/image2video',
    statusPath: '/videos/image2video/{id}',
    contentPath: '',
    cancelPath: '',
    desc: '支持图生视频、首尾帧、运镜与动作参考',
  },
  {
    value: 'comfyui_video',
    label: 'ComfyUI 视频工作流',
    badge: 'ComfyUI Video',
    submitPath: '/prompt',
    statusPath: '/history/{id}',
    contentPath: '/view',
    cancelPath: '',
    desc: '通过 ComfyUI 工作流节点生成视频',
  },
  {
    value: 'custom_video',
    label: '自定义视频接口',
    badge: '自定义视频',
    submitPath: '/videos',
    statusPath: '/videos/{id}',
    contentPath: '',
    cancelPath: '',
    desc: '完全自定义视频提交/轮询路径、字段映射与素材组/素材接口',
  },
];

export const AUDIO_PROTOCOLS: Array<{
  value: ModelApiProtocol;
  label: string;
  badge: string;
  speechPath: string;
  voicesPath: string;
  clonePath: string;
  transcribePath: string;
  defaultFormat: string;
  sampleRate: number;
  desc: string;
}> = [
  {
    value: 'openai_audio',
    label: 'OpenAI Audio (/audio/speech)',
    badge: 'OpenAI Audio',
    speechPath: '/audio/speech',
    voicesPath: '',
    clonePath: '',
    transcribePath: '/audio/transcriptions',
    defaultFormat: 'mp3',
    sampleRate: 24000,
    desc: '标准 OpenAI TTS 与 Whisper ASR 接口',
  },
  {
    value: 'elevenlabs_audio',
    label: 'ElevenLabs（TTS + 音色克隆）',
    badge: 'ElevenLabs',
    speechPath: '/text-to-speech/{voice_id}',
    voicesPath: '/voices',
    clonePath: '/voices/add',
    transcribePath: '/speech-to-text',
    defaultFormat: 'mp3',
    sampleRate: 44100,
    desc: '多语种情感配音与即时声音克隆',
  },
  {
    value: 'minimax_audio',
    label: 'MiniMax T2A 语音',
    badge: 'MiniMax Audio',
    speechPath: '/t2a_v2',
    voicesPath: '/get_voice',
    clonePath: '/voice_clone',
    transcribePath: '',
    defaultFormat: 'mp3',
    sampleRate: 32000,
    desc: 'MiniMax 高表现力中文/多语种配音与克隆',
  },
  {
    value: 'volcengine_audio',
    label: '火山引擎语音合成 / 复刻',
    badge: '火山语音',
    speechPath: '/tts',
    voicesPath: '/voices',
    clonePath: '/voice_clone',
    transcribePath: '/asr',
    defaultFormat: 'mp3',
    sampleRate: 24000,
    desc: '豆包大模型语音合成与声音复刻接口',
  },
  {
    value: 'fish_audio',
    label: 'Fish Audio / CosyVoice / GPT-SoVITS',
    badge: '开源/克隆语音',
    speechPath: '/v1/tts',
    voicesPath: '/v1/models',
    clonePath: '/v1/models',
    transcribePath: '/v1/asr',
    defaultFormat: 'wav',
    sampleRate: 24000,
    desc: '开源或托管声音克隆推理服务',
  },
  {
    value: 'custom_audio',
    label: '自定义声音 HTTP 接口',
    badge: '自定义声音',
    speechPath: '/audio/speech',
    voicesPath: '/voices',
    clonePath: '/voices/clone',
    transcribePath: '/audio/transcriptions',
    defaultFormat: 'mp3',
    sampleRate: 24000,
    desc: '自定义合成/音色列表/克隆/识别端点',
  },
];

export const VIDEO_MODE_OPTIONS: Array<{ value: VideoGenMode; label: string; short: string }> = [
  { value: 't2v', label: '文生视频 (T2V)', short: '文生视频' },
  { value: 'i2v', label: '图生视频 (I2V)', short: '图生视频' },
  { value: 'v2v', label: '视频生视频 (V2V)', short: '视频生视频' },
  { value: 'first_last_frame', label: '首尾帧引导', short: '首尾帧' },
  { value: 'multi_ref', label: '多素材参考', short: '多参考' },
  { value: 'extend', label: '视频续写', short: '续写' },
  { value: 'repaint', label: '视频转绘/编辑', short: '转绘' },
];

export const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const DEFAULT_VOICE_PRESETS: Record<string, VoicePreset[]> = {
  openai_audio: [
    { id: 'alloy', name: 'Alloy（中性清晰）', language: '多语种', gender: '中性', style: '旁白/通用' },
    { id: 'nova', name: 'Nova（温暖女声）', language: '多语种', gender: '女', style: '自然亲和' },
    { id: 'echo', name: 'Echo（沉稳男声）', language: '多语种', gender: '男', style: '叙述/纪录片' },
    { id: 'shimmer', name: 'Shimmer（清亮女声）', language: '多语种', gender: '女', style: '活力/广告' },
  ],
  minimax_audio: [
    { id: 'female-shaonv', name: '少女音色', language: 'zh-CN', gender: '女', style: '青春灵动' },
    { id: 'male-qn-qingse', name: '青涩青年', language: 'zh-CN', gender: '男', style: '日常对话' },
    { id: 'presenter_male', name: '沉稳播音男', language: 'zh-CN', gender: '男', style: '解说/旁白' },
  ],
};

// ==================== 视频素材组 & 素材接口一键预设 ====================

export function buildMaterialApiPreset(preset: 'volcengine_ark' | 'rest_standard' | 'openai_files' | 'custom'): VideoMaterialApiConfig {
  if (preset === 'volcengine_ark') {
    return {
      enabled: true,
      preset: 'volcengine_ark',
      base_url: '',
      auth_mode: 'inherit',
      auth_header: '',
      upload_mode: 'json_url',
      file_field: 'file',
      url_field: 'URL',
      group_id_field: 'GroupId',
      id_response_path: 'Result.Id',
      status_response_path: 'Result.Status',
      ready_statuses: ['Active', 'ready', 'succeeded'],
      supported_media_types: ['image', 'video', 'audio'],
      default_group_id: '',
      group_endpoints: {
        create: { method: 'POST', path: '/asset_groups', action: 'CreateAssetGroup', notes: '创建素材组（按项目/角色归类）' },
        list: { method: 'GET', path: '/asset_groups', action: 'ListAssetGroups', notes: '分页查询素材组' },
        get: { method: 'GET', path: '/asset_groups/{group_id}', action: 'GetAssetGroup', notes: '获取素材组详情' },
        update: { method: 'PATCH', path: '/asset_groups/{group_id}', action: 'UpdateAssetGroup', notes: '更新素材组名称/描述' },
        delete: { method: 'DELETE', path: '/asset_groups/{group_id}', action: 'DeleteAssetGroup', notes: '删除素材组' },
      },
      material_endpoints: {
        upload: { method: 'POST', path: '/assets', action: 'CreateAsset', notes: '上传/登记图片或视频素材到素材组' },
        list: { method: 'GET', path: '/assets', action: 'ListAssets', notes: '按素材组查询图片/视频素材' },
        get: { method: 'GET', path: '/assets/{material_id}', action: 'GetAsset', notes: '查询素材审核与就绪状态' },
        delete: { method: 'DELETE', path: '/assets/{material_id}', action: 'DeleteAsset', notes: '删除单个素材' },
      },
      notes: '适配火山方舟 / Seedance 素材组与素材库规范，图片与视频素材入库后可在 I2V / V2V 生成时按素材 ID 引用',
    };
  }
  if (preset === 'openai_files') {
    return {
      enabled: true,
      preset: 'openai_files',
      base_url: '',
      auth_mode: 'inherit',
      auth_header: '',
      upload_mode: 'multipart',
      file_field: 'file',
      url_field: 'url',
      group_id_field: 'purpose',
      id_response_path: 'id',
      status_response_path: 'status',
      ready_statuses: ['processed', 'ready', 'succeeded'],
      supported_media_types: ['image', 'video'],
      default_group_id: '',
      group_endpoints: {
        create: { method: 'POST', path: '/material-groups', notes: '可选：网关扩展素材组' },
        list: { method: 'GET', path: '/material-groups', notes: '查询素材组' },
        get: { method: 'GET', path: '/material-groups/{group_id}', notes: '素材组详情' },
        update: { method: 'PATCH', path: '/material-groups/{group_id}', notes: '更新素材组' },
        delete: { method: 'DELETE', path: '/material-groups/{group_id}', notes: '删除素材组' },
      },
      material_endpoints: {
        upload: { method: 'POST', path: '/files', notes: 'multipart 上传图片/视频文件获取 file_id' },
        list: { method: 'GET', path: '/files', notes: '列出已上传文件' },
        get: { method: 'GET', path: '/files/{material_id}', notes: '查询文件处理状态' },
        delete: { method: 'DELETE', path: '/files/{material_id}', notes: '删除文件' },
      },
      notes: 'OpenAI Files 风格接口，通过 multipart 上传图片/视频获得 file_id 后供视频生成引用',
    };
  }
  // rest_standard / custom
  return {
    enabled: true,
    preset,
    base_url: '',
    auth_mode: 'inherit',
    auth_header: '',
    upload_mode: 'multipart',
    file_field: 'file',
    url_field: 'url',
    group_id_field: 'group_id',
    id_response_path: 'data.id',
    status_response_path: 'data.status',
    ready_statuses: ['ready', 'active', 'succeeded'],
    supported_media_types: ['image', 'video', 'audio'],
    default_group_id: '',
    group_endpoints: {
      create: { method: 'POST', path: '/material-groups', notes: '创建素材组' },
      list: { method: 'GET', path: '/material-groups', notes: '查询素材组列表' },
      get: { method: 'GET', path: '/material-groups/{group_id}', notes: '查询素材组详情' },
      update: { method: 'PATCH', path: '/material-groups/{group_id}', notes: '修改素材组' },
      delete: { method: 'DELETE', path: '/material-groups/{group_id}', notes: '删除素材组' },
    },
    material_endpoints: {
      upload: { method: 'POST', path: '/materials', notes: '上传图片/视频素材（返回素材 ID）' },
      list: { method: 'GET', path: '/materials', notes: '按素材组查询素材列表' },
      get: { method: 'GET', path: '/materials/{material_id}', notes: '查询素材详情与处理状态' },
      delete: { method: 'DELETE', path: '/materials/{material_id}', notes: '删除素材' },
    },
    notes: '标准 REST 素材组与素材接口，可直接根据实际网关路径调整 Method 与 Path',
  };
}

/** 推断模型显示用的协议徽标 */
export function protocolBadgeOf(model: ModelConfig, provider?: ModelProvider): { text: string; type: '' | 'primary' | 'success' | 'warning' | 'info' } {
  const proto = model.api_protocol;
  if (provider?.provider_type === 'mock' || proto === 'mock') {
    return { text: 'Mock 离线', type: 'info' };
  }
  const llm = LLM_PROTOCOLS.find((p) => p.value === proto);
  if (llm) return { text: llm.badge, type: llm.tagType };
  const vid = VIDEO_PROTOCOLS.find((p) => p.value === proto);
  if (vid) return { text: vid.badge, type: 'primary' };
  const img = IMAGE_PROTOCOLS.find((p) => p.value === proto);
  if (img) return { text: img.badge, type: 'success' };
  const aud = AUDIO_PROTOCOLS.find((p) => p.value === proto);
  if (aud) return { text: aud.badge, type: 'warning' };

  // 兼容旧数据（尚未显式保存 api_protocol）
  if (provider?.provider_type === 'anthropic') return { text: 'Claude Messages', type: 'warning' };
  if (provider?.provider_type === 'gemini') return { text: 'Gemini', type: 'info' };
  if (provider?.provider_type === 'openai_responses') return { text: 'Responses · responseId', type: 'primary' };
  if (provider?.provider_type === 'grsai') return { text: 'grsai 网关', type: 'primary' };
  if (provider?.provider_type === 'volcengine') return { text: '火山方舟', type: 'primary' };
  if (provider?.provider_type === 'comfyui') return { text: 'ComfyUI', type: 'info' };
  if (provider?.provider_type === 'elevenlabs') return { text: 'ElevenLabs', type: 'warning' };
  if (model.capability === 'text' || model.capability === 'vision') return { text: 'OpenAI Chat', type: 'success' };
  if (model.capability === 'image_gen' || model.capability === 'image_edit') return { text: 'OpenAI Images', type: 'success' };
  if (model.capability === 'video_gen' || model.capability === 'video_repaint') return { text: 'OpenAI Video', type: 'primary' };
  if (model.capability === 'tts' || model.capability === 'asr' || model.capability === 'voice_conversion') return { text: 'OpenAI Audio', type: 'warning' };
  return { text: provider?.provider_type ?? '自定义', type: 'info' };
}
