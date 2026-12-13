<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '@/api/client';
import type { ModelProvider, ModelProviderType, ProviderAuthConfig } from '@/api/types';
import { PROVIDER_TYPE_OPTIONS } from './modelPresets';

const props = defineProps<{
  visible: boolean;
  editing: ModelProvider | null;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'saved'): void;
}>();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

const form = reactive({
  name: '',
  provider_type: 'openai_compatible' as ModelProviderType,
  base_url: '',
  credential: '',
  enabled: true,
  notes: '',
  auth_mode: 'bearer' as NonNullable<ProviderAuthConfig['mode']>,
  header_name: '',
  query_param: 'key',
  extra_headers_text: '',
});

const currentTypeMeta = computed(
  () => PROVIDER_TYPE_OPTIONS.find((o) => o.value === form.provider_type) ?? PROVIDER_TYPE_OPTIONS[0],
);

watch(
  () => props.visible,
  (open) => {
    if (!open) return;
    const p = props.editing;
    const pType = (p?.provider_type ?? 'openai_compatible') as ModelProviderType;
    const meta = PROVIDER_TYPE_OPTIONS.find((o) => o.value === pType) ?? PROVIDER_TYPE_OPTIONS[0];
    const auth = p?.auth_config ?? {};
    Object.assign(form, {
      name: p?.name ?? '',
      provider_type: pType,
      base_url: p?.base_url ?? '',
      credential: '',
      enabled: p?.enabled ?? true,
      notes: p?.notes ?? '',
      auth_mode: auth.mode ?? meta.defaultAuthMode,
      header_name: auth.header_name ?? meta.defaultHeaderName ?? '',
      query_param: auth.query_param ?? 'key',
      extra_headers_text: auth.extra_headers && Object.keys(auth.extra_headers).length
        ? JSON.stringify(auth.extra_headers, null, 2)
        : '',
    });
  },
);

function onProviderTypeChange(val: ModelProviderType) {
  const meta = PROVIDER_TYPE_OPTIONS.find((o) => o.value === val);
  if (!meta) return;
  form.auth_mode = meta.defaultAuthMode;
  form.header_name = meta.defaultHeaderName ?? '';
}

async function save() {
  if (!form.name.trim()) {
    ElMessage.warning('请填写供应商名称');
    return;
  }
  let extraHeaders: Record<string, string> | undefined;
  if (form.extra_headers_text.trim()) {
    try {
      const parsed = JSON.parse(form.extra_headers_text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        extraHeaders = parsed as Record<string, string>;
      } else {
        throw new Error('需为 JSON 对象');
      }
    } catch (e) {
      ElMessage.error(`额外请求头 JSON 格式有误：${(e as Error).message}`);
      return;
    }
  }

  const payload: Record<string, unknown> = {
    name: form.name.trim(),
    provider_type: form.provider_type,
    base_url: form.base_url.trim(),
    enabled: form.enabled,
    notes: form.notes.trim(),
    auth_config: {
      mode: form.auth_mode,
      ...(form.auth_mode === 'custom_header' && form.header_name.trim() ? { header_name: form.header_name.trim() } : {}),
      ...(form.auth_mode === 'query_key' && form.query_param.trim() ? { query_param: form.query_param.trim() } : {}),
      ...(extraHeaders ? { extra_headers: extraHeaders } : {}),
    },
  };
  if (form.credential.trim()) {
    payload.credential = form.credential.trim();
  }

  try {
    if (props.editing) {
      await api.patch(`/models/providers/${props.editing.id}`, payload);
    } else {
      await api.post('/models/providers', payload);
    }
    ElMessage.success('供应商已保存（API Key 已加密存储，仅展示脱敏值）');
    dialogVisible.value = false;
    emit('saved');
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    :title="editing ? `编辑供应商：${editing.name}` : '新增模型供应商'"
    width="620px"
    destroy-on-close
  >
    <el-form label-width="110px">
      <el-form-item label="供应商名称" required>
        <el-input v-model="form.name" placeholder="如：OpenAI 主力 / 火山方舟 Seedance / Anthropic 官方 / ElevenLabs" />
      </el-form-item>

      <el-form-item label="供应商类型">
        <el-select v-model="form.provider_type" style="width: 100%" filterable @change="onProviderTypeChange">
          <el-option
            v-for="opt in PROVIDER_TYPE_OPTIONS"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          >
            <div style="display: flex; justify-content: space-between; gap: 12px">
              <span>{{ opt.label }}</span>
              <span style="font-size: 11px; color: var(--wb-text-faint)">{{ opt.value }}</span>
            </div>
          </el-option>
        </el-select>
        <div class="field-hint">{{ currentTypeMeta.desc }}</div>
      </el-form-item>

      <el-form-item v-if="form.provider_type !== 'mock'" label="Base URL">
        <el-input
          v-model="form.base_url"
          :placeholder="currentTypeMeta.baseUrlPlaceholder || 'https://api.example.com/v1'"
        />
      </el-form-item>

      <template v-if="form.provider_type !== 'mock'">
        <el-form-item label="鉴权方式">
          <el-select v-model="form.auth_mode" style="width: 240px">
            <el-option label="Bearer Token (Authorization)" value="bearer" />
            <el-option label="Anthropic Header (x-api-key)" value="x-api-key" />
            <el-option label="Google Header (x-goog-api-key)" value="x-goog-api-key" />
            <el-option label="URL Query 参数 (?key=...)" value="query_key" />
            <el-option label="自定义请求头 (如 xi-api-key)" value="custom_header" />
            <el-option label="无需鉴权" value="none" />
          </el-select>
          <el-input
            v-if="form.auth_mode === 'custom_header'"
            v-model="form.header_name"
            placeholder="Header 名称，如 xi-api-key"
            style="width: 200px; margin-left: 10px"
          />
          <el-input
            v-if="form.auth_mode === 'query_key'"
            v-model="form.query_param"
            placeholder="参数名，默认 key"
            style="width: 160px; margin-left: 10px"
          />
        </el-form-item>

        <el-form-item label="API Key">
          <el-input
            v-model="form.credential"
            type="password"
            show-password
            :placeholder="editing?.credential_masked ? `已配置（${editing.credential_masked}），留空表示不修改` : '输入 API Key（AES-256-GCM 加密存储）'"
          />
        </el-form-item>

        <el-form-item label="额外请求头">
          <el-input
            v-model="form.extra_headers_text"
            type="textarea"
            :rows="2"
            placeholder='可选 JSON 对象，例如 {"X-Workspace-Id": "ws_123"}'
          />
        </el-form-item>
      </template>

      <el-form-item label="状态">
        <el-switch v-model="form.enabled" active-text="立即启用" inactive-text="停用" />
      </el-form-item>

      <el-form-item label="备注">
        <el-input v-model="form.notes" type="textarea" :rows="2" placeholder="记录用途、配额、地域节点等说明" />
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" @click="save">保存供应商</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.field-hint {
  margin-top: 4px;
  font-size: 12px;
  color: var(--wb-text-faint);
  line-height: 1.4;
}
</style>
