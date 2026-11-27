<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type { ModelConfig, ModelProvider } from '@/api/types';

const providers = ref<ModelProvider[]>([]);
const models = ref<ModelConfig[]>([]);
const loading = ref(false);
const provDialog = ref(false);
const modelDialog = ref(false);
const editingProv = ref<ModelProvider | null>(null);
const editingModel = ref<ModelConfig | null>(null);
const testing = ref<Record<string, string>>({});

const CAPS = ['text', 'vision', 'image_gen', 'image_edit', 'video_gen', 'video_repaint', 'tts', 'asr', 'voice_conversion', '3d_gen', 'segmentation'];

const provForm = reactive({ name: '', provider_type: 'openai_compatible', base_url: '', credential: '', notes: '' });

/**
 * 模型能力参数表单。
 * PRD《时长驱动的分镜生成》FR-A：max_duration 是模型级硬上限，项目/剧本级配置只能收紧。
 */
const modelForm = reactive({
  provider_id: '', model_id: '', display_name: '', capability: 'text', enabled: true, is_default: false,
  weight_license: '', notes: '',
  // 能力参数（limits）
  max_duration: 10, min_duration: 1, duration_step: 1, supported_durations: '',
  max_images: 1, max_input_images: 1, fps: 24, max_resolution: '1080p', concurrency: 2,
  // 能力开关（feature_flags）
  ff_reference_image: false, ff_first_frame: false, ff_last_frame: false,
  ff_duration_extend: false, ff_multi_reference: false, ff_seed: false, ff_negative_prompt: false,
});

/** 视频/音频能力才需要时长类参数 */
const isDurationCap = computed(() => modelForm.capability === 'video_gen' || modelForm.capability === 'tts');

async function load() {
  loading.value = true;
  try {
    const [p, m] = await Promise.all([
      api.get<ListResult<ModelProvider>>('/models/providers'),
      api.get<ListResult<ModelConfig>>('/models'),
    ]);
    providers.value = p.items;
    models.value = m.items;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function providerName(id: string): string {
  return providers.value.find((p) => p.id === id)?.name ?? id;
}

function openProv(edit?: ModelProvider) {
  editingProv.value = edit ?? null;
  Object.assign(provForm, {
    name: edit?.name ?? '',
    provider_type: edit?.provider_type ?? 'openai_compatible',
    base_url: edit?.base_url ?? '',
    credential: '',
    notes: edit?.notes ?? '',
  });
  provDialog.value = true;
}

async function saveProv() {
  try {
    if (editingProv.value) {
      await api.patch(`/models/providers/${editingProv.value.id}`, provForm);
    } else {
      await api.post('/models/providers', provForm);
    }
    ElMessage.success('已保存（密钥已加密存储，仅显示脱敏值）');
    provDialog.value = false;
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function testProv(p: ModelProvider) {
  testing.value[p.id] = '测试中...';
  try {
    const r = await api.post<{ ok: boolean; detail: string }>(`/models/providers/${p.id}/test`);
    testing.value[p.id] = r.detail;
    ElMessage[r.ok ? 'success' : 'error'](r.detail);
  } catch (e) {
    testing.value[p.id] = (e as Error).message;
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
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function openModel(edit?: ModelConfig) {
  editingModel.value = edit ?? null;
  const lim = (edit?.limits ?? {}) as Record<string, unknown>;
  const flags = (edit?.feature_flags ?? {}) as Record<string, unknown>;
  Object.assign(modelForm, {
    provider_id: edit?.provider_id ?? providers.value[0]?.id ?? '',
    model_id: edit?.model_id ?? '',
    display_name: edit?.display_name ?? '',
    capability: edit?.capability ?? 'text',
    enabled: edit?.enabled ?? true,
    is_default: edit?.is_default ?? false,
    weight_license: (edit?.license_profile as { weight_license?: string })?.weight_license ?? '',
    notes: '',
    max_duration: typeof lim.max_duration === 'number' ? lim.max_duration : 10,
    min_duration: typeof lim.min_duration === 'number' ? lim.min_duration : 1,
    duration_step: typeof lim.duration_step === 'number' ? lim.duration_step : 1,
    supported_durations: Array.isArray(lim.supported_durations) ? (lim.supported_durations as number[]).join(',') : '',
    max_images: typeof lim.max_images === 'number' ? lim.max_images : 1,
    max_input_images: typeof lim.max_input_images === 'number' ? lim.max_input_images : 1,
    fps: typeof lim.fps === 'number' ? lim.fps : 24,
    max_resolution: typeof lim.max_resolution === 'string' ? lim.max_resolution : '1080p',
    concurrency: typeof lim.concurrency === 'number' ? lim.concurrency : 2,
    ff_reference_image: flags.reference_image === true,
    ff_first_frame: flags.first_frame === true,
    ff_last_frame: flags.last_frame === true,
    ff_duration_extend: flags.duration_extend === true,
    ff_multi_reference: flags.multi_reference === true,
    ff_seed: flags.seed === true,
    ff_negative_prompt: flags.negative_prompt === true,
  });
  modelDialog.value = true;
}

/** 把表单组装成 limits / feature_flags 载荷 */
function buildCapabilityPayload(): { limits: Record<string, unknown>; feature_flags: Record<string, boolean> } {
  const limits: Record<string, unknown> = { concurrency: modelForm.concurrency };
  if (isDurationCap.value) {
    limits.max_duration = modelForm.max_duration;
    limits.min_duration = modelForm.min_duration;
    limits.duration_step = modelForm.duration_step;
    const supported = modelForm.supported_durations
      .split(',')
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isFinite(v) && v > 0);
    if (supported.length) limits.supported_durations = supported.sort((a, b) => a - b);
    limits.fps = modelForm.fps;
    limits.max_resolution = modelForm.max_resolution;
  }
  if (modelForm.capability === 'image_gen' || modelForm.capability === 'image_edit') {
    limits.max_images = modelForm.max_images;
    limits.max_input_images = modelForm.max_input_images;
  }
  const feature_flags: Record<string, boolean> = {
    reference_image: modelForm.ff_reference_image,
    first_frame: modelForm.ff_first_frame,
    last_frame: modelForm.ff_last_frame,
    duration_extend: modelForm.ff_duration_extend,
    multi_reference: modelForm.ff_multi_reference,
    seed: modelForm.ff_seed,
    negative_prompt: modelForm.ff_negative_prompt,
  };
  return { limits, feature_flags };
}

async function saveModel() {
  try {
    const { limits, feature_flags } = buildCapabilityPayload();
    const payload = {
      provider_id: modelForm.provider_id,
      model_id: modelForm.model_id,
      name: modelForm.display_name || modelForm.model_id,
      display_name: modelForm.display_name || modelForm.model_id,
      capability: modelForm.capability,
      enabled: modelForm.enabled,
      is_default: modelForm.is_default,
      license_profile: { weight_license: modelForm.weight_license },
      limits,
      feature_flags,
    };
    if (editingModel.value) {
      const r = await api.patch<ModelConfig & { affected_shot_count?: number; affected_note?: string }>(
        `/models/${editingModel.value.id}`, payload,
      );
      // FR-A5：上限变更后提示受影响的镜头数
      if (r.affected_shot_count && r.affected_shot_count > 0) {
        ElMessage.warning(r.affected_note ?? `有 ${r.affected_shot_count} 个镜头的计划时长超出新上限`);
      } else {
        ElMessage.success('模型已更新（能力参数已生效）');
      }
    } else {
      await api.post('/models', payload);
      ElMessage.success('模型已注册（能力/参数进入路由表）');
    }
    modelDialog.value = false;
    editingModel.value = null;
    await load();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function weightLicenseOf(profile: unknown): string {
  return (profile as { weight_license?: string })?.weight_license || '—';
}

/** 最长输出时长展示（模型级硬上限） */
function maxDurationOf(m: ModelConfig): string {
  const lim = (m.limits ?? {}) as { max_duration?: number };
  return typeof lim.max_duration === 'number' && lim.max_duration > 0 ? `≤ ${lim.max_duration}s` : '未登记';
}

/** 帧能力徽标 */
function frameFlagsOf(m: ModelConfig): string[] {
  const f = (m.feature_flags ?? {}) as Record<string, boolean | undefined>;
  const out: string[] = [];
  if (f.first_frame) out.push('首帧');
  if (f.last_frame) out.push('尾帧');
  if (f.duration_extend) out.push('续写');
  if (f.reference_image) out.push('参考图');
  return out;
}

async function toggleModel(m: ModelConfig) {
  await api.patch(`/models/${m.id}`, { enabled: !m.enabled });
  await load();
}

async function setDefault(m: ModelConfig) {
  await api.patch(`/models/${m.id}`, { is_default: true });
  await load();
}

async function removeModel(m: ModelConfig) {
  await ElMessageBox.confirm(`删除模型「${m.display_name}」？`, '确认', { type: 'warning' });
  await api.delete(`/models/${m.id}`);
  await load();
}
</script>

<template>
  <div>
    <div class="page-title">
      <h2>模型管理</h2>
      <div style="display: flex; gap: 10px">
        <el-button @click="openModel()"><el-icon><Plus /></el-icon>&nbsp;注册模型</el-button>
        <el-button type="primary" @click="openProv()"><el-icon><Plus /></el-icon>&nbsp;新增供应商</el-button>
      </div>
    </div>

    <div class="wb-card">
      <h3>供应商（Provider）</h3>
      <el-table v-loading="loading" :data="providers" size="small">
        <el-table-column prop="name" label="名称" min-width="200" />
        <el-table-column prop="provider_type" label="类型" width="150" />
        <el-table-column prop="base_url" label="端点" min-width="180" show-overflow-tooltip />
        <el-table-column label="凭证" width="130">
          <template #default="{ row }">
            <el-tag size="small" :type="row.credential_masked ? 'success' : 'info'">{{ row.credential_masked ?? '未配置' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="启用" width="80">
          <template #default="{ row }">
            <el-switch :model-value="row.enabled" @change="toggleProv(row)" />
          </template>
        </el-table-column>
        <el-table-column label="操作" width="200" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="testProv(row)">测试连接</el-button>
            <el-button size="small" text @click="openProv(row)">编辑</el-button>
            <el-button size="small" text type="danger" @click="removeProv(row)">删除</el-button>
          </template>
        </el-table-column>
        <el-table-column label="状态" min-width="160">
          <template #default="{ row }">
            <span style="font-size: 12px; color: var(--wb-text-dim)">{{ testing[row.id] ?? row.notes ?? '' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <div class="wb-card">
      <h3>模型与能力（Model / Capability）</h3>
      <el-table :data="models" size="small">
        <el-table-column prop="display_name" label="模型" min-width="150" />
        <el-table-column prop="model_id" label="模型 ID" min-width="140" show-overflow-tooltip />
        <el-table-column label="能力" width="120">
          <template #default="{ row }"><el-tag size="small">{{ row.capability }}</el-tag></template>
        </el-table-column>
        <el-table-column label="供应商" min-width="150">
          <template #default="{ row }">{{ providerName(row.provider_id) }}</template>
        </el-table-column>
        <el-table-column label="最长输出时长" width="110">
          <template #default="{ row }">
            <span :style="maxDurationOf(row) === '未登记' ? 'color: var(--wb-text-dim)' : ''">{{ maxDurationOf(row) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="帧能力" min-width="150">
          <template #default="{ row }">
            <el-tag v-for="t in frameFlagsOf(row)" :key="t" size="small" effect="plain" style="margin-right: 4px">{{ t }}</el-tag>
            <span v-if="frameFlagsOf(row).length === 0" style="color: var(--wb-text-dim); font-size: 12px">—</span>
          </template>
        </el-table-column>
        <el-table-column label="权重许可" min-width="140">
          <template #default="{ row }">
            <span style="font-size: 12px">{{ weightLicenseOf(row.license_profile) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="默认" width="80">
          <template #default="{ row }">
            <el-button v-if="!row.is_default" size="small" text @click="setDefault(row)">设为默认</el-button>
            <el-tag v-else size="small" type="success">默认</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="启用" width="80">
          <template #default="{ row }"><el-switch :model-value="row.enabled" @change="toggleModel(row)" /></template>
        </el-table-column>
        <el-table-column label="操作" width="130" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="openModel(row)">编辑</el-button>
            <el-button size="small" text type="danger" @click="removeModel(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="provDialog" :title="editingProv ? '编辑供应商' : '新增供应商'" width="560">
      <el-form label-width="110">
        <el-form-item label="名称"><el-input v-model="provForm.name" /></el-form-item>
        <el-form-item label="类型">
          <el-select v-model="provForm.provider_type" style="width: 220px">
            <el-option label="OpenAI 兼容（GPT/Claude网关/vLLM/Ollama）" value="openai_compatible" />
            <el-option label="Mock（内置离线模拟）" value="mock" />
            <el-option label="ComfyUI" value="comfyui" />
            <el-option label="grsai 网关（minimax 等）" value="grsai" />
            <el-option label="Ollama" value="ollama" disabled />
            <el-option label="自定义" value="custom" />
          </el-select>
        </el-form-item>
        <el-form-item label="Base URL"><el-input v-model="provForm.base_url" placeholder="https://api.openai.com/v1" /></el-form-item>
        <el-form-item label="API Key">
          <el-input v-model="provForm.credential" type="password" show-password placeholder="留空表示不修改；保存后加密存储、前端脱敏显示" />
        </el-form-item>
        <el-form-item label="备注"><el-input v-model="provForm.notes" type="textarea" :rows="2" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="provDialog = false">取消</el-button>
        <el-button type="primary" @click="saveProv">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="modelDialog" :title="editingModel ? `编辑模型：${editingModel.display_name}` : '注册模型'" width="620">
      <el-form label-width="110">
        <el-form-item label="供应商">
          <el-select v-model="modelForm.provider_id" style="width: 100%">
            <el-option v-for="p in providers" :key="p.id" :label="p.name" :value="p.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="模型 ID"><el-input v-model="modelForm.model_id" placeholder="如 gpt-4o / qwen-image / wan2.2-animate" /></el-form-item>
        <el-form-item label="显示名"><el-input v-model="modelForm.display_name" /></el-form-item>
        <el-form-item label="能力">
          <el-select v-model="modelForm.capability" style="width: 220px">
            <el-option v-for="c in CAPS" :key="c" :label="c" :value="c" />
          </el-select>
          <el-checkbox v-model="modelForm.is_default" label="设为该能力默认" style="margin-left: 12px" />
        </el-form-item>
        <el-form-item label="权重许可"><el-input v-model="modelForm.weight_license" placeholder="Apache-2.0 / Community License / 非商业研究等" /></el-form-item>

        <el-divider content-position="left">能力参数（模型级硬上限）</el-divider>
        <el-alert
          v-if="modelForm.capability === 'video_gen'"
          type="info" :closable="false" show-icon style="margin-bottom: 12px"
          title="视频模型必须登记「最大输出时长」。该值为模型级硬上限，导演台与画布据此推导分镜数量；项目级配置只能收紧，不能放宽。"
        />
        <template v-if="isDurationCap">
          <el-form-item label="最大输出时长">
            <el-input-number v-model="modelForm.max_duration" :min="0.5" :max="600" :step="0.5" style="width: 140px" />
            <span style="margin-left: 8px; color: var(--wb-text-dim); font-size: 12px">秒（单次生成上限）</span>
          </el-form-item>
          <el-form-item label="最小输出时长">
            <el-input-number v-model="modelForm.min_duration" :min="0.5" :max="modelForm.max_duration" :step="0.5" style="width: 140px" />
            <span style="margin-left: 8px; color: var(--wb-text-dim); font-size: 12px">秒</span>
          </el-form-item>
          <el-form-item label="时长步进">
            <el-input-number v-model="modelForm.duration_step" :min="1" :max="60" style="width: 140px" />
            <span style="margin-left: 8px; color: var(--wb-text-dim); font-size: 12px">秒（请求时长按此向上对齐）</span>
          </el-form-item>
          <el-form-item label="支持时长档位">
            <el-input v-model="modelForm.supported_durations" placeholder="留空=区间内任意时长；如 5,10,15" />
          </el-form-item>
          <el-form-item label="帧率上限">
            <el-input-number v-model="modelForm.fps" :min="8" :max="60" style="width: 140px" />
          </el-form-item>
          <el-form-item label="分辨率上限">
            <el-select v-model="modelForm.max_resolution" style="width: 160px">
              <el-option label="720p" value="720p" />
              <el-option label="1080p" value="1080p" />
              <el-option label="4K" value="4K" />
            </el-select>
          </el-form-item>
        </template>
        <template v-if="modelForm.capability === 'image_gen' || modelForm.capability === 'image_edit'">
          <el-form-item label="单次出图数">
            <el-input-number v-model="modelForm.max_images" :min="1" :max="8" style="width: 140px" />
          </el-form-item>
          <el-form-item label="参考图上限">
            <el-input-number v-model="modelForm.max_input_images" :min="0" :max="8" style="width: 140px" />
          </el-form-item>
        </template>
        <el-form-item label="并发数">
          <el-input-number v-model="modelForm.concurrency" :min="1" :max="32" style="width: 140px" />
        </el-form-item>

        <el-divider content-position="left">能力开关</el-divider>
        <el-form-item label="帧引导">
          <el-checkbox v-model="modelForm.ff_first_frame">首帧</el-checkbox>
          <el-checkbox v-model="modelForm.ff_last_frame" style="margin-left: 12px">尾帧</el-checkbox>
          <el-checkbox v-model="modelForm.ff_duration_extend" style="margin-left: 12px">续写 EXTEND</el-checkbox>
        </el-form-item>
        <el-form-item label="参考图">
          <el-checkbox v-model="modelForm.ff_reference_image">图生图</el-checkbox>
          <el-checkbox v-model="modelForm.ff_multi_reference" style="margin-left: 12px">多参考图</el-checkbox>
        </el-form-item>
        <el-form-item label="其他">
          <el-checkbox v-model="modelForm.ff_seed">Seed</el-checkbox>
          <el-checkbox v-model="modelForm.ff_negative_prompt" style="margin-left: 12px">负面提示词</el-checkbox>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="modelDialog = false">取消</el-button>
        <el-button type="primary" @click="saveModel">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>
