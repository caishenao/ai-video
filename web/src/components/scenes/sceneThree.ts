import * as THREE from 'three';
import type { SceneGraph, SceneObject } from '@/api/types';

const BACKGROUND = '#161b24';
const GEOMETRIES = {
  box: ['BoxGeometry', [1, 1, 1]],
  sphere: ['SphereGeometry', [0.5, 24, 16]],
  cylinder: ['CylinderGeometry', [0.5, 0.5, 1, 24]],
  cone: ['ConeGeometry', [0.5, 1, 24]],
} as const;

const HEMISPHERE_ARGS = [0xe2ecff, 0x526176, 1.55] as const;
const KEY_ARGS = [0xffefdb, 2.4] as const;
const KEY_POSITION = [8, 16, 10] as const;

function materialOptions(object: SceneObject) {
  const { color = '#b0b4bc', opacity = 1, roughness = 0.76, metalness = 0.05 } = object.material ?? {};
  return { color, opacity, roughness, metalness, transparent: opacity < 1 };
}

function geometryFor(object: SceneObject) {
  const key = object.geometry ?? (object.object_type === 'camera' ? 'cone' : 'box');
  return Object.hasOwn(GEOMETRIES, key) ? GEOMETRIES[key] : GEOMETRIES.box;
}

export function buildSceneObject(object: SceneObject): THREE.Object3D {
  const root = new THREE.Group();
  const material = materialOptions(object);
  root.name = object.name;
  root.userData.sceneId = object.id;
  root.position.fromArray(object.position);
  root.rotation.set(...object.rotation);
  root.scale.fromArray(object.size);

  let child: THREE.Object3D;
  if (object.object_type === 'light') {
    const light = new THREE.PointLight(material.color, object.intensity ?? 1.2, 12);
    const marker = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 12), new THREE.MeshBasicMaterial({ color: material.color }));
    marker.scale.set(...object.size.map((axis) => 1 / Math.max(0.001, axis)) as SceneObject['size']);
    light.add(marker);
    child = light;
  } else {
    const [type, args] = geometryFor(object);
    // The constructors accept different tuples. Geometry arguments come from the fixed table above.
    const geometry = Reflect.construct(THREE[type], args) as THREE.BufferGeometry;
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial(material));
    mesh.castShadow = object.object_type !== 'floor' && material.opacity === 1;
    mesh.receiveShadow = true;
    child = mesh;
  }
  root.add(child);
  return root;
}

export function addStudioLights(scene: THREE.Scene) {
  const hemisphere = new THREE.HemisphereLight(...HEMISPHERE_ARGS);
  const key = new THREE.DirectionalLight(...KEY_ARGS);
  key.position.set(...KEY_POSITION);
  scene.add(hemisphere, key);
  return key;
}

export function sceneBackground(graph: Pick<SceneGraph, 'background'>): THREE.Color {
  return new THREE.Color(graph.background ?? BACKGROUND);
}

/** Compile the current scene data into a Three.js module for copying or downloading. */
export function sceneSource(graph: SceneGraph): string {
  const objectCode = graph.objects.map((object) => {
    const material = materialOptions(object);
    const [type, args] = geometryFor(object);
    const isLight = object.object_type === 'light';
    const instantiation = isLight
      ? `new THREE.PointLight(${JSON.stringify(material.color)}, ${JSON.stringify(object.intensity ?? 1.2)}, 12)`
      : `new THREE.Mesh(new THREE.${type}(${args.join(', ')}), new THREE.MeshStandardMaterial(${JSON.stringify(material)}))`;
    return [
      '  {',
      `    const object = ${instantiation};`,
      `    object.name = ${JSON.stringify(object.name)};`,
      `    object.position.set(${object.position.map((value) => JSON.stringify(value)).join(', ')});`,
      `    object.rotation.set(${object.rotation.map((value) => JSON.stringify(value)).join(', ')});`,
      ...(isLight ? [] : [`    object.scale.set(${object.size.map((value) => JSON.stringify(value)).join(', ')});`]),
      '    scene.add(object);',
      '  }',
    ].join('\n');
  });
  return [
    "import * as THREE from 'three';",
    '',
    'export function createScene() {',
    '  const scene = new THREE.Scene();',
    `  scene.background = new THREE.Color(${JSON.stringify(graph.background ?? BACKGROUND)});`,
    `  scene.add(new THREE.HemisphereLight(${HEMISPHERE_ARGS.join(', ')}));`,
    `  const key = new THREE.DirectionalLight(${KEY_ARGS.join(', ')});`,
    `  key.position.set(${KEY_POSITION.join(', ')});`,
    '  scene.add(key);',
    ...objectCode,
    `  const cameraPresets = ${JSON.stringify(graph.cameras)};`,
    '  const cameras = cameraPresets.map((preset) => {',
    '    const camera = new THREE.PerspectiveCamera(preset.fov, 1, 0.1, 2000);',
    '    camera.name = preset.name;',
    '    camera.position.set(...preset.position);',
    '    camera.lookAt(...preset.target);',
    '    return camera;',
    '  });',
    '  return { scene, cameras };',
    '}',
    '',
  ].join('\n');
}

export function disposeObject(root: THREE.Object3D) {
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) material?.dispose();
    if (object instanceof THREE.Light) object.dispose();
  });
  root.removeFromParent();
}
