<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { Minus, Plus, Promotion } from '@element-plus/icons-vue';
import type { ModelConfig } from '@/api/types';

type Message =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; model: string; code?: string };

const props = defineProps<{
  messages: Message[];
  models: ModelConfig[];
  loadingModels: boolean;
  modelLoadError: string;
  busy: boolean;
  disabled: boolean;
  status: string;
  error: string;
}>();
const modelId = defineModel<string>('modelId', { required: true });
const textModels = computed(() => props.models.filter((model) => model.capability === 'text'));
const multimodalModels = computed(() => props.models.filter((model) => model.capability === 'vision'));
const emit = defineEmits<{
  submit: [instruction: string];
  code: [source: string];
  reloadModels: [];
}>();
const input = ref('');
const log = ref<HTMLDivElement>();
const collapsed = ref(false);

function submit() {
  const instruction = input.value.trim();
  if (!instruction || !modelId.value || props.busy || props.disabled) return;
  emit('submit', instruction);
  input.value = '';
}

async function scrollToLatest() {
  await nextTick();
  log.value?.scrollTo({ top: log.value.scrollHeight });
}

defineExpose({ scrollToLatest });
</script>

<template>
  <section class="scene-chat" :class="{ 'is-collapsed': collapsed }" aria-label="场景生成对话">
    <header class="chat-header">
      <h2>场景生成</h2>
      <div class="chat-header-actions">
        <el-select v-if="!collapsed" v-model="modelId" aria-label="生成模型" placeholder="选择大模型" filterable
          :disabled="busy || loadingModels || models.length === 0" :loading="loadingModels" class="chat-model">
          <el-option-group v-if="textModels.length" label="纯文本模型">
            <el-option v-for="model in textModels" :key="model.id" :label="model.display_name" :value="model.id" />
          </el-option-group>
          <el-option-group v-if="multimodalModels.length" label="多模态模型">
            <el-option v-for="model in multimodalModels" :key="model.id" :label="model.display_name" :value="model.id" />
          </el-option-group>
        </el-select>
        <el-button :icon="collapsed ? Plus : Minus" text size="small"
          :aria-label="collapsed ? '展开场景生成对话' : '收起场景生成对话'"
          :title="collapsed ? '展开对话' : '收起对话'" :aria-expanded="!collapsed"
          @click="collapsed = !collapsed">{{ collapsed ? '展开' : '收起' }}</el-button>
      </div>
    </header>
    <template v-if="!collapsed">
      <div v-if="modelLoadError" class="chat-notice" role="status">
        <span>{{ modelLoadError }}</span>
        <el-button text type="primary" @click="emit('reloadModels')">重试</el-button>
      </div>
      <div v-else-if="!loadingModels && !models.length" class="chat-notice">
        <span>请在模型管理中启用一个文本或视觉模型。</span>
        <router-link :to="{ name: 'models' }">模型管理</router-link>
        <el-button text type="primary" @click="emit('reloadModels')">刷新模型</el-button>
      </div>

      <div v-show="messages.length > 0 || busy || error" ref="log" class="chat-log" role="log" aria-label="场景生成记录">
        <article v-for="(message, index) in messages" :key="index" class="chat-message" :class="message.role">
          <span v-if="message.role === 'assistant'" class="chat-author">{{ message.model }}</span>
          <p>{{ message.content }}</p>
          <el-button v-if="message.role === 'assistant' && message.code" text size="small" type="primary"
            @click="emit('code', message.code)">查看 Three.js 代码</el-button>
        </article>
        <div v-if="busy" class="chat-progress" role="status">{{ status || '正在生成场景…' }}</div>
        <div v-if="error" class="chat-error" role="alert">{{ error }}</div>
      </div>

      <form class="chat-composer" @submit.prevent="submit">
        <el-input v-model="input" type="textarea" :autosize="{ minRows: 1, maxRows: 2 }" resize="none" maxlength="2000"
          aria-label="场景描述" placeholder="描述你想生成或调整的场景，例如：布置一座古风阁楼，檐角挂上暖色灯笼"
          :disabled="disabled" @keydown.ctrl.enter.prevent="submit" @keydown.meta.enter.prevent="submit" />
        <el-button type="primary" native-type="submit" :icon="Promotion" :loading="busy"
          :disabled="disabled || !modelId || !input.trim()">生成场景</el-button>
      </form>
    </template>
  </section>
</template>

<style scoped>
.scene-chat {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 10px 12px 12px;
  border: 1px solid var(--wb-border-strong);
  border-radius: 12px;
  background: color-mix(in srgb, var(--wb-panel) 94%, transparent);
  box-shadow: 0 8px 24px rgb(0 0 0 / 28%);
}
.scene-chat.is-collapsed { width: max-content; max-width: 100%; padding: 5px 9px; }
.chat-header, .chat-notice, .chat-composer { flex-shrink: 0; }
.chat-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 7px; }
.chat-header h2 { margin: 0; font-size: 13px; font-weight: 650; color: var(--wb-text-strong); }
.chat-header-actions { display: flex; align-items: center; gap: 4px; }
.chat-header-actions .el-button { flex: none; }
.chat-model { width: min(185px, 60%); }
.scene-chat.is-collapsed .chat-header { margin-bottom: 0; }
.chat-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-bottom: 8px; font-size: 12px; color: var(--wb-text-dim); }
.chat-notice a { color: var(--wb-accent); }
.chat-log {
  position: absolute;
  z-index: 2;
  right: 0;
  bottom: calc(100% + 8px);
  left: 0;
  display: flex;
  align-items: flex-start;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  max-height: 112px;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 2px 3px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--wb-panel) 90%, transparent);
  backdrop-filter: blur(8px);
}
.chat-message { max-width: min(84%, 70ch); padding: 8px 11px; border-radius: 10px; background: var(--wb-panel-2); }
.chat-message.user { align-self: flex-end; background: var(--wb-accent-soft); }
.chat-message p { margin: 0; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-author { color: var(--wb-text-dim); display: block; font-size: 11px; margin-bottom: 4px; }
.chat-message .el-button { height: auto; margin-top: 5px; padding: 4px 0; }
.chat-progress { color: var(--wb-text-dim); font-size: 12px; }
.chat-error { color: var(--el-color-danger); font-size: 12px; overflow-wrap: anywhere; }
.chat-composer { display: flex; align-items: flex-end; gap: 10px; }
.chat-composer .el-textarea { flex: 1; min-width: 0; }
.chat-composer .el-button { min-height: 34px; }
@media (max-width: 620px) {
  .chat-composer { flex-direction: column; }
  .chat-composer .el-textarea { flex: none; }
}
</style>
