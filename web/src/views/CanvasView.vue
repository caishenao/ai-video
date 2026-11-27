<script setup lang="ts">
/**
 * 无限画布：Vue Flow 浏览器编排 + 服务端 DAG 校验执行。
 * 端口类型校验（前端即时 + 服务端强校验）；执行缓存命中节点不重跑。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { VueFlow, Handle, Position, type Connection } from '@vue-flow/core';
import { Background } from '@vue-flow/background';
import { Controls } from '@vue-flow/controls';
import { MiniMap } from '@vue-flow/minimap';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import '@vue-flow/controls/dist/style.css';
import '@vue-flow/minimap/dist/style.css';

import { api, type ListResult } from '@/api/client';
import type { Asset, CanvasEdge, CanvasNode, Character, GenerationTask, MediaAsset, NodeDef, Scene, Shot, WorkflowGraph } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

// 当前项目来自全局项目 store（顶栏切换器）
const projectStore = useProjectStore();
const projects = computed(() => projectStore.projects);
const route = useRoute();
const projectId = computed(() => projectStore.currentId);
const graphs = ref<WorkflowGraph[]>([]);
const currentGraph = ref<WorkflowGraph | null>(null);
const nodeDefs = ref<NodeDef[]>([]);
const characters = ref<Character[]>([]);
const scenes = ref<Scene[]>([]);
const assets = ref<Asset[]>([]);
const shots = ref<Shot[]>([]);
const mediaMap = ref<Record<string, MediaAsset>>({});

// 注：@vue-flow/core 的 Node/Edge 类型与 vue-tsc 存在深层实例化兼容问题，此处用结构化 any[] 并在绑定处由 VueFlow 校验
const nodes = ref<any[]>([]);
const edges = ref<any[]>([]);
const selectedNodeId = ref<string | null>(null);
const validationErrors = ref<Array<{ code: string; message: string; node_id?: string }>>([]);
const execTask = ref<GenerationTask | null>(null);
const executing = ref(false);
const saving = ref(false);

const defOf = (type: string) => nodeDefs.value.find((d) => d.type === type);

function findFlowNode(id: string | null): any {
  for (const x of nodes.value as any[]) {
    if (x.id === id) return x;
  }
  return undefined;
}

const selectedNodeDef = computed<NodeDef | undefined>(() => {
  const n = findFlowNode(selectedNodeId.value) as { data?: { node_type?: string } } | undefined;
  return n?.data?.node_type ? defOf(n.data.node_type) : undefined;
});
const selectedNode = computed<any>(() => findFlowNode(selectedNodeId.value));
const selectedNodeResult = computed(() => currentGraph.value?.last_execution?.node_results?.[selectedNodeId.value ?? '']);

const CATEGORY_COLORS: Record<string, string> = { input: '#4a9eff', plan: '#9f7aea', gen: '#ed8936', proc: '#38b2ac', control: '#ecc94b' };

async function loadAll() {
  const [defs, chars, scs, as_] = await Promise.all([
    api.get<NodeDef[]>('/node-types'),
    api.get<ListResult<Character>>(`/characters?project_id=${projectId.value}`),
    api.get<ListResult<Scene>>(`/scenes?project_id=${projectId.value}`),
    api.get<ListResult<Asset>>(`/assets?project_id=${projectId.value}`),
  ]);
  nodeDefs.value = defs;
  characters.value = chars.items;
  scenes.value = scs.items;
  assets.value = as_.items;
  await loadMedia();
  await loadShots();
  await loadGraphs();
}

/** 镜头列表（供 gen.shot 节点选择镜头） */
async function loadShots() {
  const res = await api.get<ListResult<Shot>>(`/shots?project_id=${projectId.value}&page_size=500`);
  shots.value = res.items.sort((a, b) => a.order_no - b.order_no);
}

async function loadMedia() {
  const res = await api.get<ListResult<MediaAsset>>('/media?page_size=500');
  const map: Record<string, MediaAsset> = {};
  for (const m of res.items) map[m.id] = m;
  mediaMap.value = map;
}

async function loadGraphs() {
  const res = await api.get<ListResult<WorkflowGraph>>(`/workflow-graphs?project_id=${projectId.value}`);
  graphs.value = res.items;
  // 支持通过 ?graph_id=xxx 直接打开指定画布（导演台「发送到画布」跳转）
  const wanted = String(route.query['graph_id'] ?? '');
  const target = wanted ? graphs.value.find((g) => g.id === wanted) : undefined;
  if (target) {
    currentGraph.value = target;
    await openGraph(target.id);
    return;
  }
  if (graphs.value.length && !currentGraph.value) currentGraph.value = graphs.value[0];
  if (currentGraph.value) await openGraph(currentGraph.value.id);
}

async function createGraph() {
  const { value: name } = await ElMessageBox.prompt('画布名称', '新建画布', { inputValue: '未命名画布', confirmButtonText: '创建', cancelButtonText: '取消' }).catch(() => ({ value: null }) as { value: null });
  if (!name) return;
  const g = await api.post<WorkflowGraph>('/workflow-graphs', { project_id: projectId.value, name });
  currentGraph.value = g;
  await loadGraphs();
}

function toFlowNodes(graph: WorkflowGraph): any[] {
  return graph.graph_json.nodes.map((n) => ({
    id: n.id,
    type: 'wb',
    position: { x: n.position.x, y: n.position.y },
    data: { node_type: n.node_type, label: n.label, config: { ...n.config } },
  }));
}

function toFlowEdges(graph: WorkflowGraph): any[] {
  return graph.graph_json.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.source_port,
    targetHandle: e.target_port,
    animated: true,
    style: { stroke: '#5b8cff', strokeWidth: 2 },
  }));
}

async function openGraph(id: string) {
  const g = await api.get<WorkflowGraph>(`/workflow-graphs/${id}`);
  currentGraph.value = g;
  nodes.value = toFlowNodes(g);
  edges.value = toFlowEdges(g);
  validationErrors.value = [];
  execTask.value = null;
  selectedNodeId.value = null;
}

// ---------- 节点操作 ----------

function addNode(def: NodeDef) {
  const id = `n_${Math.random().toString(36).slice(2, 8)}`;
  nodes.value.push({
    id,
    type: 'wb',
    position: { x: 80 + Math.random() * 260, y: 60 + Math.random() * 220 },
    data: { node_type: def.type, label: def.label, config: Object.fromEntries(def.configSchema.map((c) => [c.key, c.default ?? ''])) },
  });
}

function removeNode(id: string) {
  nodes.value = nodes.value.filter((n) => n.id !== id);
  edges.value = edges.value.filter((e) => e.source !== id && e.target !== id);
  if (selectedNodeId.value === id) selectedNodeId.value = null;
}

/** 端口类型即时校验：类型不一致禁止连线 */
function isValidConnection(connRaw: Connection | Record<string, unknown>): boolean {
  const conn = connRaw as { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null; id?: string };
  const source = nodes.value.find((n: any) => n.id === conn.source);
  const target = nodes.value.find((n: any) => n.id === conn.target);
  if (!source || !target) return false;
  const sDef = defOf(source.data.node_type);
  const tDef = defOf(target.data.node_type);
  const out = sDef?.outputs.find((p) => p.name === conn.sourceHandle);
  const inp = tDef?.inputs.find((p) => p.name === conn.targetHandle);
  if (!out || !inp) return false;
  if (out.type !== inp.type) return false;
  if (!inp.multi) {
    const dup = edges.value.some((e: any) => e.target === conn.target && e.targetHandle === conn.targetHandle && e.id !== conn.id);
    if (dup) return false;
  }
  return true;
}

function onConnect(conn: Connection) {
  if (!isValidConnection(conn)) {
    ElMessage.warning('端口类型不匹配（如 Image 不能连 Audio）或该端口不允许多条输入');
    return;
  }
  edges.value.push({
    id: `e_${Math.random().toString(36).slice(2, 8)}`,
    source: conn.source,
    target: conn.target,
    sourceHandle: conn.sourceHandle!,
    targetHandle: conn.targetHandle!,
    animated: true,
    style: { stroke: '#5b8cff', strokeWidth: 2 },
  });
}

// ---------- 保存 / 校验 / 执行 ----------

function serialize(): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  return {
    nodes: nodes.value.map((n) => ({
      id: n.id,
      node_type: n.data.node_type,
      label: n.data.label,
      position: { x: n.position.x, y: n.position.y },
      config: n.data.config ?? {},
    })),
    edges: edges.value.map((e) => ({
      id: e.id,
      source: e.source,
      source_port: e.sourceHandle ?? '',
      target: e.target,
      target_port: e.targetHandle ?? '',
    })),
  };
}

async function saveGraph() {
  if (!currentGraph.value) return;
  saving.value = true;
  try {
    await api.put(`/workflow-graphs/${currentGraph.value.id}`, {
      graph_json: { ...serialize(), viewport: currentGraph.value.graph_json.viewport },
      name: currentGraph.value.name,
    });
    ElMessage.success('画布已保存（快照版本 +1）');
    await loadGraphs();
  } finally {
    saving.value = false;
  }
}

async function validate() {
  if (!currentGraph.value) return;
  await api.put(`/workflow-graphs/${currentGraph.value.id}`, { graph_json: { ...serialize() } });
  const r = await api.post<{ valid: boolean; errors: Array<{ code: string; message: string; node_id?: string }> }>(`/workflow-graphs/${currentGraph.value.id}/validate`);
  validationErrors.value = r.errors;
  if (r.valid) ElMessage.success('校验通过：端口/必填/无环依赖');
  else ElMessage.error(`校验失败：${r.errors.length} 个问题`);
}

async function execute() {
  if (!currentGraph.value) return;
  executing.value = true;
  try {
    await api.put(`/workflow-graphs/${currentGraph.value.id}`, { graph_json: { ...serialize() } });
    const v = await api.post<{ valid: boolean; errors: Array<{ code: string; message: string; node_id?: string }> }>(`/workflow-graphs/${currentGraph.value.id}/validate`);
    if (!v.valid) {
      validationErrors.value = v.errors;
      ElMessage.error('图校验失败，无法执行');
      return;
    }
    const r = await api.post<{ task_id: string }>(`/workflow-graphs/${currentGraph.value.id}/execute`);
    execTask.value = await api.get<GenerationTask>(`/tasks/${r.task_id}`);
    ElMessage.info('DAG 执行已启动');
    const timer = setInterval(async () => {
      if (!currentGraph.value) {
        clearInterval(timer);
        return;
      }
      const t = await api.get<GenerationTask>(`/tasks/${r.task_id}`);
      execTask.value = t;
      if (['Succeeded', 'Failed', 'Cancelled'].includes(t.status)) {
        clearInterval(timer);
        executing.value = false;
        if (t.status === 'Succeeded') ElMessage.success(`执行完成：新执行 ${t.result?.executed} 个节点，缓存命中 ${t.result?.cached} 个`);
        else ElMessage.error(t.error?.message ?? '执行失败');
        await openGraph(currentGraph.value.id);
      }
    }, 2000);
  } catch (e) {
    ElMessage.error((e as Error).message);
    executing.value = false;
  } finally {
    // 注意：轮询器负责关闭 executing
  }
}

function entityOptions(entity?: string): Array<{ label: string; value: string }> {  switch (entity) {
    case 'character': return characters.value.map((c) => ({ label: c.name, value: c.id }));
    case 'scene': return scenes.value.map((s) => ({ label: s.name, value: s.id }));
    case 'asset': return assets.value.map((a) => ({ label: a.name, value: a.id }));
    case 'media': return Object.values(mediaMap.value).map((m) => ({ label: m.filename, value: m.id }));
    case 'shot': return shots.value.map((s) => ({ label: `${s.order_no}. ${s.title ?? '镜头'}（${s.duration}s）`, value: s.id }));
    default: return [];
  }
}

function resultMedias(result?: { media_ids: string[] }): MediaAsset[] {
  return (result?.media_ids ?? []).map((id) => mediaMap.value[id]).filter(Boolean);
}

function onNodeClick(p: { node: { id: string } }): void {
  selectedNodeId.value = p.node.id;
}

function openSelectedGraph(g: WorkflowGraph): void {
  void openGraph(g.id);
}

function cfgValue(key: string): any {
  return selectedNode.value?.data.config?.[key];
}

function setCfg(key: string, v: unknown): void {
  if (selectedNode.value) selectedNode.value.data.config[key] = v;
}

function setCfgFor(key: string): (v: unknown) => void {
  return (v: unknown) => setCfg(key, v);
}

onMounted(async () => {
  if (!projectStore.loaded) await projectStore.load();
  await loadAll();
});
watch(projectId, () => {
  currentGraph.value = null;
  void loadShots();
  void loadGraphs();
});
</script>

<template>
  <div style="display: flex; height: calc(100vh - 52px)">
    <!-- 左：节点面板 -->
    <div style="width: 210px; border-right: 1px solid var(--wb-border); background: var(--wb-panel); padding: 12px; overflow-y: auto; flex-shrink: 0">
      <div style="margin-bottom: 10px">
        <el-select :model-value="projectId" size="small" style="width: 100%" filterable @update:model-value="projectStore.switchTo(String($event))">
          <el-option v-for="p in projects" :key="p.id" :label="p.name" :value="p.id" :disabled="p.status !== 'active'" />
        </el-select>
        <el-select :model-value="currentGraph" size="small" style="width: 100%; margin-top: 8px" value-key="id" placeholder="选择画布" @update:model-value="openSelectedGraph">
          <el-option v-for="g in graphs" :key="g.id" :label="g.name" :value="g" />
        </el-select>
        <el-button size="small" style="width: 100%; margin-top: 8px" @click="createGraph">新建画布</el-button>
      </div>
      <div v-for="cat in ['input', 'gen', 'proc', 'control']" :key="cat" style="margin-bottom: 12px">
        <div style="font-size: 11px; color: var(--wb-text-dim); margin-bottom: 6px; text-transform: uppercase">{{ { input: '输入', gen: '生成', proc: '处理', control: '控制' }[cat] }}</div>
        <div
          v-for="d in nodeDefs.filter((x) => x.category === cat)"
          :key="d.type"
          style="padding: 7px 10px; border: 1px solid var(--wb-border); border-left: 3px solid; border-radius: 6px; margin-bottom: 5px; cursor: pointer; font-size: 12px"
          :style="{ borderLeftColor: CATEGORY_COLORS[d.category] }"
          :title="d.desc ?? d.label"
          @click="addNode(d)"
        >
          {{ d.label }}
        </div>
      </div>
    </div>

    <!-- 中：画布 -->
    <div style="flex: 1; position: relative; min-width: 0">
      <VueFlow v-model:nodes="nodes" v-model:edges="edges" :is-valid-connection="isValidConnection" fit-view-on-init
        style="width: 100%; height: 100%" :default-viewport="{ zoom: 0.85 }"
        @node-click="onNodeClick"
        @pane-click="selectedNodeId = null"
        @connect="onConnect">
        <Background pattern-color="#2c3442" :gap="18" />
        <Controls />
        <MiniMap pannable zoomable />

        <template #node-wb="nodeProps">
          <div
            class="wb-node"
            :style="{ borderLeftColor: CATEGORY_COLORS[defOf(nodeProps.data.node_type)?.category ?? 'gen'], outline: selectedNodeId === nodeProps.id ? '2px solid #5b8cff' : 'none' }"
            @click.stop="selectedNodeId = nodeProps.id"
          >
            <div class="wb-node-title">
              <span>{{ nodeProps.data.label ?? defOf(nodeProps.data.node_type)?.label ?? nodeProps.data.node_type }}</span>
              <el-icon style="cursor: pointer" @click.stop="removeNode(nodeProps.id)"><Close /></el-icon>
            </div>
            <!-- 输入端口 -->
            <div v-if="defOf(nodeProps.data.node_type)?.inputs.length" class="wb-ports">
              <div v-for="p in defOf(nodeProps.data.node_type)!.inputs" :key="p.name" class="wb-port-row">
                <Handle type="target" :position="Position.Left" :id="p.name" class="wb-handle" :class="'t-' + p.type" />
                <span class="wb-port-label">{{ p.name }}<i v-if="p.required" style="color: #e08080">*</i></span>
              </div>
            </div>
            <!-- 配置摘要 -->
            <div class="wb-node-config">
              <template v-if="defOf(nodeProps.data.node_type)">
                <div v-for="c in defOf(nodeProps.data.node_type)!.configSchema.slice(0, 2)" :key="c.key" class="wb-cfg-line">
                  <span style="color: var(--wb-text-dim)">{{ c.label }}:</span>
                  <span v-if="c.entity && nodeProps.data.config[c.key]">{{ entityOptions(c.entity).find((o) => o.value === nodeProps.data.config[c.key])?.label ?? nodeProps.data.config[c.key] }}</span>
                  <span v-else>{{ String(nodeProps.data.config[c.key] ?? '').slice(0, 26) || '—' }}</span>
                </div>
              </template>
              <!-- 执行结果 -->
              <div v-if="currentGraph?.last_execution?.node_results?.[nodeProps.id]" class="wb-node-result">
                <MediaPreview
                  v-for="m in resultMedias(currentGraph.last_execution.node_results[nodeProps.id])"
                  :key="m.id" :storage-uri="m.storage_uri" :media-type="m.media_type" height="56px" />
                <div v-if="currentGraph.last_execution.node_results[nodeProps.id].from_cache" style="font-size: 10px; color: #67c23a">缓存命中</div>
                <div v-if="currentGraph.last_execution.node_results[nodeProps.id].text" style="font-size: 10px; color: var(--wb-text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 170px">
                  {{ currentGraph.last_execution.node_results[nodeProps.id].text }}
                </div>
              </div>
            </div>
            <!-- 输出端口 -->
            <div v-if="defOf(nodeProps.data.node_type)?.outputs.length" class="wb-ports" style="align-items: flex-end">
              <div v-for="p in defOf(nodeProps.data.node_type)!.outputs" :key="p.name" class="wb-port-row" style="justify-content: flex-end">
                <span class="wb-port-label">{{ p.name }}</span>
                <Handle type="source" :position="Position.Right" :id="p.name" class="wb-handle" :class="'s-' + p.type" />
              </div>
            </div>
          </div>
        </template>
      </VueFlow>

      <!-- 顶部操作条 -->
      <div style="position: absolute; top: 10px; left: 10px; display: flex; gap: 8px; z-index: 5">
        <el-button size="small" :loading="saving" @click="saveGraph">保存</el-button>
        <el-button size="small" type="primary" @click="validate">校验 DAG</el-button>
        <el-button size="small" type="success" :loading="executing" @click="execute">执行工作流</el-button>
        <span v-if="execTask" style="align-self: center; font-size: 12px; color: var(--wb-text-dim)">
          {{ execTask.status }} {{ execTask.progress }}% {{ execTask.stage ?? '' }}
        </span>
      </div>
      <!-- 校验错误 -->
      <el-alert v-if="validationErrors.length" type="error" style="position: absolute; bottom: 10px; left: 10px; right: 220px; z-index: 5" :closable="true"
        :title="`校验失败 ${validationErrors.length} 项`"
        @close="validationErrors = []">
        <div v-for="(e, i) in validationErrors" :key="i" style="font-size: 12px">· {{ e.message }}</div>
      </el-alert>
    </div>

    <!-- 右：节点配置 -->
    <div style="width: 280px; border-left: 1px solid var(--wb-border); background: var(--wb-panel); padding: 12px; overflow-y: auto; flex-shrink: 0">
      <template v-if="selectedNode && selectedNodeDef">
        <h3 style="margin: 0 0 10px; font-size: 14px">{{ selectedNodeDef.label }}</h3>
        <div style="font-size: 11px; color: var(--wb-text-dim); margin-bottom: 10px">{{ selectedNodeDef.desc ?? selectedNodeDef.type }}</div>
        <el-form size="small" label-position="top">
          <el-form-item label="节点名"><el-input v-model="selectedNode.data.label" /></el-form-item>
          <el-form-item v-for="c in selectedNodeDef.configSchema" :key="c.key" :label="c.label">
            <el-select v-if="c.widget === 'entity'" :model-value="cfgValue(c.key)" filterable allow-create style="width: 100%" @update:model-value="setCfgFor(c.key)">
              <el-option v-for="o in entityOptions(c.entity)" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
            <el-select v-else-if="c.widget === 'select'" :model-value="cfgValue(c.key)" style="width: 100%" @update:model-value="setCfgFor(c.key)">
              <el-option v-for="o in c.options ?? []" :key="o" :label="o" :value="o" />
            </el-select>
            <el-input-number v-else-if="c.widget === 'number'" :model-value="Number(cfgValue(c.key) ?? 0)" style="width: 100%" @update:model-value="setCfgFor(c.key)" />
            <el-input v-else-if="c.widget === 'textarea'" :model-value="String(cfgValue(c.key) ?? '')" type="textarea" :rows="3" @update:model-value="setCfgFor(c.key)" />
            <el-input v-else :model-value="String(cfgValue(c.key) ?? '')" @update:model-value="setCfgFor(c.key)" />
          </el-form-item>
        </el-form>
        <el-divider content-position="left">端口</el-divider>
        <div style="font-size: 12px">
          <div v-for="p in selectedNodeDef.inputs" :key="p.name">入 · {{ p.name }} <el-tag size="small" effect="plain">{{ p.type }}</el-tag> <span v-if="p.multi" style="color: var(--wb-text-dim)">多条</span></div>
          <div v-for="p in selectedNodeDef.outputs" :key="p.name">出 · {{ p.name }} <el-tag size="small" effect="plain">{{ p.type }}</el-tag></div>
        </div>
      </template>
      <div v-else style="color: var(--wb-text-dim); font-size: 12px">点击节点编辑配置；从左侧面板点击添加新节点；拖动端口连线（类型不匹配会拒绝）。</div>
    </div>
  </div>
</template>

<style>
.wb-node {
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  border-left: 3px solid #ed8936;
  border-radius: 8px;
  min-width: 190px;
  font-size: 12px;
  color: var(--wb-text);
}
.wb-node-title {
  display: flex; justify-content: space-between; align-items: center;
  padding: 6px 10px; font-weight: 600; border-bottom: 1px solid var(--wb-border);
}
.wb-ports { padding: 4px 0; }
.wb-port-row { display: flex; align-items: center; padding: 1px 10px; position: relative; min-height: 18px; }
.wb-port-label { font-size: 11px; color: var(--wb-text-dim); }
.wb-handle { width: 9px !important; height: 9px !important; background: #5b8cff !important; border: 2px solid var(--wb-bg) !important; }
.wb-handle.t-text, .wb-handle.s-text { background: #7f9cf5 !important; }
.wb-handle.t-image, .wb-handle.s-image { background: #9f7aea !important; }
.wb-handle.t-video, .wb-handle.s-video { background: #ed8936 !important; }
.wb-handle.t-audio, .wb-handle.s-audio { background: #38b2ac !important; }
.wb-handle.t-character, .wb-handle.s-character { background: #c88ab4 !important; }
.wb-handle.t-scene, .wb-handle.s-scene { background: #a4a4c8 !important; }
.wb-handle.t-asset, .wb-handle.s-asset { background: #c8c08a !important; }
.wb-handle.t-model, .wb-handle.s-model { background: #d69fd6 !important; }
.wb-node-config { padding: 4px 10px 8px; }
.wb-cfg-line { font-size: 11px; margin-bottom: 2px; }
.wb-node-result { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px; }
.vue-flow__controls { z-index: 4; }
.vue-flow__minimap { z-index: 4; }
</style>
