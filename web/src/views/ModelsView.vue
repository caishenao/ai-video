<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type { ModelConfig, ModelProvider } from '@/api/types';
import ProviderFormDialog from '@/components/models/ProviderFormDialog.vue';
import ModelFormDialog from '@/components/models/ModelFormDialog.vue';
import VideoMaterialDrawer from '@/components/models/VideoMaterialDrawer.vue';
import {
  CAPABILITY_LABELS,
  DOMAIN_META,
  VIDEO_MODE_OPTIONS,
  domainOfCapability,
  protocolBadgeOf,
  providerTypeLabel,
  type ModelDomain,
} from '@/components/models/modelPresets';

const providers = ref<ModelProvider[]>([]);
const models = ref<ModelConfig[]>([]);
const loading = ref(false);

const activeTab = ref<'video' | 'llm' | 'image' | 'audio' | 'providers' | 'other'>('video');
const llmCapabilityTab = ref<'text' | 'vision'>('text');
const searchQuery = ref('');
const providerFilter = ref('');
const hideMock = ref(false);

const provDialog = ref(false);
const editingProv = ref<ModelProvider | null>(null);

const modelDialog = ref(false);
const editingModel = ref<ModelConfig | null>(null);
const modelDialogDomain = ref<Exclude<ModelDomain, 'other'>>('video');
const modelDialogVideoTab = ref<'basic' | 'endpoints' | 'materials'>('basic');

const materialDrawer = ref(false);
const materialModel = ref<ModelConfig | null>(null);

const testingProv = ref<Record<string, string>>({});
const testingModel = ref<Record<string, { ok?: boolean; text: string }>>({});

async function load() {
  loading.value = true;
  try {
    const [p, m] = await Promise.all([
      api.get<ListResult<ModelProvider>>('/models/providers'),
      api.get<ListResult<ModelConfig>>('/models?page_size=500'),
    ]);
    providers.value = p.items;
    models.value = m.items;
    if (materialModel.value) {
      materialModel.value = m.items.find((x) => x.id === materialModel.value?.id) ?? null;
    }
  } finally {
    loading.value = false;
  }
}
onMounted(load);

const providerMap = computed<Record<string, ModelProvider>>(() => {
  const map: Record<string, ModelProvider> = {};
  for (const p of providers.value) map[p.id] = p;
  return map;
});

function providerOf(id: string): ModelProvider | undefined {
  return providerMap.value[id];
}

function providerName(id: string): string {
  return providerMap.value[id]?.name ?? id;
}

function isMockModel(m: ModelConfig): boolean {
  return providerMap.value[m.provider_id]?.provider_type === 'mock' || m.api_protocol === 'mock';
}

function modelsInDomain(d: ModelDomain): ModelConfig[] {
  return models.value.filter((m) => domainOfCapability(m.capability) === d);
}

const otherModels = computed(() => modelsInDomain('other'));

function filteredModels(d: ModelDomain): ModelConfig[] {
  const q = searchQuery.value.trim().toLowerCase();
  return modelsInDomain(d).filter((m) => {
    if (hideMock.value && isMockModel(m)) return false;
    if (providerFilter.value && m.provider_id !== providerFilter.value) return false;
    if (!q) return true;
    const prov = providerOf(m.provider_id);
    const proto = protocolBadgeOf(m, prov).text;
    return [m.display_name, m.model_id, m.capability, prov?.name, proto, m.notes]
      .some((v) => v?.toLowerCase().includes(q));
  });
}

const filteredLlmModels = computed(() =>
  filteredModels('llm').filter((model) => model.capability === llmCapabilityTab.value),
);

function llmModelCount(capability: 'text' | 'vision'): number {
  return models.value.filter((model) => model.capability === capability).length;
}

function domainSummary(d: Exclude<ModelDomain, 'other'>) {
  const list = modelsInDomain(d);
  const realList = list.filter((m) => !isMockModel(m));
  const enabledReal = realList.filter((m) => m.enabled);
  const defModel = enabledReal.find((m) => m.is_default) ?? enabledReal[0] ?? list.find((m) => m.enabled && m.is_default) ?? list[0];
  let extra = '';
  if (d === 'video') {
    const matReady = list.filter((m) => m.video_config?.material_api?.enabled).length;
    extra = matReady > 0 ? `素材接口已配 ${matReady} 个` : '支持配置素材组/素材接口';
  } else if (d === 'llm') {
    const protos = new Set(realList.map((m) => protocolBadgeOf(m, providerOf(m.provider_id)).text));
    extra = protos.size ? [...protos].slice(0, 3).join(' · ') : 'Chat / Responses / Claude / Gemini';
  } else if (d === 'image') {
    const multiRef = list.filter((m) => m.feature_flags?.reference_image || m.feature_flags?.multi_reference).length;
    extra = multiRef > 0 ? `图生图/参考图 ${multiRef} 个` : '支持文生图与图生图编辑';
  } else if (d === 'audio') {
    const voiceTotal = list.reduce((sum, m) => sum + (m.audio_config?.voices?.length ?? 0), 0);
    extra = voiceTotal > 0 ? `已登记音色 ${voiceTotal} 个` : '支持 TTS / 音色克隆 / ASR';
  }
  return {
    total: list.length,
    realCount: realList.length,
    enabledCount: list.filter((m) => m.enabled).length,
    defaultName: defModel?.display_name ?? '未配置',
    extra,
  };
}

const domainCards = computed(() =>
  (['video', 'llm', 'image', 'audio'] as const).map((key) => ({
    meta: DOMAIN_META[key],
    stats: domainSummary(key),
  })),
);

function modelCountByProvider(provId: string): number {
  return models.value.filter((m) => m.provider_id === provId).length;
}

// ==================== 打开弹窗 / 抽屉 ====================

function openProv(edit?: ModelProvider) {
  editingProv.value = edit ?? null;
  provDialog.value = true;
}

function openModel(
  edit?: ModelConfig,
  domainHint?: Exclude<ModelDomain, 'other'>,
  videoTab: 'basic' | 'endpoints' | 'materials' = 'basic',
) {
  editingModel.value = edit ?? null;
  modelDialogVideoTab.value = videoTab;
  if (!edit) {
    const tab = activeTab.value;
    modelDialogDomain.value = domainHint ?? (tab === 'video' || tab === 'llm' || tab === 'image' || tab === 'audio' ? tab : 'video');
  }
  modelDialog.value = true;
}

function openMaterialDrawer(m: ModelConfig) {
  materialModel.value = m;
  materialDrawer.value = true;
}

// ==================== 供应商操作 ====================

async function testProv(p: ModelProvider) {
  testingProv.value[p.id] = '测试中...';
  try {
    const r = await api.post<{ ok: boolean; detail: string }>(`/models/providers/${p.id}/test`);
    testingProv.value[p.id] = r.detail;
    ElMessage[r.ok ? 'success' : 'error'](r.detail);
  } catch (e) {
    testingProv.value[p.id] = (e as Error).message;
    ElMessage.error((e as Error).message);
  }
}

async function toggleProv(p: ModelProvider) {
  await api.patch(`/models/providers/${p.id}`, { enabled: !p.enabled });
  await load();
}

async function removeProv(p: ModelProvider) {
  await ElMessageBox.confirm(`删除供应商「${p.name}」？`, '确认', { type: 'warning' });
  try {
    await api.delete(`/models/providers/${p.id}`);
    ElMessage.success('已删除供应商');
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

// ==================== 模型操作 ====================

async function testModelConn(m: ModelConfig) {
  testingModel.value[m.id] = { text: '测试中...' };
  try {
    const r = await api.post<{ ok: boolean; detail: string; response_id?: string }>(`/models/${m.id}/test`);
    testingModel.value[m.id] = { ok: r.ok, text: r.detail };
    ElMessage[r.ok ? 'success' : 'error'](r.detail);
  } catch (e) {
    const msg = (e as Error).message;
    testingModel.value[m.id] = { ok: false, text: msg };
    ElMessage.error(msg);
  }
}

async function toggleModel(m: ModelConfig) {
  await api.patch(`/models/${m.id}`, { enabled: !m.enabled });
  await load();
}

async function setDefault(m: ModelConfig) {
  await api.patch(`/models/${m.id}`, { is_default: true });
  ElMessage.success(`已将「${m.display_name}」设为 ${CAPABILITY_LABELS[m.capability] ?? m.capability} 默认模型`);
  await load();
}

async function removeModel(m: ModelConfig) {
  await ElMessageBox.confirm(`删除模型「${m.display_name}」？`, '确认', { type: 'warning' });
  await api.delete(`/models/${m.id}`);
  ElMessage.success('已删除模型');
  await load();
}

// ==================== 展示辅助 ====================

function videoModesOf(m: ModelConfig): string[] {
  const configured = m.video_config?.supported_modes;
  if (configured?.length) {
    return configured.map((k) => VIDEO_MODE_OPTIONS.find((o) => o.value === k)?.short ?? k);
  }
  const f = m.feature_flags ?? {};
  const out: string[] = [];
  if (f.text_to_video !== false) out.push('文生视频');
  if (f.image_to_video || f.first_frame) out.push('图生视频');
  if (f.video_to_video) out.push('视频生视频');
  if (f.last_frame) out.push('尾帧');
  if (f.duration_extend) out.push('续写');
  return out;
}

function videoDurationText(m: ModelConfig): string {
  const lim = (m.limits ?? {}) as { max_duration?: number; max_resolution?: string; fps?: number };
  const parts: string[] = [];
  if (typeof lim.max_duration === 'number' && lim.max_duration > 0) parts.push(`≤ ${lim.max_duration}s`);
  else parts.push('未登记时长');
  if (lim.max_resolution) parts.push(lim.max_resolution);
  if (lim.fps) parts.push(`${lim.fps}fps`);
  return parts.join(' · ');
}

function materialStatsOf(m: ModelConfig): { enabled: boolean; groupCount: number; itemCount: number; types: string[] } {
  const mat = m.video_config?.material_api;
  if (!mat?.enabled) return { enabled: false, groupCount: 0, itemCount: 0, types: [] };
  const groupCount = Object.values(mat.group_endpoints ?? {}).filter((e) => e?.path).length;
  const itemCount = Object.values(mat.material_endpoints ?? {}).filter((e) => e?.path).length;
  const types = (mat.supported_media_types ?? ['image', 'video']).map((t) => (t === 'image' ? '图' : t === 'video' ? '视频' : '音'));
  return { enabled: true, groupCount, itemCount, types };
}

function llmFeaturesOf(m: ModelConfig): string[] {
  const out: string[] = [];
  const f = m.feature_flags ?? {};
  if (m.api_protocol === 'openai_responses' || f.response_id_chain || m.llm_config?.use_response_id) out.push('responseId 续接');
  if (f.vision || m.capability === 'vision') out.push('文本与图像');
  if (f.reasoning || m.llm_config?.reasoning_effort) out.push('深度思考');
  if (f.json_mode) out.push('JSON');
  if (f.tool_calling) out.push('工具调用');
  return out;
}

function llmEndpointOf(m: ModelConfig): string {
  if (m.llm_config?.endpoint_path) return m.llm_config.endpoint_path;
  if (m.api_protocol === 'openai_responses') return '/responses';
  if (m.api_protocol === 'anthropic_claude') return '/messages';
  if (m.api_protocol === 'google_gemini') return '/models/{model}:generateContent';
  return '/chat/completions';
}

function imageSpecsOf(m: ModelConfig): string {
  const lim = (m.limits ?? {}) as { max_images?: number; max_input_images?: number };
  const cfg = m.image_config;
  const bits: string[] = [];
  bits.push(`参考图 ≤ ${lim.max_input_images ?? 1}`);
  if (cfg?.default_quality) bits.push(`画质 ${cfg.default_quality}`);
  if (cfg?.supported_aspect_ratios?.length) bits.push(cfg.supported_aspect_ratios.slice(0, 3).join('/'));
  return bits.join(' · ');
}

function audioSpecsOf(m: ModelConfig): string {
  const cfg = m.audio_config;
  const lim = (m.limits ?? {}) as { max_duration?: number };
  const bits: string[] = [];
  if (cfg?.default_format) bits.push(cfg.default_format.toUpperCase());
  if (cfg?.sample_rate) bits.push(`${Math.round(cfg.sample_rate / 1000)}kHz`);
  if (typeof lim.max_duration === 'number') bits.push(`≤ ${lim.max_duration}s`);
  return bits.join(' · ') || '标准配置';
}

function authLabelOf(p: ModelProvider): string {
  const mode = p.auth_config?.mode;
  if (p.provider_type === 'mock') return '离线 Mock';
  if (mode === 'x-api-key' || (!mode && p.provider_type === 'anthropic')) return 'x-api-key';
  if (mode === 'x-goog-api-key' || (!mode && p.provider_type === 'gemini')) return 'x-goog-api-key';
  if (mode === 'query_key') return `?${p.auth_config?.query_param || 'key'}=`;
  if (mode === 'custom_header') return p.auth_config?.header_name || '自定义头';
  if (mode === 'none') return '无鉴权';
  return 'Bearer';
}

const registerButtonLabel = computed(() => {
  if (activeTab.value === 'video') return '注册视频模型';
  if (activeTab.value === 'llm') return '注册 LLM 模型';
  if (activeTab.value === 'image') return '注册图片模型';
  if (activeTab.value === 'audio') return '注册声音模型';
  return '注册模型';
});
</script>

<template>
  <div v-loading="loading">
    <div class="page-title">
      <div>
        <h2>模型管理</h2>
        <div class="page-subtitle">
          统一管理视频生成（含素材组 / 素材接口）、LLM（Responses responseId / Chat / Claude / Gemini）、图片生成与声音模型
        </div>
      </div>
      <div style="display: flex; gap: 10px">
        <el-button @click="openProv()">
          <el-icon><Connection /></el-icon>&nbsp;新增供应商
        </el-button>
        <el-button type="primary" @click="openModel()">
          <el-icon><Plus /></el-icon>&nbsp;{{ registerButtonLabel }}
        </el-button>
      </div>
    </div>

    <!-- 4 大模型能力域总览卡 -->
    <div class="domain-grid">
      <div
        v-for="card in domainCards"
        :key="card.meta.key"
        class="stat-card domain-card hover-lift"
        :class="{ active: activeTab === card.meta.key }"
        :style="{ '--chip-color': card.meta.accent }"
        @click="activeTab = card.meta.key"
      >
        <div class="domain-card-head">
          <span class="domain-card-title">{{ card.meta.label }}</span>
          <el-tag size="small" :type="card.stats.realCount > 0 ? 'success' : 'info'">
            真实 {{ card.stats.realCount }} / 共 {{ card.stats.total }}
          </el-tag>
        </div>
        <div class="domain-card-default">
          默认：<strong :title="card.stats.defaultName">{{ card.stats.defaultName }}</strong>
        </div>
        <div class="domain-card-extra">{{ card.stats.extra }}</div>
      </div>
    </div>

    <!-- 主内容 Tabs -->
    <div class="wb-card">
      <el-tabs v-model="activeTab">
        <!-- 筛选条（仅在模型标签页显示） -->
        <div v-if="activeTab !== 'providers'" class="toolbar">
          <el-input
            v-model="searchQuery"
            clearable
            placeholder="搜索模型名 / 模型 ID / 供应商 / 协议..."
            style="width: 280px"
            size="small"
          >
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
          <el-select v-model="providerFilter" clearable placeholder="按供应商筛选" size="small" style="width: 200px">
            <el-option v-for="p in providers" :key="p.id" :label="p.name" :value="p.id" />
          </el-select>
          <el-switch v-model="hideMock" active-text="隐藏内置 Mock" size="small" />
        </div>

        <!-- ==================== Tab 1: 视频模型 ==================== -->
        <el-tab-pane name="video">
          <template #label>
            <span>视频模型</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ modelsInDomain('video').length }}</el-tag>
          </template>

          <el-table :data="filteredModels('video')" size="small">
            <el-table-column label="视频模型" min-width="190">
              <template #default="{ row }">
                <div class="cell-title">{{ row.display_name }}</div>
                <div class="cell-sub mono">{{ row.model_id }}</div>
              </template>
            </el-table-column>

            <el-table-column label="协议 / 供应商" min-width="175">
              <template #default="{ row }">
                <el-tag size="small" :type="protocolBadgeOf(row, providerOf(row.provider_id)).type">
                  {{ protocolBadgeOf(row, providerOf(row.provider_id)).text }}
                </el-tag>
                <div class="cell-sub">{{ providerName(row.provider_id) }}</div>
              </template>
            </el-table-column>

            <el-table-column label="生成模式（I2V / V2V）" min-width="200">
              <template #default="{ row }">
                <div class="tag-wrap">
                  <el-tag
                    v-for="m in videoModesOf(row)"
                    :key="m"
                    size="small"
                    :type="m === '图生视频' || m === '视频生视频' ? 'primary' : 'info'"
                    effect="plain"
                  >{{ m }}</el-tag>
                </div>
              </template>
            </el-table-column>

            <el-table-column label="时长与规格上限" min-width="150">
              <template #default="{ row }">
                <div>{{ videoDurationText(row) }}</div>
                <div class="cell-sub">
                  图 ≤ {{ row.limits?.max_input_images ?? 2 }} · 视频 ≤ {{ row.limits?.max_input_videos ?? 1 }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="素材组 / 素材接口" min-width="185">
              <template #default="{ row }">
                <template v-if="materialStatsOf(row).enabled">
                  <div style="display: flex; align-items: center; gap: 6px">
                    <el-tag size="small" type="success">已启用</el-tag>
                    <el-button size="small" text type="primary" @click="openMaterialDrawer(row)">管理/调试</el-button>
                  </div>
                  <div class="cell-sub">
                    组 {{ materialStatsOf(row).groupCount }} 接口 · 素材 {{ materialStatsOf(row).itemCount }} 接口（{{ materialStatsOf(row).types.join('/') }}）
                  </div>
                </template>
                <template v-else>
                  <el-tag size="small" type="info">未启用</el-tag>
                  <el-button size="small" text type="primary" @click="openModel(row, 'video', 'materials')">去配置</el-button>
                </template>
                <div v-if="testingModel[row.id]" class="cell-sub" :class="testingModel[row.id].ok === false ? 'text-danger' : 'text-success'">
                  {{ testingModel[row.id].text }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="默认" width="84">
              <template #default="{ row }">
                <el-tag v-if="row.is_default" size="small" type="success">默认</el-tag>
                <el-button v-else size="small" text @click="setDefault(row)">设为默认</el-button>
              </template>
            </el-table-column>

            <el-table-column label="启用" width="68">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleModel(row)" />
              </template>
            </el-table-column>

            <el-table-column label="操作" width="168" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="testModelConn(row)">测试</el-button>
                <el-button size="small" text @click="openModel(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- ==================== Tab 2: LLM 大模型 ==================== -->
        <el-tab-pane name="llm">
          <template #label>
            <span>LLM 大模型</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ modelsInDomain('llm').length }}</el-tag>
          </template>

          <el-radio-group v-model="llmCapabilityTab" size="small" style="margin-bottom: 12px">
            <el-radio-button label="text">纯文本模型 {{ llmModelCount('text') }}</el-radio-button>
            <el-radio-button label="vision">多模态模型 {{ llmModelCount('vision') }}</el-radio-button>
          </el-radio-group>

          <el-table :data="filteredLlmModels" size="small">
            <el-table-column label="模型 ID" min-width="190">
              <template #default="{ row }">
                <div class="cell-title mono">{{ row.model_id }}</div>
              </template>
            </el-table-column>

            <el-table-column label="协议类型" min-width="175">
              <template #default="{ row }">
                <el-tag size="small" :type="protocolBadgeOf(row, providerOf(row.provider_id)).type">
                  {{ protocolBadgeOf(row, providerOf(row.provider_id)).text }}
                </el-tag>
                <div class="cell-sub mono">{{ llmEndpointOf(row) }}</div>
              </template>
            </el-table-column>

            <el-table-column label="模型类型 / 供应商" min-width="160">
              <template #default="{ row }">
                <div>{{ CAPABILITY_LABELS[row.capability] ?? row.capability }}</div>
                <div class="cell-sub">{{ providerName(row.provider_id) }}</div>
              </template>
            </el-table-column>

            <el-table-column label="特性与上下文" min-width="210">
              <template #default="{ row }">
                <div class="tag-wrap">
                  <el-tag v-for="t in llmFeaturesOf(row)" :key="t" size="small" effect="plain">{{ t }}</el-tag>
                  <span v-if="llmFeaturesOf(row).length === 0" class="text-dim" style="font-size: 12px">标准文本</span>
                </div>
                <div v-if="testingModel[row.id]" class="cell-sub" :class="testingModel[row.id].ok === false ? 'text-danger' : 'text-success'">
                  {{ testingModel[row.id].text }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="默认" width="84">
              <template #default="{ row }">
                <el-tag v-if="row.is_default" size="small" type="success">默认</el-tag>
                <el-button v-else size="small" text @click="setDefault(row)">设为默认</el-button>
              </template>
            </el-table-column>

            <el-table-column label="启用" width="68">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleModel(row)" />
              </template>
            </el-table-column>

            <el-table-column label="操作" width="168" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="testModelConn(row)">测试</el-button>
                <el-button size="small" text @click="openModel(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- ==================== Tab 3: 图片生成模型 ==================== -->
        <el-tab-pane name="image">
          <template #label>
            <span>图片生成</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ modelsInDomain('image').length }}</el-tag>
          </template>

          <el-table :data="filteredModels('image')" size="small">
            <el-table-column label="图片模型" min-width="190">
              <template #default="{ row }">
                <div class="cell-title">{{ row.display_name }}</div>
                <div class="cell-sub mono">{{ row.model_id }}</div>
              </template>
            </el-table-column>

            <el-table-column label="协议 / 端点" min-width="190">
              <template #default="{ row }">
                <el-tag size="small" :type="protocolBadgeOf(row, providerOf(row.provider_id)).type">
                  {{ protocolBadgeOf(row, providerOf(row.provider_id)).text }}
                </el-tag>
                <div class="cell-sub mono">{{ row.image_config?.generate_path || '/images/generations' }}</div>
              </template>
            </el-table-column>

            <el-table-column label="供应商" min-width="150">
              <template #default="{ row }">{{ providerName(row.provider_id) }}</template>
            </el-table-column>

            <el-table-column label="出图规格与参考图" min-width="210">
              <template #default="{ row }">
                <div>{{ imageSpecsOf(row) }}</div>
                <div class="tag-wrap" style="margin-top: 4px">
                  <el-tag v-if="row.feature_flags?.reference_image" size="small" effect="plain">图生图</el-tag>
                  <el-tag v-if="row.feature_flags?.multi_reference" size="small" effect="plain">多参考图</el-tag>
                  <el-tag v-if="row.feature_flags?.inpaint" size="small" effect="plain">局部重绘</el-tag>
                  <el-tag v-if="row.feature_flags?.seed" size="small" effect="plain">Seed</el-tag>
                </div>
                <div v-if="testingModel[row.id]" class="cell-sub" :class="testingModel[row.id].ok === false ? 'text-danger' : 'text-success'">
                  {{ testingModel[row.id].text }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="默认" width="84">
              <template #default="{ row }">
                <el-tag v-if="row.is_default" size="small" type="success">默认</el-tag>
                <el-button v-else size="small" text @click="setDefault(row)">设为默认</el-button>
              </template>
            </el-table-column>

            <el-table-column label="启用" width="68">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleModel(row)" />
              </template>
            </el-table-column>

            <el-table-column label="操作" width="168" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="testModelConn(row)">测试</el-button>
                <el-button size="small" text @click="openModel(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- ==================== Tab 4: 声音模型 ==================== -->
        <el-tab-pane name="audio">
          <template #label>
            <span>声音模型</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ modelsInDomain('audio').length }}</el-tag>
          </template>

          <el-table :data="filteredModels('audio')" size="small">
            <el-table-column label="声音模型" min-width="190">
              <template #default="{ row }">
                <div class="cell-title">{{ row.display_name }}</div>
                <div class="cell-sub mono">{{ row.model_id }}</div>
              </template>
            </el-table-column>

            <el-table-column label="能力 / 协议" min-width="180">
              <template #default="{ row }">
                <div style="display: flex; gap: 6px; align-items: center">
                  <el-tag size="small" :type="protocolBadgeOf(row, providerOf(row.provider_id)).type">
                    {{ protocolBadgeOf(row, providerOf(row.provider_id)).text }}
                  </el-tag>
                  <span style="font-size: 12px">{{ CAPABILITY_LABELS[row.capability] ?? row.capability }}</span>
                </div>
                <div class="cell-sub mono">{{ row.audio_config?.speech_path || '/audio/speech' }}</div>
              </template>
            </el-table-column>

            <el-table-column label="供应商" min-width="140">
              <template #default="{ row }">{{ providerName(row.provider_id) }}</template>
            </el-table-column>

            <el-table-column label="音色与音频规格" min-width="210">
              <template #default="{ row }">
                <div>
                  {{ audioSpecsOf(row) }}
                  <span v-if="row.audio_config?.default_voice" class="text-dim"> · 默认 {{ row.audio_config.default_voice }}</span>
                </div>
                <div class="tag-wrap" style="margin-top: 4px">
                  <el-tag v-if="row.audio_config?.voices?.length" size="small" type="success" effect="plain">
                    {{ row.audio_config.voices.length }} 个预设音色
                  </el-tag>
                  <el-tag v-if="row.feature_flags?.voice_clone" size="small" effect="plain">音色克隆</el-tag>
                  <el-tag v-if="row.feature_flags?.emotion_control" size="small" effect="plain">情绪控制</el-tag>
                  <el-tag v-if="row.feature_flags?.timestamps" size="small" effect="plain">字幕时间戳</el-tag>
                </div>
                <div v-if="testingModel[row.id]" class="cell-sub" :class="testingModel[row.id].ok === false ? 'text-danger' : 'text-success'">
                  {{ testingModel[row.id].text }}
                </div>
              </template>
            </el-table-column>

            <el-table-column label="默认" width="84">
              <template #default="{ row }">
                <el-tag v-if="row.is_default" size="small" type="success">默认</el-tag>
                <el-button v-else size="small" text @click="setDefault(row)">设为默认</el-button>
              </template>
            </el-table-column>

            <el-table-column label="启用" width="68">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleModel(row)" />
              </template>
            </el-table-column>

            <el-table-column label="操作" width="168" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="testModelConn(row)">测试</el-button>
                <el-button size="small" text @click="openModel(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- ==================== Tab 5: 供应商管理 ==================== -->
        <el-tab-pane name="providers">
          <template #label>
            <span>供应商管理</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ providers.length }}</el-tag>
          </template>

          <el-table :data="providers" size="small">
            <el-table-column label="供应商名称" min-width="200">
              <template #default="{ row }">
                <div class="cell-title">{{ row.name }}</div>
                <div class="cell-sub">{{ providerTypeLabel(row.provider_type) }} ({{ row.provider_type }})</div>
              </template>
            </el-table-column>

            <el-table-column prop="base_url" label="Base URL" min-width="200" show-overflow-tooltip>
              <template #default="{ row }">
                <span class="mono">{{ row.base_url || '—' }}</span>
              </template>
            </el-table-column>

            <el-table-column label="鉴权 / 凭证" min-width="160">
              <template #default="{ row }">
                <div style="display: flex; gap: 6px; align-items: center">
                  <el-tag size="small" effect="plain">{{ authLabelOf(row) }}</el-tag>
                  <el-tag size="small" :type="row.credential_masked ? 'success' : 'info'">
                    {{ row.credential_masked ?? '未配置' }}
                  </el-tag>
                </div>
              </template>
            </el-table-column>

            <el-table-column label="已注册模型" width="96">
              <template #default="{ row }">
                <el-tag size="small" type="info">{{ modelCountByProvider(row.id) }} 个</el-tag>
              </template>
            </el-table-column>

            <el-table-column label="启用" width="68">
              <template #default="{ row }">
                <el-switch :model-value="row.enabled" size="small" @change="toggleProv(row)" />
              </template>
            </el-table-column>

            <el-table-column label="状态 / 备注" min-width="180" show-overflow-tooltip>
              <template #default="{ row }">
                <span style="font-size: 12px; color: var(--wb-text-dim)">{{ testingProv[row.id] ?? row.notes ?? '—' }}</span>
              </template>
            </el-table-column>

            <el-table-column label="操作" width="185" fixed="right">
              <template #default="{ row }">
                <el-button size="small" text type="primary" @click="testProv(row)">测试连接</el-button>
                <el-button size="small" text @click="openProv(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeProv(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- ==================== Tab 6: 其他能力（3D / 分割等，有数据时展示） ==================== -->
        <el-tab-pane v-if="otherModels.length > 0" name="other">
          <template #label>
            <span>其他能力</span>
            <el-tag size="small" type="info" style="margin-left: 6px">{{ otherModels.length }}</el-tag>
          </template>
          <el-table :data="filteredModels('other')" size="small">
            <el-table-column prop="display_name" label="模型" min-width="160" />
            <el-table-column prop="model_id" label="模型 ID" min-width="150" />
            <el-table-column prop="capability" label="能力" width="130" />
            <el-table-column label="供应商" min-width="150">
              <template #default="{ row }">{{ providerName(row.provider_id) }}</template>
            </el-table-column>
            <el-table-column label="启用" width="70">
              <template #default="{ row }"><el-switch :model-value="row.enabled" size="small" @change="toggleModel(row)" /></template>
            </el-table-column>
            <el-table-column label="操作" width="120">
              <template #default="{ row }">
                <el-button size="small" text @click="openModel(row)">编辑</el-button>
                <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- 弹窗与抽屉 -->
    <ProviderFormDialog v-model:visible="provDialog" :editing="editingProv" @saved="load" />
    <ModelFormDialog
      v-model:visible="modelDialog"
      :editing="editingModel"
      :default-domain="modelDialogDomain"
      :initial-video-tab="modelDialogVideoTab"
      :providers="providers"
      @saved="load"
    />
    <VideoMaterialDrawer
      v-model:visible="materialDrawer"
      :model="materialModel"
      :provider="materialModel ? providerOf(materialModel.provider_id) : undefined"
      @updated="load"
    />
  </div>
</template>

<style scoped>
.page-subtitle {
  margin-top: 4px;
  font-size: 12.5px;
  color: var(--wb-text-dim);
}
.domain-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
@media (max-width: 1080px) {
  .domain-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.domain-card {
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.domain-card.active {
  border-color: var(--wb-accent);
  box-shadow: 0 0 0 1px var(--wb-accent) inset, var(--wb-shadow-soft);
}
.domain-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.domain-card-title {
  font-size: 14px;
  font-weight: 700;
  color: var(--wb-text-strong);
}
.domain-card-default {
  font-size: 12.5px;
  color: var(--wb-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.domain-card-extra {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cell-title {
  font-weight: 600;
  color: var(--wb-text-strong);
  line-height: 1.35;
}
.cell-sub {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  line-height: 1.4;
  margin-top: 2px;
}
.tag-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.text-success {
  color: var(--wb-success);
}
.text-danger {
  color: var(--wb-danger);
}
</style>
