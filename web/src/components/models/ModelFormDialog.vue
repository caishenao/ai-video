<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId, watch } from 'vue';
import { ElMessage, type SelectV2Instance } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type {
  ApiEndpointSpec,
  CapabilityType,
  HttpMethod,
  ModelApiProtocol,
  ModelAuthMode,
  ModelConfig,
  ModelProvider,
  VideoGenMode,
  VoicePreset,
} from '@/api/types';
import {
  AUDIO_PROTOCOLS,
  CAPABILITY_LABELS,
  DEFAULT_VOICE_PRESETS,
  DOMAIN_META,
  HTTP_METHODS,
  IMAGE_PROTOCOLS,
  LLM_PROTOCOLS,
  VIDEO_MODE_OPTIONS,
  VIDEO_PROTOCOLS,
  buildMaterialApiPreset,
  defaultLlmProtocolForProvider,
  domainOfCapability,
  type ModelDomain,
} from './modelPresets';

const props = defineProps<{
  visible: boolean;
  editing: ModelConfig | null;
  defaultDomain?: Exclude<ModelDomain, 'other'>;
  initialVideoTab?: 'basic' | 'endpoints' | 'materials';
  providers: ModelProvider[];
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'saved'): void;
}>();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

const domain = ref<Exclude<ModelDomain, 'other'>>('video');
const videoSubTab = ref<'basic' | 'endpoints' | 'materials'>('basic');
const llmAdvancedOpen = ref(false);
const llmAdvancedId = useId();
const saving = ref(false);
const upstreamOptions = ref<Array<{ value: string; label: string }>>([]);
const upstreamSelector = ref<SelectV2Instance>();
const loadingUpstream = ref(false);
const upstreamMessage = ref('');
let upstreamRequest = 0;

interface EndpointRow {
  method: HttpMethod;
  path: string;
  action: string;
}

function emptyEndpoint(method: HttpMethod = 'POST', path = '', action = ''): EndpointRow {
  return { method, path, action };
}

const form = reactive({
  provider_id: '',
  model_id: '',
  display_name: '',
  capability: 'video_gen' as CapabilityType,
  api_protocol: 'volcengine_seedance' as ModelApiProtocol,
  enabled: true,
  is_default: false,
  weight_license: '',
  notes: '',
  concurrency: 2,

  // ---- LLM ----
  llm_endpoint_path: '',
  llm_auth_mode: 'inherit' as ModelAuthMode,
  llm_use_response_id: true,
  llm_store_response: true,
  llm_reasoning_effort: '' as '' | 'low' | 'medium' | 'high',
  llm_anthropic_version: '2023-06-01',
  llm_context: 128000,
  llm_max_tokens: 4096,
  llm_temperature: 0.7,
  ff_json_mode: true,
  ff_streaming: true,
  ff_reasoning: false,
  ff_response_id_chain: false,
  ff_tool_calling: true,

  // ---- Image ----
  img_generate_path: '/images/generations',
  img_edit_path: '/images/edits',
  img_status_path: '',
  img_reference_mode: 'auto' as 'auto' | 'multipart_edits' | 'json_data_url' | 'json_url',
  img_supported_sizes: '1024x1024,1536x1024,1024x1536',
  img_supported_ratios: '16:9,9:16,1:1,4:3,3:4',
  img_default_quality: 'high',
  img_response_format: 'auto' as 'auto' | 'url' | 'b64_json',
  max_images: 1,
  max_input_images: 4,
  ff_text_to_image: true,
  ff_reference_image: true,
  ff_multi_reference: true,
  ff_inpaint: false,
  ff_transparent_bg: false,

  // ---- Video ----
  max_duration: 10,
  min_duration: 1,
  duration_step: 1,
  supported_durations: '',
  fps: 24,
  max_resolution: '1080p',
  max_input_videos: 1,
  vid_supported_modes: ['t2v', 'i2v', 'v2v', 'first_last_frame'] as VideoGenMode[],
  vid_supported_ratios: '16:9,9:16,1:1',
  vid_supported_resolutions: '480p,720p,1080p',
  vid_submit_path: '/videos',
  vid_status_path: '/videos/{id}',
  vid_content_path: '/videos/{id}/content',
  vid_cancel_path: '/videos/{id}',
  vid_poll_interval_ms: 5000,
  vid_timeout_ms: 900000,
  vid_image_input_mode: 'auto' as 'auto' | 'url' | 'base64' | 'material_id',
  vid_video_input_mode: 'auto' as 'auto' | 'url' | 'base64' | 'material_id',
  vid_image_field: 'image',
  vid_last_frame_field: 'last_frame',
  vid_video_field: 'video',
  vid_material_group_field: 'asset_group_id',
  vid_material_ids_field: 'asset_ids',
  ff_first_frame: true,
  ff_last_frame: true,
  ff_duration_extend: false,
  ff_audio_sync: false,

  // ---- Video Material Group & Material API ----
  mat_enabled: false,
  mat_preset: 'volcengine_ark' as 'volcengine_ark' | 'rest_standard' | 'openai_files' | 'custom',
  mat_base_url: '',
  mat_auth_mode: 'inherit' as ModelAuthMode,
  mat_auth_header: '',
  mat_upload_mode: 'json_url' as 'multipart' | 'json_url' | 'json_base64',
  mat_file_field: 'file',
  mat_url_field: 'URL',
  mat_group_id_field: 'GroupId',
  mat_id_path: 'Result.Id',
  mat_status_path: 'Result.Status',
  mat_ready_statuses: 'Active,ready,succeeded',
  mat_media_types: ['image', 'video'] as Array<'image' | 'video' | 'audio'>,
  mat_default_group_id: '',
  mat_notes: '',
  mat_grp_create: emptyEndpoint('POST', '/asset_groups', 'CreateAssetGroup'),
  mat_grp_list: emptyEndpoint('GET', '/asset_groups', 'ListAssetGroups'),
  mat_grp_get: emptyEndpoint('GET', '/asset_groups/{group_id}', 'GetAssetGroup'),
  mat_grp_update: emptyEndpoint('PATCH', '/asset_groups/{group_id}', 'UpdateAssetGroup'),
  mat_grp_delete: emptyEndpoint('DELETE', '/asset_groups/{group_id}', 'DeleteAssetGroup'),
  mat_item_upload: emptyEndpoint('POST', '/assets', 'CreateAsset'),
  mat_item_list: emptyEndpoint('GET', '/assets', 'ListAssets'),
  mat_item_get: emptyEndpoint('GET', '/assets/{material_id}', 'GetAsset'),
  mat_item_delete: emptyEndpoint('DELETE', '/assets/{material_id}', 'DeleteAsset'),

  // ---- Audio / Voice ----
  aud_speech_path: '/audio/speech',
  aud_voices_path: '',
  aud_clone_path: '',
  aud_transcribe_path: '/audio/transcriptions',
  aud_default_voice: 'alloy',
  aud_voices: [] as VoicePreset[],
  aud_supported_formats: ['mp3', 'wav', 'flac', 'opus'] as string[],
  aud_default_format: 'mp3',
  aud_sample_rate: 24000,
  aud_default_speed: 1.0,
  aud_min_speed: 0.5,
  aud_max_speed: 2.0,
  aud_languages: 'zh-CN,en-US,ja-JP',
  aud_max_chars: 2000,
  ff_voice_clone: false,
  ff_emotion_control: false,
  ff_timestamps: false,
  ff_multilingual: true,

  // ---- Shared ----
  ff_seed: true,
  ff_negative_prompt: false,
});

const domainCapabilities = computed(() => DOMAIN_META[domain.value].capabilities);

const realProviders = computed(() => props.providers);

function applyMaterialPreset(preset: 'volcengine_ark' | 'rest_standard' | 'openai_files' | 'custom') {
  const cfg = buildMaterialApiPreset(preset);
  form.mat_enabled = true;
  form.mat_preset = preset;
  form.mat_upload_mode = cfg.upload_mode ?? 'multipart';
  form.mat_file_field = cfg.file_field ?? 'file';
  form.mat_url_field = cfg.url_field ?? 'url';
  form.mat_group_id_field = cfg.group_id_field ?? 'group_id';
  form.mat_id_path = cfg.id_response_path ?? 'id';
  form.mat_status_path = cfg.status_response_path ?? 'status';
  form.mat_ready_statuses = (cfg.ready_statuses ?? []).join(',');
  form.mat_media_types = [...(cfg.supported_media_types ?? ['image', 'video'])];
  form.mat_notes = cfg.notes ?? '';

  const setEp = (target: EndpointRow, src?: ApiEndpointSpec) => {
    target.method = src?.method ?? 'GET';
    target.path = src?.path ?? '';
    target.action = src?.action ?? '';
  };
  setEp(form.mat_grp_create, cfg.group_endpoints?.create);
  setEp(form.mat_grp_list, cfg.group_endpoints?.list);
  setEp(form.mat_grp_get, cfg.group_endpoints?.get);
  setEp(form.mat_grp_update, cfg.group_endpoints?.update);
  setEp(form.mat_grp_delete, cfg.group_endpoints?.delete);
  setEp(form.mat_item_upload, cfg.material_endpoints?.upload);
  setEp(form.mat_item_list, cfg.material_endpoints?.list);
  setEp(form.mat_item_get, cfg.material_endpoints?.get);
  setEp(form.mat_item_delete, cfg.material_endpoints?.delete);

  if (preset === 'volcengine_ark') {
    form.vid_image_input_mode = 'material_id';
    form.vid_video_input_mode = 'material_id';
    form.vid_material_group_field = 'asset_group_id';
    form.vid_material_ids_field = 'asset_ids';
  } else {
    form.vid_material_group_field = 'group_id';
    form.vid_material_ids_field = 'material_ids';
  }
}

function selectLlmProtocol(proto: ModelApiProtocol) {
  form.api_protocol = proto;
  const meta = LLM_PROTOCOLS.find((p) => p.value === proto);
  if (meta) form.llm_endpoint_path = meta.defaultPath;
  if (proto === 'openai_responses') {
    form.llm_use_response_id = true;
    form.llm_store_response = true;
    form.ff_response_id_chain = true;
  } else {
    form.ff_response_id_chain = false;
  }
}

function selectLlmProvider(providerId: string) {
  form.provider_id = providerId;
  const providerType = props.providers.find((provider) => provider.id === providerId)?.provider_type;
  selectLlmProtocol(defaultLlmProtocolForProvider(providerType));
}

async function loadUpstreamModels() {
  const request = ++upstreamRequest;
  const providerId = form.provider_id;
  loadingUpstream.value = true;
  upstreamMessage.value = '';
  try {
    const { items } = await api.get<ListResult<string>>(`/models/providers/${encodeURIComponent(providerId)}/upstream-models`);
    if (request !== upstreamRequest) return;
    upstreamOptions.value = items.map((id) => ({ value: id, label: id }));
    if (items.length) {
      await nextTick();
      if (request === upstreamRequest) upstreamSelector.value?.focus();
    } else {
      upstreamMessage.value = '供应商返回的模型列表为空。可以手动填写模型 ID。';
    }
  } catch (e) {
    if (request === upstreamRequest) {
      upstreamOptions.value = [];
      upstreamMessage.value = `${(e as Error).message}。可以手动填写模型 ID。`;
    }
  } finally {
    if (request === upstreamRequest) loadingUpstream.value = false;
  }
}

function selectVideoProtocol(proto: ModelApiProtocol) {
  form.api_protocol = proto;
  const meta = VIDEO_PROTOCOLS.find((p) => p.value === proto);
  if (meta) {
    form.vid_submit_path = meta.submitPath;
    form.vid_status_path = meta.statusPath;
    form.vid_content_path = meta.contentPath;
    form.vid_cancel_path = meta.cancelPath;
  }
  if (proto === 'volcengine_seedance' && !form.mat_enabled) {
    applyMaterialPreset('volcengine_ark');
  }
}

function selectImageProtocol(proto: ModelApiProtocol) {
  form.api_protocol = proto;
  const meta = IMAGE_PROTOCOLS.find((p) => p.value === proto);
  if (meta) {
    form.img_generate_path = meta.generatePath;
    form.img_edit_path = meta.editPath;
  }
}

function selectAudioProtocol(proto: ModelApiProtocol) {
  form.api_protocol = proto;
  const meta = AUDIO_PROTOCOLS.find((p) => p.value === proto);
  if (meta) {
    form.aud_speech_path = meta.speechPath;
    form.aud_voices_path = meta.voicesPath;
    form.aud_clone_path = meta.clonePath;
    form.aud_transcribe_path = meta.transcribePath;
    form.aud_default_format = meta.defaultFormat;
    form.aud_sample_rate = meta.sampleRate;
  }
  if (form.aud_voices.length === 0 && DEFAULT_VOICE_PRESETS[proto]) {
    form.aud_voices = DEFAULT_VOICE_PRESETS[proto].map((v) => ({ ...v }));
    form.aud_default_voice = form.aud_voices[0]?.id ?? '';
  }
}

function switchDomain(next: Exclude<ModelDomain, 'other'>) {
  domain.value = next;
  videoSubTab.value = 'basic';
  llmAdvancedOpen.value = false;
  form.capability = DOMAIN_META[next].defaultCapability;
  if (next === 'llm') {
    const providerType = props.providers.find((provider) => provider.id === form.provider_id)?.provider_type;
    selectLlmProtocol(defaultLlmProtocolForProvider(providerType));
  } else if (next === 'video') {
    selectVideoProtocol('volcengine_seedance');
  } else if (next === 'image') {
    selectImageProtocol('openai_images');
  } else if (next === 'audio') {
    selectAudioProtocol('openai_audio');
  }
}

function addVoiceRow() {
  form.aud_voices.push({ id: '', name: '', language: 'zh-CN', gender: '女', style: '' });
}

function removeVoiceRow(idx: number) {
  form.aud_voices.splice(idx, 1);
}

function fillVoicePreset() {
  const presets = DEFAULT_VOICE_PRESETS[form.api_protocol] ?? DEFAULT_VOICE_PRESETS.openai_audio;
  form.aud_voices = presets.map((v) => ({ ...v }));
  if (!form.aud_default_voice && form.aud_voices[0]) {
    form.aud_default_voice = form.aud_voices[0].id;
  }
}

function loadFromEditing(m: ModelConfig | null) {
  videoSubTab.value = props.initialVideoTab ?? 'basic';
  llmAdvancedOpen.value = false;
  const inferredDomain = m ? domainOfCapability(m.capability) : (props.defaultDomain ?? 'video');
  domain.value = inferredDomain === 'other' ? 'llm' : inferredDomain;

  const firstRealProvider = props.providers.find((p) => p.provider_type !== 'mock') ?? props.providers[0];
  const selectedProvider = props.providers.find((provider) => provider.id === m?.provider_id) ?? firstRealProvider;
  const lim = (m?.limits ?? {}) as Record<string, unknown>;
  const flags = (m?.feature_flags ?? {}) as Record<string, boolean | undefined>;
  const llm = m?.llm_config ?? {};
  const img = m?.image_config ?? {};
  const vid = m?.video_config ?? {};
  const mat = vid.material_api;
  const aud = m?.audio_config ?? {};

  // 推断默认协议
  let proto: ModelApiProtocol = m?.api_protocol ?? (
    domain.value === 'llm' ? defaultLlmProtocolForProvider(selectedProvider?.provider_type)
      : domain.value === 'video' ? 'openai_video'
        : domain.value === 'image' ? 'openai_images'
          : 'openai_audio'
  );
  if (!m) {
    proto = domain.value === 'llm' ? defaultLlmProtocolForProvider(firstRealProvider?.provider_type)
      : domain.value === 'video' ? 'volcengine_seedance'
        : domain.value === 'image' ? 'openai_images'
          : 'openai_audio';
  }

  Object.assign(form, {
    provider_id: m?.provider_id ?? firstRealProvider?.id ?? '',
    model_id: m?.model_id ?? '',
    display_name: m?.display_name ?? '',
    capability: (m?.capability ?? DOMAIN_META[domain.value].defaultCapability) as CapabilityType,
    api_protocol: proto,
    enabled: m?.enabled ?? true,
    is_default: m?.is_default ?? false,
    weight_license: (m?.license_profile as { weight_license?: string })?.weight_license ?? '',
    notes: m?.notes ?? '',
    concurrency: typeof lim.concurrency === 'number' ? lim.concurrency : 2,

    // LLM
    llm_endpoint_path: llm.endpoint_path ?? (LLM_PROTOCOLS.find((p) => p.value === proto)?.defaultPath ?? '/chat/completions'),
    llm_auth_mode: llm.auth_mode ?? 'inherit',
    llm_use_response_id: llm.use_response_id ?? (proto === 'openai_responses'),
    llm_store_response: llm.store_response ?? (proto === 'openai_responses'),
    llm_reasoning_effort: llm.reasoning_effort ?? '',
    llm_anthropic_version: llm.anthropic_version ?? '2023-06-01',
    llm_context: typeof lim.context === 'number' ? lim.context : 128000,
    llm_max_tokens: typeof llm.default_max_tokens === 'number' ? llm.default_max_tokens : (typeof lim.max_tokens === 'number' ? lim.max_tokens : 4096),
    llm_temperature: typeof llm.default_temperature === 'number' ? llm.default_temperature : 0.7,
    ff_json_mode: flags.json_mode ?? true,
    ff_streaming: flags.streaming ?? true,
    ff_reasoning: flags.reasoning === true,
    ff_response_id_chain: flags.response_id_chain ?? (proto === 'openai_responses'),
    ff_tool_calling: flags.tool_calling ?? true,

    // Image
    img_generate_path: img.generate_path ?? '/images/generations',
    img_edit_path: img.edit_path ?? '/images/edits',
    img_status_path: img.status_path ?? '',
    img_reference_mode: img.reference_mode ?? 'auto',
    img_supported_sizes: (img.supported_sizes ?? ['1024x1024', '1536x1024', '1024x1536']).join(','),
    img_supported_ratios: (img.supported_aspect_ratios ?? ['16:9', '9:16', '1:1', '4:3', '3:4']).join(','),
    img_default_quality: img.default_quality ?? 'high',
    img_response_format: img.response_format ?? 'auto',
    max_images: typeof lim.max_images === 'number' ? lim.max_images : 1,
    max_input_images: typeof lim.max_input_images === 'number' ? lim.max_input_images : (domain.value === 'video' ? 4 : 2),
    ff_text_to_image: flags.text_to_image ?? true,
    ff_reference_image: flags.reference_image ?? true,
    ff_multi_reference: flags.multi_reference ?? false,
    ff_inpaint: flags.inpaint === true,
    ff_transparent_bg: flags.transparent_bg === true,

    // Video
    max_duration: typeof lim.max_duration === 'number' ? lim.max_duration : (domain.value === 'audio' ? 60 : 10),
    min_duration: typeof lim.min_duration === 'number' ? lim.min_duration : 1,
    duration_step: typeof lim.duration_step === 'number' ? lim.duration_step : 1,
    supported_durations: Array.isArray(lim.supported_durations) ? (lim.supported_durations as number[]).join(',') : '',
    fps: typeof lim.fps === 'number' ? lim.fps : 24,
    max_resolution: typeof lim.max_resolution === 'string' ? lim.max_resolution : '1080p',
    max_input_videos: typeof lim.max_input_videos === 'number' ? lim.max_input_videos : 1,
    vid_supported_modes: vid.supported_modes?.length
      ? [...vid.supported_modes]
      : [
          ...(flags.text_to_video !== false ? (['t2v'] as VideoGenMode[]) : []),
          ...(flags.image_to_video !== false || flags.first_frame ? (['i2v'] as VideoGenMode[]) : []),
          ...(flags.video_to_video ? (['v2v'] as VideoGenMode[]) : []),
          ...(flags.last_frame ? (['first_last_frame'] as VideoGenMode[]) : []),
          ...(flags.multi_reference ? (['multi_ref'] as VideoGenMode[]) : []),
          ...(flags.duration_extend ? (['extend'] as VideoGenMode[]) : []),
        ],
    vid_supported_ratios: (vid.supported_aspect_ratios ?? ['16:9', '9:16', '1:1']).join(','),
    vid_supported_resolutions: (vid.supported_resolutions ?? ['480p', '720p', '1080p']).join(','),
    vid_submit_path: vid.endpoints?.submit_path ?? (VIDEO_PROTOCOLS.find((p) => p.value === proto)?.submitPath ?? '/videos'),
    vid_status_path: vid.endpoints?.status_path ?? (VIDEO_PROTOCOLS.find((p) => p.value === proto)?.statusPath ?? '/videos/{id}'),
    vid_content_path: vid.endpoints?.content_path ?? (VIDEO_PROTOCOLS.find((p) => p.value === proto)?.contentPath ?? ''),
    vid_cancel_path: vid.endpoints?.cancel_path ?? (VIDEO_PROTOCOLS.find((p) => p.value === proto)?.cancelPath ?? ''),
    vid_poll_interval_ms: vid.endpoints?.poll_interval_ms ?? 5000,
    vid_timeout_ms: vid.endpoints?.timeout_ms ?? 900000,
    vid_image_input_mode: vid.image_input_mode ?? 'auto',
    vid_video_input_mode: vid.video_input_mode ?? 'auto',
    vid_image_field: vid.image_field ?? 'image',
    vid_last_frame_field: vid.last_frame_field ?? 'last_frame',
    vid_video_field: vid.video_field ?? 'video',
    vid_material_group_field: vid.material_group_field ?? 'asset_group_id',
    vid_material_ids_field: vid.material_ids_field ?? 'asset_ids',
    ff_first_frame: flags.first_frame ?? true,
    ff_last_frame: flags.last_frame ?? false,
    ff_duration_extend: flags.duration_extend === true,
    ff_audio_sync: flags.audio_sync === true,

    // Audio
    aud_speech_path: aud.speech_path ?? '/audio/speech',
    aud_voices_path: aud.voices_path ?? '',
    aud_clone_path: aud.clone_path ?? '',
    aud_transcribe_path: aud.transcribe_path ?? '/audio/transcriptions',
    aud_default_voice: aud.default_voice ?? 'alloy',
    aud_voices: (aud.voices ?? []).map((v) => ({ ...v })),
    aud_supported_formats: aud.supported_formats?.length ? [...aud.supported_formats] : ['mp3', 'wav'],
    aud_default_format: aud.default_format ?? 'mp3',
    aud_sample_rate: aud.sample_rate ?? 24000,
    aud_default_speed: aud.default_speed ?? 1.0,
    aud_min_speed: aud.min_speed ?? 0.5,
    aud_max_speed: aud.max_speed ?? 2.0,
    aud_languages: (aud.supported_languages ?? ['zh-CN', 'en-US']).join(','),
    aud_max_chars: aud.max_chars ?? (typeof lim.max_chars === 'number' ? lim.max_chars : 2000),
    ff_voice_clone: flags.voice_clone === true || m?.capability === 'voice_conversion',
    ff_emotion_control: flags.emotion_control === true,
    ff_timestamps: flags.timestamps === true,
    ff_multilingual: flags.multilingual ?? true,

    // Shared
    ff_seed: flags.seed ?? false,
    ff_negative_prompt: flags.negative_prompt ?? false,
  });

  // 视频素材组/素材接口填充
  if (mat) {
    form.mat_enabled = mat.enabled;
    form.mat_preset = mat.preset ?? 'custom';
    form.mat_base_url = mat.base_url ?? '';
    form.mat_auth_mode = mat.auth_mode ?? 'inherit';
    form.mat_auth_header = mat.auth_header ?? '';
    form.mat_upload_mode = mat.upload_mode ?? 'multipart';
    form.mat_file_field = mat.file_field ?? 'file';
    form.mat_url_field = mat.url_field ?? 'url';
    form.mat_group_id_field = mat.group_id_field ?? 'group_id';
    form.mat_id_path = mat.id_response_path ?? 'id';
    form.mat_status_path = mat.status_response_path ?? 'status';
    form.mat_ready_statuses = (mat.ready_statuses ?? ['ready', 'Active', 'succeeded']).join(',');
    form.mat_media_types = mat.supported_media_types?.length ? [...mat.supported_media_types] : ['image', 'video'];
    form.mat_default_group_id = mat.default_group_id ?? '';
    form.mat_notes = mat.notes ?? '';

    const fillEp = (target: EndpointRow, src?: ApiEndpointSpec, defMethod: HttpMethod = 'GET') => {
      target.method = src?.method ?? defMethod;
      target.path = src?.path ?? '';
      target.action = src?.action ?? '';
    };
    fillEp(form.mat_grp_create, mat.group_endpoints?.create, 'POST');
    fillEp(form.mat_grp_list, mat.group_endpoints?.list, 'GET');
    fillEp(form.mat_grp_get, mat.group_endpoints?.get, 'GET');
    fillEp(form.mat_grp_update, mat.group_endpoints?.update, 'PATCH');
    fillEp(form.mat_grp_delete, mat.group_endpoints?.delete, 'DELETE');
    fillEp(form.mat_item_upload, mat.material_endpoints?.upload, 'POST');
    fillEp(form.mat_item_list, mat.material_endpoints?.list, 'GET');
    fillEp(form.mat_item_get, mat.material_endpoints?.get, 'GET');
    fillEp(form.mat_item_delete, mat.material_endpoints?.delete, 'DELETE');
  } else {
    applyMaterialPreset('volcengine_ark');
    form.mat_enabled = !m && domain.value === 'video' && proto === 'volcengine_seedance';
  }
}

watch(
  () => props.visible,
  (open) => {
    if (open) loadFromEditing(props.editing);
  },
);

watch([() => props.visible, () => form.provider_id, domain], () => {
  upstreamRequest++;
  loadingUpstream.value = false;
  upstreamOptions.value = [];
  upstreamMessage.value = '';
}, { flush: 'sync' });

function parseCsv(s: string): string[] {
  return s.split(/[,，]/).map((v) => v.trim()).filter(Boolean);
}

function toSpec(row: EndpointRow): ApiEndpointSpec | undefined {
  const path = row.path.trim();
  if (!path) return undefined;
  return {
    method: row.method,
    path,
    ...(row.action.trim() ? { action: row.action.trim() } : {}),
  };
}

async function save() {
  if (!form.provider_id) {
    ElMessage.warning('请选择所属供应商');
    return;
  }
  const modelId = form.model_id.trim();
  if (!modelId) {
    ElMessage.warning('请填写模型 ID');
    return;
  }

  const limits: Record<string, unknown> = { concurrency: form.concurrency };
  const feature_flags: Record<string, boolean> = {};
  const payload: Record<string, unknown> = {
    provider_id: form.provider_id,
    model_id: modelId,
    capability: form.capability,
    api_protocol: form.api_protocol,
    enabled: form.enabled,
    is_default: form.is_default,
    notes: form.notes.trim(),
    license_profile: { weight_license: form.weight_license.trim() },
  };
  if (domain.value !== 'llm') {
    payload.name = payload.display_name = form.display_name.trim() || modelId;
  } else if (props.editing && props.editing.model_id !== modelId) {
    payload.name = payload.display_name = modelId;
  }

  if (domain.value === 'llm') {
    limits.context = form.llm_context;
    limits.max_tokens = form.llm_max_tokens;
    Object.assign(feature_flags, {
      vision: form.capability === 'vision',
      json_mode: form.ff_json_mode,
      streaming: form.ff_streaming,
      reasoning: form.ff_reasoning,
      response_id_chain: form.api_protocol === 'openai_responses' ? form.llm_use_response_id : form.ff_response_id_chain,
      tool_calling: form.ff_tool_calling,
    });
    payload.llm_config = {
      endpoint_path: form.llm_endpoint_path.trim() || undefined,
      auth_mode: form.llm_auth_mode,
      use_response_id: form.api_protocol === 'openai_responses' ? form.llm_use_response_id : false,
      store_response: form.api_protocol === 'openai_responses' ? form.llm_store_response : false,
      reasoning_effort: form.llm_reasoning_effort || undefined,
      anthropic_version: form.api_protocol === 'anthropic_claude' ? (form.llm_anthropic_version.trim() || '2023-06-01') : undefined,
      default_temperature: form.llm_temperature,
      default_max_tokens: form.llm_max_tokens,
    };
  } else if (domain.value === 'image') {
    limits.max_images = form.max_images;
    limits.max_input_images = form.max_input_images;
    Object.assign(feature_flags, {
      text_to_image: form.ff_text_to_image,
      reference_image: form.ff_reference_image,
      multi_reference: form.ff_multi_reference,
      inpaint: form.ff_inpaint,
      transparent_bg: form.ff_transparent_bg,
      seed: form.ff_seed,
      negative_prompt: form.ff_negative_prompt,
    });
    payload.image_config = {
      generate_path: form.img_generate_path.trim() || '/images/generations',
      edit_path: form.img_edit_path.trim() || '/images/edits',
      status_path: form.img_status_path.trim() || undefined,
      reference_mode: form.img_reference_mode,
      supported_sizes: parseCsv(form.img_supported_sizes),
      supported_aspect_ratios: parseCsv(form.img_supported_ratios),
      default_quality: form.img_default_quality || undefined,
      response_format: form.img_response_format,
    };
  } else if (domain.value === 'video') {
    limits.max_duration = form.max_duration;
    limits.min_duration = form.min_duration;
    limits.duration_step = form.duration_step;
    const supportedDur = form.supported_durations
      .split(/[,，]/)
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
    if (supportedDur.length) limits.supported_durations = supportedDur;
    limits.fps = form.fps;
    limits.max_resolution = form.max_resolution;
    limits.max_input_images = form.max_input_images;
    limits.max_input_videos = form.max_input_videos;

    const modes = new Set(form.vid_supported_modes);
    Object.assign(feature_flags, {
      text_to_video: modes.has('t2v'),
      image_to_video: modes.has('i2v'),
      video_to_video: modes.has('v2v'),
      first_frame: form.ff_first_frame || modes.has('first_last_frame') || modes.has('i2v'),
      last_frame: form.ff_last_frame || modes.has('first_last_frame'),
      multi_reference: form.ff_multi_reference || modes.has('multi_ref'),
      duration_extend: form.ff_duration_extend || modes.has('extend'),
      reference_image: modes.has('i2v') || modes.has('multi_ref'),
      material_group: form.mat_enabled,
      audio_sync: form.ff_audio_sync,
      seed: form.ff_seed,
      negative_prompt: form.ff_negative_prompt,
    });

    payload.video_config = {
      endpoints: {
        submit_path: form.vid_submit_path.trim() || '/videos',
        status_path: form.vid_status_path.trim() || '/videos/{id}',
        content_path: form.vid_content_path.trim() || undefined,
        cancel_path: form.vid_cancel_path.trim() || undefined,
        poll_interval_ms: form.vid_poll_interval_ms,
        timeout_ms: form.vid_timeout_ms,
      },
      supported_modes: [...form.vid_supported_modes],
      supported_aspect_ratios: parseCsv(form.vid_supported_ratios),
      supported_resolutions: parseCsv(form.vid_supported_resolutions),
      image_input_mode: form.vid_image_input_mode,
      video_input_mode: form.vid_video_input_mode,
      image_field: form.vid_image_field.trim() || 'image',
      last_frame_field: form.vid_last_frame_field.trim() || 'last_frame',
      video_field: form.vid_video_field.trim() || 'video',
      material_group_field: form.vid_material_group_field.trim() || undefined,
      material_ids_field: form.vid_material_ids_field.trim() || undefined,
      material_api: {
        enabled: form.mat_enabled,
        preset: form.mat_preset,
        base_url: form.mat_base_url.trim() || undefined,
        auth_mode: form.mat_auth_mode,
        auth_header: form.mat_auth_header.trim() || undefined,
        upload_mode: form.mat_upload_mode,
        file_field: form.mat_file_field.trim() || 'file',
        url_field: form.mat_url_field.trim() || 'url',
        group_id_field: form.mat_group_id_field.trim() || 'group_id',
        id_response_path: form.mat_id_path.trim() || 'id',
        status_response_path: form.mat_status_path.trim() || 'status',
        ready_statuses: parseCsv(form.mat_ready_statuses),
        supported_media_types: [...form.mat_media_types],
        default_group_id: form.mat_default_group_id.trim() || undefined,
        notes: form.mat_notes.trim() || undefined,
        group_endpoints: {
          create: toSpec(form.mat_grp_create),
          list: toSpec(form.mat_grp_list),
          get: toSpec(form.mat_grp_get),
          update: toSpec(form.mat_grp_update),
          delete: toSpec(form.mat_grp_delete),
        },
        material_endpoints: {
          upload: toSpec(form.mat_item_upload),
          list: toSpec(form.mat_item_list),
          get: toSpec(form.mat_item_get),
          delete: toSpec(form.mat_item_delete),
        },
      },
    };
  } else if (domain.value === 'audio') {
    limits.max_duration = form.max_duration;
    limits.min_duration = form.min_duration;
    limits.max_chars = form.aud_max_chars;
    Object.assign(feature_flags, {
      voice_clone: form.ff_voice_clone,
      emotion_control: form.ff_emotion_control,
      streaming: form.ff_streaming,
      timestamps: form.ff_timestamps,
      multilingual: form.ff_multilingual,
    });
    const cleanVoices = form.aud_voices
      .map((v) => ({
        id: v.id.trim(),
        name: (v.name || v.id).trim(),
        language: v.language?.trim() || undefined,
        gender: v.gender?.trim() || undefined,
        style: v.style?.trim() || undefined,
      }))
      .filter((v) => v.id);
    payload.audio_config = {
      speech_path: form.aud_speech_path.trim() || '/audio/speech',
      voices_path: form.aud_voices_path.trim() || undefined,
      clone_path: form.aud_clone_path.trim() || undefined,
      transcribe_path: form.aud_transcribe_path.trim() || undefined,
      default_voice: form.aud_default_voice.trim() || cleanVoices[0]?.id || undefined,
      voices: cleanVoices,
      supported_formats: [...form.aud_supported_formats],
      default_format: form.aud_default_format,
      sample_rate: form.aud_sample_rate,
      default_speed: form.aud_default_speed,
      min_speed: form.aud_min_speed,
      max_speed: form.aud_max_speed,
      supported_languages: parseCsv(form.aud_languages),
      max_chars: form.aud_max_chars,
    };
  }

  payload.limits = limits;
  payload.feature_flags = feature_flags;

  saving.value = true;
  try {
    if (props.editing) {
      const r = await api.patch<ModelConfig & { affected_shot_count?: number; affected_note?: string }>(
        `/models/${props.editing.id}`,
        payload,
      );
      if (r.affected_shot_count && r.affected_shot_count > 0) {
        ElMessage.warning(r.affected_note ?? `有 ${r.affected_shot_count} 个镜头的计划时长超出新上限`);
      } else {
        ElMessage.success('模型配置已更新');
      }
    } else {
      await api.post('/models', payload);
      ElMessage.success('模型已注册并进入能力路由表');
    }
    dialogVisible.value = false;
    emit('saved');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    saving.value = false;
  }
}

const GROUP_EP_ROWS = [
  { key: 'mat_grp_create' as const, label: '创建素材组', placeholder: '/asset_groups' },
  { key: 'mat_grp_list' as const, label: '查询素材组列表', placeholder: '/asset_groups' },
  { key: 'mat_grp_get' as const, label: '获取素材组详情', placeholder: '/asset_groups/{group_id}' },
  { key: 'mat_grp_update' as const, label: '更新素材组', placeholder: '/asset_groups/{group_id}' },
  { key: 'mat_grp_delete' as const, label: '删除素材组', placeholder: '/asset_groups/{group_id}' },
];

const ITEM_EP_ROWS = [
  { key: 'mat_item_upload' as const, label: '上传 / 创建素材', placeholder: '/assets' },
  { key: 'mat_item_list' as const, label: '查询素材列表', placeholder: '/assets' },
  { key: 'mat_item_get' as const, label: '查询素材详情/状态', placeholder: '/assets/{material_id}' },
  { key: 'mat_item_delete' as const, label: '删除素材', placeholder: '/assets/{material_id}' },
];
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="editing ? `编辑模型：${domain === 'llm' ? editing.model_id : editing.display_name}` : `注册${DOMAIN_META[domain].label}`"
    :width="domain === 'llm' ? 'min(640px, calc(100vw - 32px))' : '820px'"
    top="4vh"
    destroy-on-close
  >
    <!-- 新建时支持快速切换 4 大模型域 -->
    <div v-if="!editing" class="domain-switcher">
      <button
        v-for="key in (['video', 'llm', 'image', 'audio'] as const)"
        :key="key"
        type="button"
        class="domain-pill"
        :class="{ active: domain === key }"
        @click="switchDomain(key)"
      >
        <span class="domain-pill-title">{{ DOMAIN_META[key].label }}</span>
        <span class="domain-pill-sub">{{ DOMAIN_META[key].shortLabel }}</span>
      </button>
    </div>

    <el-form :label-position="domain === 'llm' ? 'top' : 'right'" label-width="115px" class="model-form">
      <!-- ==================== 视频模型（含素材组 & 素材接口） ==================== -->
      <template v-if="domain === 'video'">
        <el-tabs v-model="videoSubTab" class="inner-tabs">
          <el-tab-pane label="1. 基础与能力上限" name="basic">
            <div class="form-grid-2">
              <el-form-item label="所属供应商" required>
                <el-select v-model="form.provider_id" style="width: 100%" filterable>
                  <el-option v-for="p in realProviders" :key="p.id" :label="p.name" :value="p.id" />
                </el-select>
              </el-form-item>
              <el-form-item label="模型能力">
                <el-select v-model="form.capability" style="width: 100%">
                  <el-option v-for="c in domainCapabilities" :key="c" :label="`${CAPABILITY_LABELS[c]} (${c})`" :value="c" />
                </el-select>
              </el-form-item>
              <el-form-item label="模型 ID" required>
                <el-input v-model="form.model_id" placeholder="如 doubao-seedance-2.0 / minimax-h3 / sora-2 / kling-v2" />
              </el-form-item>
              <el-form-item label="显示名称">
                <el-input v-model="form.display_name" placeholder="留空默认使用模型 ID" />
              </el-form-item>
            </div>

            <el-form-item label="视频协议预设">
              <div class="proto-grid">
                <div
                  v-for="p in VIDEO_PROTOCOLS"
                  :key="p.value"
                  class="proto-card"
                  :class="{ active: form.api_protocol === p.value }"
                  @click="selectVideoProtocol(p.value)"
                >
                  <div class="proto-title">{{ p.label }}</div>
                  <div class="proto-desc">{{ p.desc }}</div>
                </div>
              </div>
            </el-form-item>

            <el-form-item label="支持生成模式">
              <el-checkbox-group v-model="form.vid_supported_modes">
                <el-checkbox v-for="m in VIDEO_MODE_OPTIONS" :key="m.value" :value="m.value">{{ m.label }}</el-checkbox>
              </el-checkbox-group>
            </el-form-item>

            <el-alert
              type="info"
              :closable="false"
              show-icon
              style="margin-bottom: 12px"
              title="最大输出时长为模型级硬上限，导演台和画布将据此推导分镜时长与数量，绝不静默截断。"
            />

            <div class="form-grid-3">
              <el-form-item label="最大时长(秒)" required>
                <el-input-number v-model="form.max_duration" :min="0.5" :max="600" :step="0.5" style="width: 100%" />
              </el-form-item>
              <el-form-item label="最小时长(秒)">
                <el-input-number v-model="form.min_duration" :min="0.5" :max="form.max_duration" :step="0.5" style="width: 100%" />
              </el-form-item>
              <el-form-item label="时长步进(秒)">
                <el-input-number v-model="form.duration_step" :min="1" :max="60" style="width: 100%" />
              </el-form-item>
              <el-form-item label="帧率上限">
                <el-input-number v-model="form.fps" :min="8" :max="60" style="width: 100%" />
              </el-form-item>
              <el-form-item label="分辨率上限">
                <el-select v-model="form.max_resolution" style="width: 100%">
                  <el-option label="480p" value="480p" />
                  <el-option label="720p" value="720p" />
                  <el-option label="768p" value="768p" />
                  <el-option label="1080p" value="1080p" />
                  <el-option label="4K" value="4K" />
                </el-select>
              </el-form-item>
              <el-form-item label="并发上限">
                <el-input-number v-model="form.concurrency" :min="1" :max="32" style="width: 100%" />
              </el-form-item>
              <el-form-item label="参考图上限">
                <el-input-number v-model="form.max_input_images" :min="0" :max="16" style="width: 100%" />
              </el-form-item>
              <el-form-item label="参考视频上限">
                <el-input-number v-model="form.max_input_videos" :min="0" :max="8" style="width: 100%" />
              </el-form-item>
              <el-form-item label="时长档位">
                <el-input v-model="form.supported_durations" placeholder="如 5,10,15" />
              </el-form-item>
            </div>

            <div class="form-grid-2">
              <el-form-item label="支持画幅比例">
                <el-input v-model="form.vid_supported_ratios" placeholder="16:9,9:16,1:1" />
              </el-form-item>
              <el-form-item label="支持分辨率档">
                <el-input v-model="form.vid_supported_resolutions" placeholder="480p,720p,1080p" />
              </el-form-item>
            </div>

            <el-form-item label="能力开关">
              <el-checkbox v-model="form.ff_first_frame">首帧引导</el-checkbox>
              <el-checkbox v-model="form.ff_last_frame">尾帧引导</el-checkbox>
              <el-checkbox v-model="form.ff_duration_extend">视频续写</el-checkbox>
              <el-checkbox v-model="form.ff_audio_sync">音画同出</el-checkbox>
              <el-checkbox v-model="form.ff_seed">Seed</el-checkbox>
              <el-checkbox v-model="form.ff_negative_prompt">负面提示词</el-checkbox>
            </el-form-item>

            <div class="form-grid-2">
              <el-form-item label="默认路由">
                <el-checkbox v-model="form.is_default">设为当前能力默认模型</el-checkbox>
              </el-form-item>
              <el-form-item label="权重/商用许可">
                <el-input v-model="form.weight_license" placeholder="商业 API / Apache-2.0 等" />
              </el-form-item>
            </div>
          </el-tab-pane>

          <el-tab-pane label="2. 生成接口（I2V / V2V）" name="endpoints">
            <div class="section-hint">
              配置视频任务的提交、查询、成品下载路径，以及「根据图片生成视频（I2V）」和「根据视频生成视频（V2V）」时的媒体传参方式与字段名。
            </div>
            <div class="form-grid-2">
              <el-form-item label="提交任务路径">
                <el-input v-model="form.vid_submit_path" placeholder="/videos 或 /contents/generations/tasks" />
              </el-form-item>
              <el-form-item label="状态轮询路径">
                <el-input v-model="form.vid_status_path" placeholder="/videos/{id}" />
              </el-form-item>
              <el-form-item label="成品获取路径">
                <el-input v-model="form.vid_content_path" placeholder="可选，如 /videos/{id}/content" />
              </el-form-item>
              <el-form-item label="取消任务路径">
                <el-input v-model="form.vid_cancel_path" placeholder="可选，如 /videos/{id}" />
              </el-form-item>
              <el-form-item label="轮询间隔(ms)">
                <el-input-number v-model="form.vid_poll_interval_ms" :min="1000" :max="60000" :step="1000" style="width: 100%" />
              </el-form-item>
              <el-form-item label="任务超时(ms)">
                <el-input-number v-model="form.vid_timeout_ms" :min="30000" :max="3600000" :step="60000" style="width: 100%" />
              </el-form-item>
            </div>

            <el-divider content-position="left">图生视频（I2V）与视频生视频（V2V）输入映射</el-divider>
            <div class="form-grid-2">
              <el-form-item label="图片输入方式">
                <el-select v-model="form.vid_image_input_mode" style="width: 100%">
                  <el-option label="自动判断 (auto)" value="auto" />
                  <el-option label="引用已上传素材 ID (material_id)" value="material_id" />
                  <el-option label="公网/签名 URL (url)" value="url" />
                  <el-option label="Base64 Data URL (base64)" value="base64" />
                </el-select>
              </el-form-item>
              <el-form-item label="视频输入方式">
                <el-select v-model="form.vid_video_input_mode" style="width: 100%">
                  <el-option label="自动判断 (auto)" value="auto" />
                  <el-option label="引用已上传素材 ID (material_id)" value="material_id" />
                  <el-option label="公网/签名 URL (url)" value="url" />
                  <el-option label="Base64 Data URL (base64)" value="base64" />
                </el-select>
              </el-form-item>
              <el-form-item label="首帧/图片字段">
                <el-input v-model="form.vid_image_field" placeholder="image / first_frame_url / asset_id" />
              </el-form-item>
              <el-form-item label="尾帧字段">
                <el-input v-model="form.vid_last_frame_field" placeholder="last_frame / last_frame_url" />
              </el-form-item>
              <el-form-item label="参考视频字段">
                <el-input v-model="form.vid_video_field" placeholder="video / video_url / reference_video" />
              </el-form-item>
              <el-form-item label="素材组ID字段">
                <el-input v-model="form.vid_material_group_field" placeholder="asset_group_id / group_id" />
              </el-form-item>
              <el-form-item label="素材ID列表字段">
                <el-input v-model="form.vid_material_ids_field" placeholder="asset_ids / material_ids" />
              </el-form-item>
            </div>
          </el-tab-pane>

          <el-tab-pane name="materials">
            <template #label>
              <span>3. 素材组与素材接口</span>
              <el-tag v-if="form.mat_enabled" size="small" type="success" style="margin-left: 6px">已启用</el-tag>
            </template>

            <div class="mat-toolbar">
              <el-switch v-model="form.mat_enabled" active-text="启用素材组与素材接口（用于图生视频 / 视频生视频）" />
              <div v-if="form.mat_enabled" class="preset-btns">
                <span style="font-size: 12px; color: var(--wb-text-dim)">一键填充规范：</span>
                <el-button size="small" :type="form.mat_preset === 'volcengine_ark' ? 'primary' : 'default'" plain @click="applyMaterialPreset('volcengine_ark')">
                  火山方舟 / Seedance
                </el-button>
                <el-button size="small" :type="form.mat_preset === 'rest_standard' ? 'primary' : 'default'" plain @click="applyMaterialPreset('rest_standard')">
                  标准 REST 素材库
                </el-button>
                <el-button size="small" :type="form.mat_preset === 'openai_files' ? 'primary' : 'default'" plain @click="applyMaterialPreset('openai_files')">
                  OpenAI Files
                </el-button>
                <el-button size="small" :type="form.mat_preset === 'custom' ? 'primary' : 'default'" plain @click="applyMaterialPreset('custom')">
                  自定义
                </el-button>
              </div>
            </div>

            <template v-if="form.mat_enabled">
              <div class="form-grid-2">
                <el-form-item label="独立 Base URL">
                  <el-input v-model="form.mat_base_url" placeholder="留空复用所属供应商 Base URL" />
                </el-form-item>
                <el-form-item label="鉴权覆盖">
                  <el-select v-model="form.mat_auth_mode" style="width: 100%">
                    <el-option label="继承供应商鉴权" value="inherit" />
                    <el-option label="Bearer Token" value="bearer" />
                    <el-option label="x-api-key" value="x-api-key" />
                    <el-option label="自定义请求头" value="custom_header" />
                  </el-select>
                </el-form-item>
                <el-form-item label="素材上传方式">
                  <el-select v-model="form.mat_upload_mode" style="width: 100%">
                    <el-option label="JSON 传 URL（适合已存 S3/公网素材）" value="json_url" />
                    <el-option label="Multipart 文件直传" value="multipart" />
                    <el-option label="JSON Base64 Data URL" value="json_base64" />
                  </el-select>
                </el-form-item>
                <el-form-item label="默认素材组 ID">
                  <el-input v-model="form.mat_default_group_id" placeholder="可选，未指定素材组时默认归属" />
                </el-form-item>
              </div>

              <el-form-item label="支持素材类型">
                <el-checkbox-group v-model="form.mat_media_types">
                  <el-checkbox value="image">图片素材（用于图生视频 I2V）</el-checkbox>
                  <el-checkbox value="video">视频素材（用于视频生视频 V2V）</el-checkbox>
                  <el-checkbox value="audio">音频素材（用于口型/配音同步）</el-checkbox>
                </el-checkbox-group>
              </el-form-item>

              <div class="form-grid-3">
                <el-form-item label="素材组ID字段">
                  <el-input v-model="form.mat_group_id_field" placeholder="GroupId / group_id" />
                </el-form-item>
                <el-form-item :label="form.mat_upload_mode === 'multipart' ? '文件字段名' : 'URL字段名'">
                  <el-input v-if="form.mat_upload_mode === 'multipart'" v-model="form.mat_file_field" placeholder="file" />
                  <el-input v-else v-model="form.mat_url_field" placeholder="URL / url" />
                </el-form-item>
                <el-form-item label="响应ID路径">
                  <el-input v-model="form.mat_id_path" placeholder="Result.Id / data.id / id" />
                </el-form-item>
                <el-form-item label="状态字段路径">
                  <el-input v-model="form.mat_status_path" placeholder="Result.Status / status" />
                </el-form-item>
                <el-form-item label="就绪状态值" style="grid-column: span 2">
                  <el-input v-model="form.mat_ready_statuses" placeholder="Active,ready,succeeded" />
                </el-form-item>
              </div>

              <el-divider content-position="left">素材组接口（Material Group Endpoints）</el-divider>
              <div class="ep-table">
                <div v-for="row in GROUP_EP_ROWS" :key="row.key" class="ep-row">
                  <span class="ep-label">{{ row.label }}</span>
                  <el-select v-model="form[row.key].method" size="small" style="width: 92px">
                    <el-option v-for="m in HTTP_METHODS" :key="m" :label="m" :value="m" />
                  </el-select>
                  <el-input v-model="form[row.key].path" size="small" :placeholder="row.placeholder" class="ep-path" />
                  <el-input v-model="form[row.key].action" size="small" placeholder="可选 Action" style="width: 155px" />
                </div>
              </div>

              <el-divider content-position="left">素材接口（图片 / 视频素材 Endpoints）</el-divider>
              <div class="ep-table">
                <div v-for="row in ITEM_EP_ROWS" :key="row.key" class="ep-row">
                  <span class="ep-label">{{ row.label }}</span>
                  <el-select v-model="form[row.key].method" size="small" style="width: 92px">
                    <el-option v-for="m in HTTP_METHODS" :key="m" :label="m" :value="m" />
                  </el-select>
                  <el-input v-model="form[row.key].path" size="small" :placeholder="row.placeholder" class="ep-path" />
                  <el-input v-model="form[row.key].action" size="small" placeholder="可选 Action" style="width: 155px" />
                </div>
              </div>

              <el-form-item label="接口说明" style="margin-top: 10px">
                <el-input v-model="form.mat_notes" placeholder="记录鉴权细节、审核时延、路径占位符（支持 {group_id} / {material_id}）" />
              </el-form-item>
            </template>
            <el-empty v-else description="开启后可配置素材组创建/查询/删除与图片/视频素材上传/状态查询接口，保存后还可在列表页直接打开素材管理抽屉联调" :image-size="60" />
          </el-tab-pane>
        </el-tabs>
      </template>

      <template v-else-if="domain === 'llm'">
        <div class="llm-fields">
          <el-form-item label="供应商" required>
            <el-select v-model="form.provider_id" filterable @change="selectLlmProvider">
              <el-option v-for="p in realProviders" :key="p.id" :label="p.name" :value="p.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="LLM 类型">
            <el-select v-model="form.capability">
              <el-option v-for="c in domainCapabilities" :key="c" :label="CAPABILITY_LABELS[c]" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型 ID" required class="llm-field-wide">
            <div class="llm-model-picker">
              <el-input v-model="form.model_id" aria-label="模型 ID" placeholder="填写模型 ID 或从上游列表选择">
                <template #append>
                  <el-button :loading="loadingUpstream" :disabled="!form.provider_id" @click="loadUpstreamModels">
                    获取上游模型
                  </el-button>
                </template>
              </el-input>
              <el-select-v2
                v-if="upstreamOptions.length"
                ref="upstreamSelector"
                :options="upstreamOptions"
                aria-label="上游模型列表"
                placeholder="搜索并选择上游模型"
                filterable
                automatic-dropdown
                @change="form.model_id = $event"
              />
              <div v-if="upstreamMessage" class="llm-upstream-message" role="status">{{ upstreamMessage }}</div>
            </div>
          </el-form-item>
          <el-form-item label="接口协议" required class="llm-field-wide">
            <el-select :model-value="form.api_protocol" @change="selectLlmProtocol">
              <el-option v-for="p in LLM_PROTOCOLS" :key="p.value" :label="p.label" :value="p.value" />
            </el-select>
          </el-form-item>
        </div>

        <div class="llm-advanced">
          <button
            class="llm-advanced-toggle"
            type="button"
            :aria-expanded="llmAdvancedOpen"
            :aria-controls="llmAdvancedId"
            @click="llmAdvancedOpen = !llmAdvancedOpen"
          >
            高级设置
          </button>
          <div :id="llmAdvancedId">
            <div v-if="llmAdvancedOpen" class="llm-advanced-content">
              <section>
                <h3>连接与协议</h3>
                <div class="llm-fields">
                  <el-form-item label="请求路径">
                    <el-input v-model="form.llm_endpoint_path" placeholder="留空使用协议默认路径" />
                  </el-form-item>
                  <el-form-item label="鉴权方式">
                    <el-select v-model="form.llm_auth_mode">
                      <el-option label="继承供应商配置" value="inherit" />
                      <el-option label="Bearer Token" value="bearer" />
                      <el-option label="x-api-key (Claude)" value="x-api-key" />
                      <el-option label="x-goog-api-key (Gemini)" value="x-goog-api-key" />
                      <el-option label="查询参数 ?key= (Gemini)" value="query_key" />
                    </el-select>
                  </el-form-item>
                  <template v-if="form.api_protocol === 'openai_responses'">
                    <el-form-item label="续接上次响应">
                      <el-switch v-model="form.llm_use_response_id" />
                    </el-form-item>
                    <el-form-item label="在服务端保存响应">
                      <el-switch v-model="form.llm_store_response" />
                    </el-form-item>
                    <el-form-item label="推理强度">
                      <el-select v-model="form.llm_reasoning_effort" placeholder="使用模型默认值">
                        <el-option label="使用模型默认值" value="" />
                        <el-option label="低（low）" value="low" />
                        <el-option label="中（medium）" value="medium" />
                        <el-option label="高（high）" value="high" />
                      </el-select>
                    </el-form-item>
                  </template>
                  <el-form-item v-else-if="form.api_protocol === 'anthropic_claude'" label="API 版本（anthropic-version）">
                    <el-input v-model="form.llm_anthropic_version" placeholder="2023-06-01" />
                  </el-form-item>
                </div>
              </section>

              <section>
                <h3>推理与容量</h3>
                <div class="llm-fields">
                  <el-form-item label="上下文长度（Token）">
                    <el-input-number v-model="form.llm_context" :min="1024" :max="2000000" :step="4096" />
                  </el-form-item>
                  <el-form-item label="最大输出（Token）">
                    <el-input-number v-model="form.llm_max_tokens" :min="256" :max="128000" :step="512" />
                  </el-form-item>
                  <el-form-item label="默认温度">
                    <el-input-number v-model="form.llm_temperature" :min="0" :max="2" :step="0.1" />
                  </el-form-item>
                  <el-form-item label="并发数">
                    <el-input-number v-model="form.concurrency" :min="1" :max="32" />
                  </el-form-item>
                </div>
              </section>

              <section>
                <h3>能力与路由</h3>
                <el-form-item label="能力特性">
                  <div class="llm-feature-options">
                    <el-tag size="small" :type="form.capability === 'vision' ? 'success' : 'info'" effect="plain">
                      {{ form.capability === 'vision' ? '支持文本与图像输入' : '纯文本输入' }}
                    </el-tag>
                    <el-checkbox v-model="form.ff_json_mode">JSON 输出</el-checkbox>
                    <el-checkbox v-model="form.ff_streaming">流式输出</el-checkbox>
                    <el-checkbox v-model="form.ff_reasoning">深度推理</el-checkbox>
                    <el-checkbox v-model="form.ff_tool_calling">工具调用</el-checkbox>
                  </div>
                </el-form-item>
                <el-form-item>
                  <el-checkbox v-model="form.is_default">设为当前能力的默认模型</el-checkbox>
                </el-form-item>
                <el-form-item label="备注">
                  <el-input v-model="form.notes" placeholder="用途或价格说明" />
                </el-form-item>
              </section>
            </div>
          </div>
        </div>
      </template>

      <!-- ==================== 图片生成模型 ==================== -->
      <template v-else-if="domain === 'image'">
        <div class="form-grid-2">
          <el-form-item label="所属供应商" required>
            <el-select v-model="form.provider_id" style="width: 100%" filterable>
              <el-option v-for="p in realProviders" :key="p.id" :label="p.name" :value="p.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="能力角色">
            <el-select v-model="form.capability" style="width: 100%">
              <el-option v-for="c in domainCapabilities" :key="c" :label="`${CAPABILITY_LABELS[c]} (${c})`" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型 ID" required>
            <el-input v-model="form.model_id" placeholder="如 gpt-image-1 / flux-pro / gemini-2.5-flash-image" />
          </el-form-item>
          <el-form-item label="显示名称">
            <el-input v-model="form.display_name" placeholder="留空默认使用模型 ID" />
          </el-form-item>
        </div>

        <el-form-item label="生图协议">
          <div class="proto-grid">
            <div
              v-for="p in IMAGE_PROTOCOLS"
              :key="p.value"
              class="proto-card"
              :class="{ active: form.api_protocol === p.value }"
              @click="selectImageProtocol(p.value)"
            >
              <div class="proto-title">{{ p.label }}</div>
              <div class="proto-desc">{{ p.desc }}</div>
            </div>
          </div>
        </el-form-item>

        <el-divider content-position="left">接口端点与参考图策略</el-divider>
        <div class="form-grid-2">
          <el-form-item label="文生图路径">
            <el-input v-model="form.img_generate_path" placeholder="/images/generations" />
          </el-form-item>
          <el-form-item label="图生图/编辑">
            <el-input v-model="form.img_edit_path" placeholder="/images/edits" />
          </el-form-item>
          <el-form-item label="参考图传参">
            <el-select v-model="form.img_reference_mode" style="width: 100%">
              <el-option label="自动（优先 /edits，404 自动回退 JSON）" value="auto" />
              <el-option label="强制 Multipart (/images/edits)" value="multipart_edits" />
              <el-option label="JSON + Base64 Data URL" value="json_data_url" />
              <el-option label="JSON + 图片 URL" value="json_url" />
            </el-select>
          </el-form-item>
          <el-form-item label="异步轮询路径">
            <el-input v-model="form.img_status_path" placeholder="同步模型留空；异步网关填如 /v1/draw/result" />
          </el-form-item>
        </div>

        <el-divider content-position="left">出图规格与能力开关</el-divider>
        <div class="form-grid-3">
          <el-form-item label="单次出图数">
            <el-input-number v-model="form.max_images" :min="1" :max="8" style="width: 100%" />
          </el-form-item>
          <el-form-item label="参考图上限">
            <el-input-number v-model="form.max_input_images" :min="0" :max="12" style="width: 100%" />
          </el-form-item>
          <el-form-item label="并发数">
            <el-input-number v-model="form.concurrency" :min="1" :max="32" style="width: 100%" />
          </el-form-item>
          <el-form-item label="默认画质">
            <el-select v-model="form.img_default_quality" allow-create filterable style="width: 100%">
              <el-option label="standard" value="standard" />
              <el-option label="hd" value="hd" />
              <el-option label="low" value="low" />
              <el-option label="medium" value="medium" />
              <el-option label="high" value="high" />
            </el-select>
          </el-form-item>
          <el-form-item label="返回格式">
            <el-select v-model="form.img_response_format" style="width: 100%">
              <el-option label="自动" value="auto" />
              <el-option label="URL" value="url" />
              <el-option label="Base64 (b64_json)" value="b64_json" />
            </el-select>
          </el-form-item>
          <el-form-item label="支持画幅">
            <el-input v-model="form.img_supported_ratios" placeholder="16:9,9:16,1:1" />
          </el-form-item>
        </div>

        <el-form-item label="支持分辨率">
          <el-input v-model="form.img_supported_sizes" placeholder="1024x1024,1536x1024,1024x1536" />
        </el-form-item>

        <el-form-item label="能力特性">
          <el-checkbox v-model="form.ff_text_to_image">文生图</el-checkbox>
          <el-checkbox v-model="form.ff_reference_image">图生图 / 参考图</el-checkbox>
          <el-checkbox v-model="form.ff_multi_reference">多参考图一致性</el-checkbox>
          <el-checkbox v-model="form.ff_inpaint">局部重绘 (Inpaint)</el-checkbox>
          <el-checkbox v-model="form.ff_transparent_bg">透明背景</el-checkbox>
          <el-checkbox v-model="form.ff_seed">Seed</el-checkbox>
          <el-checkbox v-model="form.ff_negative_prompt">负面提示词</el-checkbox>
        </el-form-item>

        <div class="form-grid-2">
          <el-form-item label="默认路由">
            <el-checkbox v-model="form.is_default">设为当前能力默认模型</el-checkbox>
          </el-form-item>
          <el-form-item label="权重许可">
            <el-input v-model="form.weight_license" placeholder="商业 API / Flux License 等" />
          </el-form-item>
        </div>
      </template>

      <!-- ==================== 声音模型（TTS / 音色克隆 / ASR） ==================== -->
      <template v-else-if="domain === 'audio'">
        <div class="form-grid-2">
          <el-form-item label="所属供应商" required>
            <el-select v-model="form.provider_id" style="width: 100%" filterable>
              <el-option v-for="p in realProviders" :key="p.id" :label="p.name" :value="p.id" />
            </el-select>
          </el-form-item>
          <el-form-item label="声音能力">
            <el-select v-model="form.capability" style="width: 100%">
              <el-option v-for="c in domainCapabilities" :key="c" :label="`${CAPABILITY_LABELS[c]} (${c})`" :value="c" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型 ID" required>
            <el-input v-model="form.model_id" placeholder="如 gpt-4o-mini-tts / eleven_multilingual_v2 / speech-02-hd" />
          </el-form-item>
          <el-form-item label="显示名称">
            <el-input v-model="form.display_name" placeholder="留空默认使用模型 ID" />
          </el-form-item>
        </div>

        <el-form-item label="声音协议">
          <div class="proto-grid">
            <div
              v-for="p in AUDIO_PROTOCOLS"
              :key="p.value"
              class="proto-card"
              :class="{ active: form.api_protocol === p.value }"
              @click="selectAudioProtocol(p.value)"
            >
              <div class="proto-title">{{ p.label }}</div>
              <div class="proto-desc">{{ p.desc }}</div>
            </div>
          </div>
        </el-form-item>

        <el-divider content-position="left">语音接口端点</el-divider>
        <div class="form-grid-2">
          <el-form-item label="合成端点">
            <el-input v-model="form.aud_speech_path" placeholder="/audio/speech 或 /text-to-speech/{voice_id}" />
          </el-form-item>
          <el-form-item label="音色列表端点">
            <el-input v-model="form.aud_voices_path" placeholder="可选，如 /voices" />
          </el-form-item>
          <el-form-item label="音色克隆端点">
            <el-input v-model="form.aud_clone_path" placeholder="可选，如 /voices/add 或 /voice_clone" />
          </el-form-item>
          <el-form-item label="识别转写端点">
            <el-input v-model="form.aud_transcribe_path" placeholder="可选，如 /audio/transcriptions" />
          </el-form-item>
        </div>

        <el-divider content-position="left">音色与音频参数</el-divider>
        <div class="form-grid-3">
          <el-form-item label="默认音色 ID">
            <el-input v-model="form.aud_default_voice" placeholder="alloy / female-shaonv" />
          </el-form-item>
          <el-form-item label="默认格式">
            <el-select v-model="form.aud_default_format" style="width: 100%">
              <el-option v-for="f in ['mp3', 'wav', 'flac', 'opus', 'pcm']" :key="f" :label="f.toUpperCase()" :value="f" />
            </el-select>
          </el-form-item>
          <el-form-item label="采样率 (Hz)">
            <el-select v-model="form.aud_sample_rate" style="width: 100%">
              <el-option :value="16000" label="16000 Hz" />
              <el-option :value="24000" label="24000 Hz" />
              <el-option :value="32000" label="32000 Hz" />
              <el-option :value="44100" label="44100 Hz" />
              <el-option :value="48000" label="48000 Hz" />
            </el-select>
          </el-form-item>
          <el-form-item label="默认语速">
            <el-input-number v-model="form.aud_default_speed" :min="0.25" :max="4" :step="0.1" style="width: 100%" />
          </el-form-item>
          <el-form-item label="最大时长(秒)">
            <el-input-number v-model="form.max_duration" :min="1" :max="3600" style="width: 100%" />
          </el-form-item>
          <el-form-item label="单次最大字数">
            <el-input-number v-model="form.aud_max_chars" :min="50" :max="50000" :step="100" style="width: 100%" />
          </el-form-item>
        </div>

        <div class="form-grid-2">
          <el-form-item label="支持格式">
            <el-checkbox-group v-model="form.aud_supported_formats">
              <el-checkbox v-for="f in ['mp3', 'wav', 'flac', 'opus', 'pcm']" :key="f" :value="f">{{ f }}</el-checkbox>
            </el-checkbox-group>
          </el-form-item>
          <el-form-item label="支持语种">
            <el-input v-model="form.aud_languages" placeholder="zh-CN,en-US,ja-JP" />
          </el-form-item>
        </div>

        <el-form-item label="预设音色表">
          <div style="width: 100%">
            <div style="display: flex; gap: 8px; margin-bottom: 8px">
              <el-button size="small" @click="addVoiceRow"><el-icon><Plus /></el-icon>&nbsp;添加音色</el-button>
              <el-button size="small" plain @click="fillVoicePreset">填入推荐音色</el-button>
            </div>
            <div v-for="(v, idx) in form.aud_voices" :key="idx" class="voice-row">
              <el-input v-model="v.id" size="small" placeholder="音色 ID (如 alloy)" style="width: 150px" />
              <el-input v-model="v.name" size="small" placeholder="显示名称" style="width: 140px" />
              <el-input v-model="v.language" size="small" placeholder="语种" style="width: 90px" />
              <el-input v-model="v.gender" size="small" placeholder="性别" style="width: 72px" />
              <el-input v-model="v.style" size="small" placeholder="风格/场景说明" style="flex: 1" />
              <el-button size="small" text type="danger" @click="removeVoiceRow(idx)">删</el-button>
            </div>
            <div v-if="form.aud_voices.length === 0" class="inline-hint">暂无预设音色，可点击「添加音色」登记角色常用配音音色</div>
          </div>
        </el-form-item>

        <el-form-item label="声音特性">
          <el-checkbox v-model="form.ff_voice_clone">支持音色克隆</el-checkbox>
          <el-checkbox v-model="form.ff_emotion_control">情绪/风格控制</el-checkbox>
          <el-checkbox v-model="form.ff_streaming">流式音频输出</el-checkbox>
          <el-checkbox v-model="form.ff_timestamps">词级时间戳/字幕对齐</el-checkbox>
          <el-checkbox v-model="form.ff_multilingual">多语种混合</el-checkbox>
        </el-form-item>

        <div class="form-grid-2">
          <el-form-item label="默认路由">
            <el-checkbox v-model="form.is_default">设为当前能力默认模型</el-checkbox>
          </el-form-item>
          <el-form-item label="并发数">
            <el-input-number v-model="form.concurrency" :min="1" :max="32" style="width: 160px" />
          </el-form-item>
        </div>
      </template>
    </el-form>

    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="saving" @click="save">
        {{ editing ? '保存修改' : '确认注册' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.domain-switcher {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
  margin-bottom: 16px;
}
.domain-pill {
  border: 1px solid var(--wb-border);
  background: var(--wb-panel-2);
  border-radius: 10px;
  padding: 10px 12px;
  cursor: pointer;
  text-align: left;
  transition: all 0.15s ease;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.domain-pill:hover {
  border-color: var(--wb-border-strong);
}
.domain-pill.active {
  background: var(--wb-grad-soft);
  border-color: var(--wb-accent);
  box-shadow: 0 0 0 1px var(--wb-accent) inset;
}
.domain-pill-title {
  font-size: 13.5px;
  font-weight: 650;
  color: var(--wb-text-strong);
}
.domain-pill-sub {
  font-size: 11px;
  color: var(--wb-text-dim);
}

.model-form {
  max-height: 68vh;
  overflow-y: auto;
  padding-right: 6px;
}
.form-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 0 14px;
}
.form-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 0 12px;
}
.llm-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 16px;
}
.llm-field-wide {
  grid-column: 1 / -1;
}
.llm-model-picker {
  display: grid;
  gap: 8px;
  width: 100%;
}
.llm-upstream-message {
  color: var(--wb-text-dim);
  font-size: 12px;
  line-height: 1.5;
}
.llm-model-picker :deep(.el-select-v2),
.llm-fields :deep(.el-select),
.llm-fields :deep(.el-input-number) {
  width: 100%;
}
.llm-advanced {
  border: 1px solid var(--wb-border);
  border-radius: 9px;
  background: var(--wb-panel-2);
}
.llm-advanced-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 10px 14px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--wb-text);
  font: inherit;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
}
.llm-advanced-toggle:hover {
  background: var(--wb-panel-3);
}
.llm-advanced-toggle:focus-visible {
  outline: 2px solid var(--wb-accent);
  outline-offset: -2px;
}
.llm-advanced-toggle::after {
  content: '';
  width: 7px;
  height: 7px;
  margin-right: 3px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(-45deg);
}
.llm-advanced-toggle[aria-expanded='true']::after {
  transform: rotate(45deg);
}
.llm-advanced-content {
  padding: 14px 14px 0;
  border-top: 1px solid var(--wb-border);
}
.llm-advanced-content section + section {
  padding-top: 14px;
  border-top: 1px solid var(--wb-border);
}
.llm-advanced-content h3 {
  margin: 0 0 12px;
  color: var(--wb-text-strong);
  font-size: 13px;
  font-weight: 650;
}
.llm-feature-options {
  display: flex;
  flex-wrap: wrap;
  gap: 0 16px;
}
.llm-feature-options :deep(.el-checkbox) {
  margin-right: 0;
}
@media (max-width: 520px) {
  .llm-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
.proto-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 8px;
  width: 100%;
}
.proto-card {
  border: 1px solid var(--wb-border);
  background: var(--wb-panel-2);
  border-radius: 9px;
  padding: 9px 11px;
  cursor: pointer;
  transition: all 0.15s ease;
}
.proto-card:hover {
  border-color: var(--wb-border-strong);
}
.proto-card.active {
  border-color: var(--wb-accent);
  background: var(--wb-accent-soft);
}
.proto-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.proto-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--wb-text-strong);
  line-height: 1.3;
}
.proto-desc {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  line-height: 1.4;
  margin-top: 3px;
}
.section-hint {
  font-size: 12.5px;
  color: var(--wb-text-dim);
  margin-bottom: 12px;
  line-height: 1.5;
}
.inline-hint {
  margin-left: 10px;
  font-size: 12px;
  color: var(--wb-text-faint);
}
.mat-toolbar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  border-radius: 10px;
  padding: 10px 14px;
  margin-bottom: 14px;
}
.preset-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ep-table {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-bottom: 8px;
}
.ep-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ep-label {
  width: 122px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--wb-text-dim);
  text-align: right;
}
.ep-path {
  flex: 1;
}
.voice-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.inner-tabs :deep(.el-tabs__header) {
  margin-bottom: 14px;
}
</style>
