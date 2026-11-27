<script setup lang="ts">
/**
 * 白模编辑器（Three.js）
 * - Scene Graph JSON 为数据源（选择/变换 Gizmo/撤销重做/版本）
 * - 自然语言修改：LLM -> 结构化 Operation JSON -> 预览 -> 确认 -> 新版本
 * - 机位 + 视图渲染（Clay 结构图 + AI 风格化，SceneVersion/Camera 回链）
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { api } from '@/api/client';
import type { CameraPreset, SceneObject, SceneVersion } from '@/api/types';
import MediaLightbox from '@/components/MediaLightbox.vue';

const props = defineProps<{ sceneId: string }>();

const container = ref<HTMLDivElement>();
const objects = ref<SceneObject[]>([]);
const cameras = ref<CameraPreset[]>([]);
const versionInfo = ref<{ version: number; id: string; change_note?: string } | null>(null);
const versions = ref<SceneVersion[]>([]);
const selectedId = ref<string | null>(null);
const gizmoMode = ref<'translate' | 'rotate' | 'scale'>('translate');
const undoStack = ref<string[]>([]);
const redoStack = ref<string[]>([]);
const dirty = ref(false);
const saving = ref(false);

const addType = ref('furniture');
const ADD_TYPES = [
  { value: 'wall', label: '墙体', color: '#c4c9d0', size: [3, 2.8, 0.2] },
  { value: 'door', label: '门', color: '#8a7256', size: [1, 2.1, 0.12] },
  { value: 'window', label: '窗户', color: '#a8c8d8', size: [1.4, 1.2, 0.12] },
  { value: 'furniture', label: '家具', color: '#c2a878', size: [1, 0.75, 0.9] },
  { value: 'prop', label: '道具', color: '#d8b4b4', size: [0.6, 0.6, 0.6] },
  { value: 'light', label: '灯光', color: '#f0e0a0', size: [0.3, 1.6, 0.3] },
  { value: 'building', label: '建筑', color: '#b0b4bc', size: [6, 8, 6] },
  { value: 'stair', label: '楼梯', color: '#a09080', size: [1.2, 1.5, 2.4] },
];

// 自然语言编辑状态
const nlVisible = ref(false);
const nlInstruction = ref('');
const nlLoading = ref(false);
const nlResult = ref<null | { operations: Array<Record<string, unknown>>; changes: Array<{ op: string; summary: string }>; errors: string[]; note?: string }>(null);

// 渲染视图状态
const camDialog = ref(false);
const renderLoading = ref(false);
const renderImages = ref<Array<{ url: string; label: string }>>([]);
const zoomImage = ref<string>('');
const mediaMap = ref<Record<string, { storage_uri: string; media_type: string }>>({});

// three 实例
let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let cam: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let gizmo: TransformControls | null = null;
let helper: THREE.Object3D | null = null;
let grid: THREE.GridHelper | null = null;
const meshMap = new Map<string, THREE.Object3D>();
let resizeObserver: ResizeObserver | null = null;

// ---------- 数据 ----------

const selected = computed(() => objects.value.find((o) => o.id === selectedId.value) ?? null);

function graphOf(): SceneGraphLike {
  return { unit: 'meter', objects: objects.value, cameras: cameras.value };
}

type SceneGraphLike = { unit: 'meter'; objects: SceneObject[]; cameras: CameraPreset[] };

async function loadScene() {
  const res = await api.get<{ scene: { name: string }; versions: SceneVersion[]; active_version: SceneVersion }>(
    `/scenes/${props.sceneId}`,
  );
  versions.value = res.versions ?? [];
  const active = res.active_version ?? versions.value.at(-1);
  if (!active) return;
  versionInfo.value = { version: active.version, id: active.id, change_note: active.change_note };
  const graph = active.scene_graph_json;
  objects.value = graph?.objects ?? [];
  cameras.value = graph?.cameras ?? [];
  undoStack.value = [];
  redoStack.value = [];
  dirty.value = false;
  await nextTick();
  rebuildScene();
}

// ---------- Three.js 渲染 ----------

function initThree() {
  if (!container.value) return;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.setSize(container.value.clientWidth || 800, container.value.clientHeight || 500);
  container.value.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x12151c);
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  const dir = new THREE.DirectionalLight(0xffffff, 0.85);
  dir.position.set(6, 10, 8);
  scene.add(dir);

  cam = new THREE.PerspectiveCamera(55, 4 / 3, 0.1, 500);
  cam.position.set(8, 7, 10);

  controls = new OrbitControls(cam, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 1, 0);

  grid = new THREE.GridHelper(40, 40, 0x3a4351, 0x232833);
  scene.add(grid);

  helper = new THREE.Object3D();
  scene.add(helper);

  gizmo = new TransformControls(cam, renderer.domElement);
  gizmo.addEventListener('dragging-changed', (e) => {
    const ctrl = controls;
    if (ctrl) ctrl.enabled = !(e as unknown as { value: boolean }).value;
  });
  gizmo.addEventListener('objectChange', () => {
    const obj = gizmo?.object;
    if (!obj || !selected.value) return;
    const id = obj.userData['sceneId'] as string;
    const target = objects.value.find((o) => o.id === id);
    if (!target) return;
    target.position = [obj.position.x, obj.position.y, obj.position.z];
    target.rotation = [obj.rotation.x, obj.rotation.y, obj.rotation.z];
    if (gizmo?.mode === 'scale') {
      const s = obj.scale;
      target.size = [Math.abs(s.x), Math.abs(s.y), Math.abs(s.z)];
    }
    dirty.value = true;
  });
  const gizmoHelper = (gizmo as unknown as { getHelper?: () => THREE.Object3D }).getHelper?.();
  if (gizmoHelper) helper.add(gizmoHelper);
  helper.visible = false;

  resizeObserver = new ResizeObserver(() => resize());
  resizeObserver.observe(container.value);
  animate();
}

function resize() {
  if (!renderer || !cam || !container.value) return;
  const w = container.value.clientWidth || 800;
  const h = container.value.clientHeight || 500;
  renderer.setSize(w, h);
  cam.aspect = w / h;
  cam.updateProjectionMatrix();
}

function animate() {
  requestAnimationFrame(animate);
  controls?.update();
  renderer?.render(scene as THREE.Scene, cam as THREE.Camera);
}

/** 依据 Scene Graph 重建三维视图 */
function rebuildScene() {
  if (!scene) return;
  for (const [, obj] of meshMap) {
    scene.remove(obj);
  }
  meshMap.clear();
  for (const o of objects.value) {
    const mesh = buildMesh(o);
    mesh.userData['sceneId'] = o.id;
    scene.add(mesh);
    meshMap.set(o.id, mesh);
  }
  highlightSelected();
}

function buildMesh(o: SceneObject): THREE.Object3D {
  const color = new THREE.Color(o.material?.color ?? '#b0b4bc');
  let obj: THREE.Object3D;
  if (o.object_type === 'light') {
    obj = new THREE.PointLight(color.getHex(), 1.2, 12);
    obj.add(new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 12), new THREE.MeshBasicMaterial({ color })));
  } else if (o.object_type === 'camera') {
    obj = new THREE.Object3D();
    obj.add(new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.5, 12), new THREE.MeshBasicMaterial({ color: 0x8098b8 })));
  } else {
    const geo = new THREE.BoxGeometry(Math.max(0.05, o.size[0]), Math.max(0.05, o.size[1]), Math.max(0.05, o.size[2]));
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: o.material?.roughness ?? 0.8,
      metalness: o.material?.metalness ?? 0.05,
      transparent: (o.material?.opacity ?? 1) < 1,
      opacity: o.material?.opacity ?? 1,
    });
    obj = new THREE.Mesh(geo, mat);
  }
  obj.position.set(o.position[0], o.position[1], o.position[2]);
  obj.rotation.set(o.rotation[0], o.rotation[1], o.rotation[2]);
  return obj;
}

function highlightSelected() {
  for (const [id, obj] of meshMap) {
    const mesh = obj as THREE.Mesh;
    if (!mesh.material || !('color' in mesh.material)) continue;
    const o = objects.value.find((x) => x.id === id);
    if (!o) continue;
    const base = new THREE.Color(o.material?.color ?? '#b0b4bc');
    (mesh.material as THREE.MeshStandardMaterial).color.copy(id === selectedId.value ? base.clone().offsetHSL(0, 0.1, 0.18) : base);
    (mesh.material as THREE.MeshStandardMaterial).emissive?.setHex(id === selectedId.value ? 0x1b2c4d : 0x000000);
  }
  // Gizmo 绑定
  const target = selectedId.value ? meshMap.get(selectedId.value) : undefined;
  if (gizmo && helper) {
    if (target) {
      gizmo.attach(target);
      helper.visible = true;
      gizmo.setMode(gizmoMode.value);
    } else {
      gizmo.detach();
      helper.visible = false;
    }
  }
}

watch(selectedId, () => highlightSelected());
watch(gizmoMode, () => gizmo?.setMode(gizmoMode.value));

// ---------- 编辑操作 ----------

function snapshot(): string {
  return JSON.stringify({ objects: objects.value, cameras: cameras.value });
}

function pushUndo() {
  undoStack.value.push(snapshot());
  if (undoStack.value.length > 100) undoStack.value.shift();
  redoStack.value = [];
}

function restore(json: string) {
  const data = JSON.parse(json) as { objects: SceneObject[]; cameras: CameraPreset[] };
  objects.value = data.objects;
  cameras.value = data.cameras;
  rebuildScene();
}

function undo() {
  const prev = undoStack.value.pop();
  if (!prev) return;
  redoStack.value.push(snapshot());
  restore(prev);
  dirty.value = true;
}

function redo() {
  const next = redoStack.value.pop();
  if (!next) return;
  undoStack.value.push(snapshot());
  restore(next);
  dirty.value = true;
}

function addObject() {
  const def = ADD_TYPES.find((t) => t.value === addType.value) ?? ADD_TYPES[3];
  pushUndo();
  const id = `obj_${Math.random().toString(36).slice(2, 10)}`;
  objects.value = [
    ...objects.value,
    {
      id,
      name: `${def.label} ${objects.value.length + 1}`,
      object_type: def.value as SceneObject['object_type'],
      position: [0, def.size[1] / 2, 0],
      rotation: [0, 0, 0],
      size: [...def.size] as [number, number, number],
      material: { color: def.color },
    },
  ];
  selectedId.value = id;
  dirty.value = true;
  rebuildScene();
}

function removeSelected() {
  if (!selectedId.value) return;
  pushUndo();
  objects.value = objects.value.filter((o) => o.id !== selectedId.value);
  selectedId.value = null;
  dirty.value = true;
  rebuildScene();
}

function duplicateSelected() {
  const src = selected.value;
  if (!src) return;
  pushUndo();
  const id = `obj_${Math.random().toString(36).slice(2, 10)}`;
  const copy: SceneObject = {
    ...src,
    id,
    name: `${src.name} 副本`,
    position: [src.position[0] + 1, src.position[1], src.position[2]],
  };
  objects.value = [...objects.value, copy];
  selectedId.value = id;
  dirty.value = true;
  rebuildScene();
}

function updateSelectedField(field: 'position' | 'rotation' | 'size', index: number, value: number) {
  const o = selected.value;
  if (!o) return;
  pushUndo();
  const arr = [...(o[field] as [number, number, number])] as [number, number, number];
  arr[index] = value;
  objects.value = objects.value.map((x) => (x.id === o.id ? { ...x, [field]: arr } : x));
  dirty.value = true;
  rebuildScene();
}

// ---------- 保存版本 ----------

async function save() {
  saving.value = true;
  try {
    const res = await api.post<SceneVersion>(`/scenes/${props.sceneId}/versions`, {
      scene_graph_json: graphOf(),
      change_note: '编辑器保存',
    });
    versionInfo.value = { version: res.version, id: res.id, change_note: res.change_note };
    versions.value = await api.get<SceneVersion[]>(`/scenes/${props.sceneId}/versions`);
    dirty.value = false;
    ElMessage.success(`已保存版本 v${res.version}`);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    saving.value = false;
  }
}

async function switchVersion(id: string) {
  if (dirty.value) {
    const ok = await ElMessageBox.confirm('当前有未保存修改，切换版本将丢失。继续？', '确认', { type: 'warning' }).catch(() => false);
    if (!ok) return;
  }
  const v = versions.value.find((x) => x.id === id);
  if (!v) return;
  versionInfo.value = { version: v.version, id: v.id, change_note: v.change_note };
  objects.value = v.scene_graph_json?.objects ?? [];
  cameras.value = v.scene_graph_json?.cameras ?? [];
  dirty.value = false;
  rebuildScene();
}

// ---------- 自然语言编辑 ----------

async function previewOperations() {
  if (!nlInstruction.value.trim()) return;
  nlLoading.value = true;
  nlResult.value = null;
  try {
    const res = await api.post<{ async?: boolean; task_id?: string; preview?: unknown; operations?: Array<Record<string, unknown>> }>(
      `/scenes/${props.sceneId}/operations/preview`,
      { instruction: nlInstruction.value, version_id: versionInfo.value?.id },
    );
    if (res.async && res.task_id) {
      // 异步：轮询任务直到拿到 operations
      const task = await waitTask(res.task_id);
      const ops = (task.result as { operations?: Array<Record<string, unknown>> } | undefined)?.operations ?? [];
      nlResult.value = { operations: ops, changes: [], errors: [] };
    } else {
      nlResult.value = {
        operations: res.operations ?? [],
        changes: [],
        errors: [],
      };
    }
    if (!nlResult.value.operations.length) {
      ElMessage.warning('未能解析出可执行的场景操作');
    }
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    nlLoading.value = false;
  }
}

async function waitTask(taskId: string): Promise<{ result?: unknown; status?: string; error?: { message?: string } }> {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const t = await api.get<{ status: string; result?: unknown; error?: { message?: string } }>(`/tasks/${taskId}`);
    if (['Succeeded', 'Failed'].includes(t.status)) return t;
  }
  throw new Error('任务超时');
}

async function applyOperations() {
  if (!nlResult.value?.operations?.length) return;
  try {
    const res = await api.post<{ version: SceneVersion }>(`/scenes/${props.sceneId}/operations/apply`, {
      operations: nlResult.value.operations,
      change_note: `自然语言编辑：${nlInstruction.value.slice(0, 30)}`,
      base_version_id: versionInfo.value?.id,
    });
    ElMessage.success(`已应用 ${res.version ? res.version.version : ''} 个操作，生成新版本`);
    nlVisible.value = false;
    nlInstruction.value = '';
    nlResult.value = null;
    await loadScene();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

// ---------- 视图渲染 ----------

function openRender() {
  camDialog.value = true;
  renderImages.value = [];
}

function alignCamera(c: CameraPreset) {
  if (!cam || !controls) return;
  cam.position.set(c.position[0], c.position[1], c.position[2]);
  controls.target.set(c.target[0], c.target[1], c.target[2]);
  controls.update();
}

async function renderView(c: CameraPreset, stylize: boolean) {
  renderLoading.value = true;
  try {
    const res = await api.post<{ task_id: string }>(`/scenes/${props.sceneId}/render_view`, {
      camera_id: c.id,
      version_id: versionInfo.value?.id,
      stylize,
      width: 960,
      height: 540,
    });
    const task = await waitTask(res.task_id);
    const ids = (task.result as { output_media_ids?: string[] } | undefined)?.output_media_ids ?? [];
    for (const id of ids) {
      const m = await api.get<{ storage_uri: string; media_type: string }>(`/media/${id}`);
      mediaMap.value = { ...mediaMap.value, [id]: m };
      renderImages.value = [
        ...renderImages.value,
        { url: `/media/${m.storage_uri.replace(/^media\//, '')}`, label: stylize ? `${c.name} · AI 风格化` : `${c.name} · Clay` },
      ];
    }
    if (!ids.length) ElMessage.warning('渲染未产出媒体');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    renderLoading.value = false;
  }
}

// ---------- 生命周期 ----------

onMounted(async () => {
  initThree();
  await loadScene();
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  controls?.dispose();
  gizmo?.dispose();
  renderer?.dispose();
  renderer?.domElement?.remove();
});

watch(() => props.sceneId, () => { void loadScene(); });
</script>

<template>
  <div style="display: flex; height: 100%; min-height: 420px">
    <!-- 左：对象与属性 -->
    <div style="width: 268px; border-right: 1px solid var(--wb-border); background: var(--wb-panel); padding: 12px; overflow-y: auto; flex-shrink: 0">
      <h3 style="margin: 0 0 8px; font-size: 14px">场景对象（{{ objects.length }}）</h3>

      <div style="display: flex; gap: 6px; margin-bottom: 8px">
        <el-select v-model="addType" size="small" style="width: 96px">
          <el-option v-for="t in ADD_TYPES" :key="t.value" :label="t.label" :value="t.value" />
        </el-select>
        <el-button size="small" type="primary" @click="addObject">添加</el-button>
      </div>

      <div style="display: flex; gap: 6px; margin-bottom: 8px; flex-wrap: wrap">
        <el-button-group size="small">
          <el-button :type="gizmoMode === 'translate' ? 'primary' : ''" @click="gizmoMode = 'translate'">移动</el-button>
          <el-button :type="gizmoMode === 'rotate' ? 'primary' : ''" @click="gizmoMode = 'rotate'">旋转</el-button>
          <el-button :type="gizmoMode === 'scale' ? 'primary' : ''" @click="gizmoMode = 'scale'">缩放</el-button>
        </el-button-group>
        <el-button size="small" @click="undo" :disabled="!undoStack.length">撤销</el-button>
        <el-button size="small" @click="redo" :disabled="!redoStack.length">重做</el-button>
        <el-button size="small" @click="duplicateSelected" :disabled="!selected">复制</el-button>
        <el-button size="small" type="danger" @click="removeSelected" :disabled="!selected">删除</el-button>
      </div>

      <el-button size="small" type="success" style="width: 100%; margin-bottom: 10px" :loading="saving" @click="save">
        保存为新版本{{ versionInfo ? `（当前 v${versionInfo.version}）` : '' }}
      </el-button>

      <div style="max-height: 190px; overflow-y: auto; border: 1px solid var(--wb-border); border-radius: 6px; margin-bottom: 10px">
        <div
          v-for="o in objects"
          :key="o.id"
          style="padding: 5px 8px; cursor: pointer; font-size: 12px; border-bottom: 1px solid var(--wb-border)"
          :style="o.id === selectedId ? 'background: rgba(91,140,255,.16)' : ''"
          @click="selectedId = o.id">
          {{ o.name }}
          <span style="color: var(--wb-text-faint); font-size: 10px; margin-left: 4px">{{ o.object_type }}</span>
        </div>
        <div v-if="!objects.length" style="padding: 8px; font-size: 12px; color: var(--wb-text-faint)">暂无对象</div>
      </div>

      <template v-if="selected">
        <el-divider content-position="left">属性</el-divider>
        <div style="font-size: 11px; color: var(--wb-text-dim); margin-bottom: 4px">位置（米）</div>
        <div style="display: flex; gap: 4px; margin-bottom: 8px">
          <el-input-number v-for="(v, i) in (selected.position as number[])" :key="'p' + i" :model-value="v" size="small"
            :step="0.1" style="width: 74px" @change="(nv: number) => updateSelectedField('position', i, nv)" />
        </div>
        <div style="font-size: 11px; color: var(--wb-text-dim); margin-bottom: 4px">尺寸（米）</div>
        <div style="display: flex; gap: 4px; margin-bottom: 8px">
          <el-input-number v-for="(v, i) in (selected.size as number[])" :key="'s' + i" :model-value="v" size="small"
            :step="0.1" style="width: 74px" @change="(nv: number) => updateSelectedField('size', i, nv)" />
        </div>
        <div style="font-size: 11px; color: var(--wb-text-dim); margin-bottom: 4px">旋转（弧度）</div>
        <div style="display: flex; gap: 4px">
          <el-input-number v-for="(v, i) in (selected.rotation as number[])" :key="'r' + i" :model-value="v" size="small"
            :step="0.1" style="width: 74px" @change="(nv: number) => updateSelectedField('rotation', i, nv)" />
        </div>
      </template>

      <el-divider content-position="left">版本</el-divider>
      <div style="max-height: 150px; overflow-y: auto; font-size: 12px">
        <div v-for="v in [...versions].reverse()" :key="v.id"
          style="padding: 4px 6px; cursor: pointer; border-radius: 4px"
          :style="v.id === versionInfo?.id ? 'background: rgba(91,140,255,.16)' : ''"
          @click="switchVersion(v.id)">
          v{{ v.version }} · {{ v.change_note ?? '—' }}
          <span style="color: var(--wb-text-faint); font-size: 10px"> {{ new Date(v.created_at).toLocaleTimeString('zh-CN') }}</span>
        </div>
      </div>
    </div>

    <!-- 中：3D 视口 -->
    <div ref="container" style="flex: 1; position: relative; min-width: 0">
      <div style="position: absolute; top: 8px; left: 8px; z-index: 3; display: flex; gap: 6px">
        <el-tag v-if="dirty" size="small" type="warning">未保存</el-tag>
        <el-tag v-else-if="versionInfo" size="small" type="success">v{{ versionInfo.version }}</el-tag>
      </div>
      <div style="position: absolute; top: 8px; right: 8px; z-index: 3; display: flex; gap: 6px">
        <el-button size="small" @click="nlVisible = true">自然语言编辑</el-button>
        <el-button size="small" type="primary" @click="openRender">渲染视图</el-button>
      </div>
    </div>

    <!-- 自然语言编辑 -->
    <el-dialog v-model="nlVisible" title="自然语言修改白模" width="560">
      <el-input v-model="nlInstruction" type="textarea" :rows="3"
        placeholder="例如：添加一把椅子，把大窗向左移动 0.5 米" />
      <el-button size="small" type="primary" style="margin-top: 8px" :loading="nlLoading" @click="previewOperations">
        解析并预览
      </el-button>
      <div v-if="nlResult" style="margin-top: 12px">
        <el-alert v-if="nlResult.errors?.length" type="error" :closable="false" :title="nlResult.errors.join('；')" />
        <div style="font-size: 12px; margin-bottom: 6px">解析到 {{ nlResult.operations?.length ?? 0 }} 个操作：</div>
        <pre style="font-size: 11px; background: var(--wb-panel-2); padding: 8px; border-radius: 6px; max-height: 200px; overflow: auto">{{ JSON.stringify(nlResult.operations, null, 1) }}</pre>
        <el-button size="small" type="success" style="margin-top: 8px" @click="applyOperations">确认应用</el-button>
      </div>
    </el-dialog>

    <!-- 视图渲染 -->
    <el-dialog v-model="camDialog" title="机位视图渲染（场景版本 + Camera）" width="760" @opened="openRender">
      <div v-for="c in cameras" :key="c.id" style="display: flex; align-items: center; gap: 8px; margin-bottom: 10px">
        <span style="flex: 1; font-size: 13px">{{ c.name }}</span>
        <el-button size="small" @click="alignCamera(c)">预览机位</el-button>
        <el-button size="small" type="primary" :loading="renderLoading" @click="renderView(c, false)">Clay 渲染</el-button>
        <el-button size="small" type="success" :loading="renderLoading" @click="renderView(c, true)">Clay + AI 风格化</el-button>
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px">
        <div v-for="(img, i) in renderImages" :key="i">
          <img
            :src="img.url"
            style="max-width: 320px; border-radius: 8px; border: 1px solid var(--wb-border); cursor: zoom-in"
            title="点击放大"
            @click="zoomImage = img.url" />
          <div style="font-size: 11px; color: var(--wb-text-dim); text-align: center">{{ img.label }}</div>
        </div>
      </div>
    </el-dialog>

    <MediaLightbox :visible="!!zoomImage" :src="zoomImage" media-type="image" title="场景视图" @close="zoomImage = ''" />
  </div>
</template>
