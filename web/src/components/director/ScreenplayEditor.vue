<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { insertCompletionText, pickedCompletion, startCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { MdEditor, NormalToolbar, type ExposeParam, type ToolbarNames } from 'md-editor-v3';
import 'md-editor-v3/lib/style.css';
import { useTheme } from '@/theme';
import type { Character, Scene, ScriptReference } from '@/api/types';

const text = defineModel<string>({ required: true });
const references = defineModel<ScriptReference[]>('references', { required: true });
const props = defineProps<{ characters: Character[]; scenes: Scene[]; disabled?: boolean; aiDisabled?: boolean }>();
const emit = defineEmits<{ imported: [content: string]; generate: [] }>();
const markdown = ref<ExposeParam>();
const filePicker = ref<HTMLInputElement>();
const focusMode = ref(false);
const { theme } = useTheme();
let previousOverflow = '';

const toolbars: ToolbarNames[] = [
  'title', 'bold', 'italic', 'strikeThrough', 'quote', 'unorderedList', 'orderedList', 'task', 'codeRow', 'link', 'table',
  'revoke', 'next',
  '=', 0, 'preview', 'previewOnly', 1,
];
const assets = computed(() => [
  ...props.characters.map(({ id, name }) => ({ id, name, kind: 'character' as const })),
  ...props.scenes.map(({ id, name }) => ({ id, name, kind: 'scene' as const })),
]);
const usedReferences = computed(() => references.value.filter((item) => text.value.includes('@「' + item.label + '」')));

function referenceLabel(item: typeof assets.value[number]) {
  const known = references.value.find((reference) => reference.id === item.id && reference.kind === item.kind);
  if (known) return known.label;
  const base = (item.kind === 'character' ? '角色·' : '场景·') + item.name.replace(/[「」\r\n]/g, ' ').trim();
  let label = base;
  for (let index = 2; references.value.some((reference) => reference.label === label); index++) label = base + ' ' + index;
  references.value = [...references.value, { id: item.id, kind: item.kind, label }];
  return label;
}

const completeMention: CompletionSource = (context) => {
  const match = context.matchBefore(/[@＠][^@＠「」\r\n]{0,30}/);
  if (props.disabled || !match) return null;
  const query = match.text.slice(1).trim().toLowerCase();
  const options = assets.value.flatMap((item): Completion[] => {
    const kind = item.kind === 'character' ? '角色' : '场景';
    if (!`${kind}·${item.name}`.toLowerCase().includes(query)) return [];
    return [{
      label: item.name,
      detail: kind,
      apply(view, completion, from, to) {
        const label = referenceLabel(item);
        view.dispatch({ ...insertCompletionText(view.state, `@「${label}」 `, from, to), annotations: pickedCompletion.of(completion) });
      },
    }];
  });
  return options.length ? { from: match.from, options, filter: false } : null;
};
const completions = [completeMention];

function startMention() {
  if (!assets.value.length) {
    ElMessage.info('请先在项目中添加角色或场景');
    return;
  }
  const view = markdown.value?.getEditorView();
  if (!view) return;
  view.dispatch(view.state.replaceSelection('@'), { scrollIntoView: true });
  view.focus();
  startCompletion(view);
}

function toggleFocusMode(active: boolean) {
  if (active) previousOverflow = document.body.style.overflow;
  focusMode.value = active;
  markdown.value?.togglePageFullscreen(active);
  markdown.value?.focus();
}

function exitWithEscape(event: KeyboardEvent) {
  if (!focusMode.value || event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  toggleFocusMode(false);
}

onMounted(() => {
  const input = markdown.value?.getEditorView()?.contentDOM;
  input?.setAttribute('aria-labelledby', 'screenplay-body-label');
  input?.setAttribute('aria-describedby', 'screenplay-info');
  input?.setAttribute('spellcheck', 'false');
});
onBeforeUnmount(() => {
  if (focusMode.value) document.body.style.overflow = previousOverflow;
});

async function importFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  try {
    if (!/\.(txt|md|markdown|fountain)$/i.test(file.name)) throw new Error('请选择 TXT、Markdown 或 Fountain 文件');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let content: string;
    if (bytes[0] === 0xff && bytes[1] === 0xfe) content = new TextDecoder('utf-16le').decode(bytes);
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) content = new TextDecoder('utf-16be').decode(bytes);
    else {
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { content = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
    }
    if (!content.trim() || content.includes('\0')) throw new Error('请选择有正文的 TXT、Markdown 或 Fountain 文件');
    emit('imported', content.replace(/\r\n?/g, '\n'));
  } catch (err) {
    ElMessage.error((err as Error).message);
  }
}

defineExpose({ focus: () => markdown.value?.focus(), resetHistory: () => markdown.value?.resetHistory() });
</script>

<template>
  <div class="screenplay-editor">
    <div class="editor-header">
      <h2 id="screenplay-body-label">剧本正文</h2>
      <div class="editor-actions">
        <el-button size="small" :disabled="disabled" @click="filePicker?.click()"><el-icon><Upload /></el-icon>导入小说或剧本</el-button>
        <el-button size="small" type="primary" plain :disabled="disabled || aiDisabled" @click="emit('generate')"><el-icon><MagicStick /></el-icon>AI 生成正文</el-button>
      </div>
      <input ref="filePicker" type="file" accept=".txt,.md,.markdown,.fountain" hidden aria-label="导入文本文件" @change="importFile" />
    </div>
    <div class="editor-field" @keydown.esc="exitWithEscape">
      <MdEditor id="screenplay-body" ref="markdown" v-model="text" class="screenplay-markdown"
        :theme="theme" :toolbars="toolbars" :footers="['markdownTotal']" :completions="completions"
        :preview="false" :read-only="disabled" no-upload-img no-prettier no-mermaid no-katex no-echarts no-highlight
        placeholder="用 Markdown 编写场次、动作和对白。输入 @ 引用项目角色或场景。">
        <template #defToolbars>
          <NormalToolbar title="引用角色或场景" :disabled="disabled" @on-click="startMention">
            <span class="toolbar-action">@ 引用</span>
          </NormalToolbar>
          <NormalToolbar :title="focusMode ? '退出全屏（Esc）' : '全屏编辑 · 专注模式'" @on-click="toggleFocusMode(!focusMode)">
            <span class="toolbar-action"><el-icon><Close v-if="focusMode" /><FullScreen v-else /></el-icon>{{ focusMode ? '退出全屏' : '全屏编辑' }}</span>
          </NormalToolbar>
        </template>
      </MdEditor>
    </div>
    <div id="screenplay-info" class="editor-info">
      <span>支持 TXT、Markdown、Fountain</span>
      <el-tag v-for="item in usedReferences" :key="item.label" size="small" effect="plain">{{ item.label }}</el-tag>
    </div>
  </div>
</template>

<style scoped>
.screenplay-editor { display: grid; gap: 8px; min-width: 0; }
.editor-header, .editor-actions, .editor-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.editor-header { justify-content: space-between; }
.editor-header h2 { margin: 0; color: var(--wb-text); font-size: 13px; font-weight: 600; }
.editor-actions .el-button { margin: 0; }
.editor-actions .el-icon { margin-right: 4px; }
.editor-field { --editor-height: clamp(320px, 42vh, 500px); min-height: var(--editor-height); }
.editor-field :deep(.screenplay-markdown) {
  --md-color: var(--wb-text);
  --md-bk-color: var(--wb-bg-soft);
  --md-bk-color-outstand: var(--wb-panel-3);
  --md-border-color: var(--wb-border-strong);
  height: var(--editor-height);
  border-radius: var(--wb-radius-sm);
}
.editor-field :deep(.md-editor-fullscreen) { border: 0; border-radius: 0; }
.editor-field :deep(.md-editor-toolbar) { flex-wrap: wrap; gap: 3px; }
.editor-field :deep(.md-editor-toolbar-left), .editor-field :deep(.md-editor-toolbar-right) { flex-wrap: wrap; min-width: 0; }
.editor-field :deep(.md-editor-toolbar-left .md-editor-toolbar-item) { margin-inline: 1px; }
.editor-field :deep(.md-editor-toolbar-left .md-editor-icon) { padding-inline: 2px; }
.editor-field :deep(.md-editor-toolbar-right) { margin-left: auto; }
.editor-field :deep(.cm-content) { padding: 14px 10px; line-height: 1.75; }
.toolbar-action { display: inline-flex; align-items: center; gap: 4px; padding: 3px 4px; white-space: nowrap; font-size: 12px; }
.editor-info { color: var(--wb-text-dim); font-size: 12px; }
</style>
