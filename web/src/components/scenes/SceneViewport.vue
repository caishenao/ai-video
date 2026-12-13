<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import type { CameraPreset, SceneGraph, SceneObject } from '@/api/types';
import { addStudioLights, buildSceneObject, disposeObject, sceneBackground } from './sceneThree';

const props = defineProps<{
  graph: SceneGraph;
  selectedId: string | null;
  mode: 'translate' | 'rotate' | 'scale';
  locked: boolean;
}>();
const emit = defineEmits<{
  select: [id: string | null];
  transform: [id: string, transform: Pick<SceneObject, 'position' | 'rotation' | 'size'>];
}>();

const host = ref<HTMLDivElement>();
const unavailable = ref(false);
const world = new THREE.Scene();
const contents = new THREE.Group();
const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 2000);
const focus = new THREE.Vector3();
const raycaster = new THREE.Raycaster();
let renderer: THREE.WebGLRenderer | undefined;
let orbit: OrbitControls | undefined;
let transform: TransformControls | undefined;
let outline: THREE.BoxHelper | undefined;
let observer: ResizeObserver | undefined;
let animation = 0;
let start: { x: number; y: number; pointer: number } | undefined;

function setView(preset: CameraPreset) {
  if (!orbit) return;
  camera.fov = preset.fov;
  camera.position.fromArray(preset.position);
  orbit.target.fromArray(preset.target);
  camera.updateProjectionMatrix();
  orbit.update();
}

function frameScene() {
  if (!orbit) return;
  const bounds = new THREE.Box3().setFromObject(contents);
  const sphere = bounds.isEmpty() ? new THREE.Sphere(focus.set(0, 0, 0), 4) : bounds.getBoundingSphere(new THREE.Sphere());
  camera.fov = 48;
  const verticalAngle = THREE.MathUtils.degToRad(camera.fov / 2);
  const horizontalAngle = Math.atan(Math.tan(verticalAngle) * camera.aspect);
  const distance = Math.max(2, sphere.radius) / Math.sin(Math.min(verticalAngle, horizontalAngle));
  orbit.target.copy(sphere.center);
  camera.position.set(1, 0.72, 1.23).normalize().multiplyScalar(distance * 1.08).add(sphere.center);
  camera.updateProjectionMatrix();
  orbit.update();
}

function captureView() {
  if (!renderer || !orbit) throw new Error('3D 视口尚未就绪');
  const helper = transform?.getHelper();
  const helperVisible = helper?.visible;
  const outlineVisible = outline?.visible;
  if (helper) helper.visible = false;
  if (outline) outline.visible = false;

  try {
    renderer.render(world, camera);
    const source = renderer.domElement;
    const scale = Math.min(1, 1280 / Math.max(source.width, source.height));
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const image = document.createElement('canvas');
    image.width = width;
    image.height = height;
    const context = image.getContext('2d');
    if (!context) throw new Error('无法读取 3D 视口图像');
    context.drawImage(source, 0, 0, width, height);

    return {
      imageDataUrl: image.toDataURL('image/png'),
      width,
      height,
      camera: {
        id: 'current_view',
        name: '当前视角',
        position: camera.position.toArray() as CameraPreset['position'],
        target: orbit.target.toArray() as CameraPreset['target'],
        fov: camera.fov,
      },
    };
  } finally {
    if (helper && helperVisible !== undefined) helper.visible = helperVisible;
    if (outline && outlineVisible !== undefined) outline.visible = outlineVisible;
  }
}

function selectObject() {
  outline?.removeFromParent();
  const target = contents.children.find((object) => object.userData.sceneId === props.selectedId);
  transform?.detach();
  if (!target || !outline) return;
  outline.setFromObject(target);
  world.add(outline);
  if (!props.locked) transform?.attach(target);
}

function rebuild() {
  if (!renderer) return;
  transform?.detach();
  for (const child of [...contents.children]) disposeObject(child);
  world.background = sceneBackground(props.graph);
  for (const object of props.graph.objects) contents.add(buildSceneObject(object));
  selectObject();
}

function onPointerDown(event: PointerEvent) {
  start = event.isPrimary && event.button === 0 && !transform?.dragging
    ? { x: event.clientX, y: event.clientY, pointer: event.pointerId }
    : undefined;
}

function onPointerMove(event: PointerEvent) {
  if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) > 5) start = undefined;
}

function onPointerUp(event: PointerEvent) {
  const click = start;
  start = undefined;
  if (!click || click.pointer !== event.pointerId || props.locked || !renderer) return;
  if (Math.hypot(click.x - event.clientX, click.y - event.clientY) > 5) return;
  const rect = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(
    (event.clientX - rect.left) / rect.width * 2 - 1,
    1 - (event.clientY - rect.top) / rect.height * 2,
  ), camera);
  let hit = raycaster.intersectObjects(contents.children, true)[0]?.object;
  while (hit?.parent && hit.parent !== contents) hit = hit.parent;
  emit('select', hit?.userData.sceneId ?? null);
}

function onPointerCancel() { start = undefined; }

function commitTransform() {
  const object = transform?.object;
  const original = props.graph.objects.find((o) => o.id === object?.userData.sceneId);
  if (!object || !original || props.locked) return;
  const position = object.position.toArray().map((v) => THREE.MathUtils.clamp(v, -200, 200)) as SceneObject['position'];
  const rotation: SceneObject['rotation'] = [object.rotation.x, object.rotation.y, object.rotation.z];
  const size = object.scale.toArray().map((v) => THREE.MathUtils.clamp(v, 0.001, 200)) as SceneObject['size'];
  const changed = position.some((v, i) => v !== original.position[i])
    || rotation.some((v, i) => v !== original.rotation[i]) || size.some((v, i) => v !== original.size[i]);
  if (changed) emit('transform', original.id, { position, rotation, size });
}

onMounted(() => {
  if (!host.value) return;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  } catch {
    unavailable.value = true;
    return;
  }
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const canvas = renderer.domElement;
  host.value.appendChild(canvas);
  world.add(contents);
  addStudioLights(world);
  outline = new THREE.BoxHelper(contents, 0xa1c5ff);
  orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  orbit.maxDistance = 1600;
  transform = new TransformControls(camera, canvas);
  transform.setMode(props.mode);
  transform.setSize(0.83);
  transform.addEventListener('dragging-changed', ({ value }) => { if (orbit) orbit.enabled = !value; });
  transform.addEventListener('objectChange', () => outline?.update());
  transform.addEventListener('mouseDown', () => { start = undefined; });
  transform.addEventListener('mouseUp', commitTransform);
  world.add(transform.getHelper());

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);

  function resize() {
    if (!host.value || !renderer) return;
    const { clientWidth, clientHeight } = host.value;
    if (!clientWidth || !clientHeight) return;
    renderer.setSize(clientWidth, clientHeight, false);
    camera.aspect = clientWidth / clientHeight;
    camera.updateProjectionMatrix();
  }
  observer = new ResizeObserver(resize);
  observer.observe(host.value);
  resize();
  rebuild();
  frameScene();

  function draw() {
    orbit?.update();
    renderer?.render(world, camera);
    animation = requestAnimationFrame(draw);
  }
  draw();
});

watch(() => props.graph, rebuild);
watch(() => [props.selectedId, props.locked], selectObject);
watch(() => props.mode, (mode) => transform?.setMode(mode));

onBeforeUnmount(() => {
  cancelAnimationFrame(animation);
  observer?.disconnect();
  orbit?.dispose();
  transform?.dispose();
  for (const child of [...contents.children]) disposeObject(child);
  if (outline) disposeObject(outline);
  renderer?.dispose();
  renderer?.domElement.remove();
});

defineExpose({ captureView, frameScene, setView });
</script>

<template>
  <div ref="host" class="scene-viewport" role="region" aria-label="3D 场景视口">
    <div v-if="unavailable" class="scene-viewport-error" role="status">当前浏览器无法启动 WebGL 3D 视口。</div>
  </div>
</template>

<style scoped>
.scene-viewport { position: absolute; inset: 0; background: #161b24; }
.scene-viewport :deep(canvas) { display: block; width: 100%; height: 100%; touch-action: none; }
.scene-viewport-error { position: absolute; inset: 0; display: grid; place-content: center; color: #dce4f5; }
</style>
