/**
 * 场景操作服务：白名单 Operation API 的校验与应用。
 * LLM 只产出符合 Schema 的 Scene Operation JSON；服务端检查对象 ID、
 * 坐标边界、操作合法性后应用并生成新 SceneVersion。禁止任意脚本执行。
 */
import { col } from '../../core/store.js';
import { newId, nowIso } from '../../core/ids.js';
import type { SceneGraph, SceneObject, SceneOperation, SceneObjectType, SceneVersion } from '../../domain/types.js';

export const OBJECT_TYPES: SceneObjectType[] = ['floor', 'wall', 'door', 'window', 'stair', 'furniture', 'prop', 'light', 'camera', 'building'];
const DEFAULT_SIZES: Partial<Record<SceneObjectType, [number, number, number]>> = {
  floor: [6, 0.1, 6],
  wall: [4, 2.8, 0.2],
  door: [1, 2.1, 0.1],
  window: [1.4, 1.2, 0.1],
  stair: [1.2, 1.5, 2.4],
  furniture: [0.9, 0.75, 0.9],
  light: [0.4, 1.6, 0.4],
  camera: [0.3, 0.2, 0.3],
  building: [8, 6, 8],
  prop: [0.5, 0.5, 0.5],
};
const BOUNDS = 200; // 场景坐标边界（米）
export const MAX_OBJECTS = 500;

export interface OpPreviewChange {
  op: string;
  summary: string;
  object_id?: string;
}

export interface OpPreviewResult {
  valid: boolean;
  changes: OpPreviewChange[];
  errors: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 120;
const number = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const vector = (v: unknown, min: number, max: number) =>
  Array.isArray(v) && v.length === 3 && v.every((n) => number(n, min, max));
const position = (v: unknown) => vector(v, -BOUNDS, BOUNDS);
const rotation = (v: unknown) => vector(v, -Math.PI * 2, Math.PI * 2);
const size = (v: unknown) => vector(v, 0.001, BOUNDS);
const color = (v: unknown) => typeof v === 'string' && /^#[\da-f]{6}$/i.test(v);
const fraction = (v: unknown) => v === undefined || number(v, 0, 1);
const intensity = (v: unknown) => v === undefined || number(v, 0, 50);
const geometry = (v: unknown) => v === undefined || v === 'box' || v === 'sphere' || v === 'cylinder' || v === 'cone';
const fov = (v: unknown) => number(v, 15, 110);

export function isSceneGraph(graph: unknown): graph is SceneGraph {
  if (!isRecord(graph) || graph.unit !== 'meter' || !Array.isArray(graph.objects) || graph.objects.length > MAX_OBJECTS
    || !Array.isArray(graph.cameras) || graph.cameras.length > 30 || (graph.background !== undefined && !color(graph.background))) return false;
  const objectIds = new Set<string>();
  const finitePosition = (value: unknown) => vector(value, -Number.MAX_VALUE, Number.MAX_VALUE);
  for (const object of graph.objects) {
    if (!isRecord(object) || typeof object.id !== 'string' || !text(object.id) || objectIds.has(object.id)
      || !text(object.name) || !OBJECT_TYPES.includes(object.object_type as SceneObjectType)
      || !finitePosition(object.position) || !finitePosition(object.rotation) || !vector(object.size, Number.MIN_VALUE, Number.MAX_VALUE) || !geometry(object.geometry)
      || !intensity(object.intensity) || !isRecord(object.material) || !text(object.material.color)
      || !fraction(object.material.opacity) || !fraction(object.material.roughness) || !fraction(object.material.metalness)) return false;
    objectIds.add(object.id);
  }
  return graph.cameras.every((camera) => isRecord(camera) && text(camera.id) && text(camera.name)
    && finitePosition(camera.position) && finitePosition(camera.target) && number(camera.fov, 1, 179));
}

export function isSceneOperations(value: unknown): value is SceneOperation[] {
  if (!Array.isArray(value) || value.length > MAX_OBJECTS) return false;
  return value.every((op) => {
    if (!isRecord(op)) return false;
    switch (op.op) {
      case 'add_object':
        return OBJECT_TYPES.includes(op.object_type as SceneObjectType) && text(op.name) && position(op.position)
          && (op.rotation === undefined || rotation(op.rotation)) && (op.size === undefined || size(op.size))
          && geometry(op.geometry)
          && (op.color === undefined || color(op.color)) && fraction(op.opacity) && intensity(op.intensity);
      case 'delete_object':
        return text(op.object_id);
      case 'set_transform':
        return text(op.object_id) && (op.position !== undefined || op.rotation !== undefined)
          && (op.position === undefined || position(op.position)) && (op.rotation === undefined || rotation(op.rotation))
          && (op.relative === undefined || typeof op.relative === 'boolean');
      case 'set_size':
        return text(op.object_id) && size(op.size);
      case 'set_size_scale':
        return text(op.object_id) && number(op.scale, 0.01, 10);
      case 'set_material':
        return text(op.object_id) && (op.color === undefined || color(op.color))
          && fraction(op.opacity) && fraction(op.roughness) && fraction(op.metalness) && intensity(op.intensity);
      case 'rename_object':
        return text(op.object_id) && text(op.name);
      case 'set_background':
        return color(op.color);
      case 'set_camera':
        return (op.camera_id === undefined || text(op.camera_id)) && (op.name === undefined || text(op.name))
          && (op.position === undefined || position(op.position)) && (op.target === undefined || position(op.target))
          && (op.fov === undefined || fov(op.fov));
      default:
        return false;
    }
  });
}

function objectByReference(graph: SceneGraph, ref: string): SceneObject | undefined {
  if (ref.startsWith('@name:')) {
    const name = ref.slice(6);
    if (!name) return undefined;
    return graph.objects.find((o) => o.name === name)
      ?? graph.objects.find((o) => o.name.includes(name) || o.object_type === name);
  }
  return graph.objects.find((o) => o.id === ref);
}

/** 校验并生成变更预览（不修改数据） */
export function previewOperations(graph: SceneGraph, ops: SceneOperation[]): OpPreviewResult {
  if (!isSceneOperations(ops)) return { valid: false, changes: [], errors: ['场景指令格式无效或参数超出范围'] };
  const errors: string[] = [];
  const changes: OpPreviewChange[] = [];
  const findObject = (ref: string) => objectByReference(graph, ref);
  for (const op of ops) {
    switch (op.op) {
      case 'add_object': {
        if (!OBJECT_TYPES.includes(op.object_type)) {
          errors.push(`不支持的对象类型: ${op.object_type}`);
          continue;
        }
        if (graph.objects.length >= MAX_OBJECTS) {
          errors.push('对象数量已达上限');
          continue;
        }
        const pos = op.position;
        if (!pos || pos.some((v) => !isFinite(v) || Math.abs(v) > BOUNDS)) {
          errors.push(`添加「${op.name}」的位置越界`);
          continue;
        }
        changes.push({ op: op.op, summary: `添加 ${op.object_type}「${op.name}」于 (${pos.join(', ')})` });
        break;
      }
      case 'delete_object': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`要删除的对象不存在: ${op.object_id}`);
          continue;
        }
        changes.push({ op: op.op, object_id: o.id, summary: `删除「${o.name}」（${o.object_type}）` });
        break;
      }
      case 'set_transform': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`对象不存在: ${op.object_id}`);
          continue;
        }
        if (op.position) {
          const target = op.relative
            ? ([o.position[0] + op.position[0], o.position[1] + op.position[1], o.position[2] + op.position[2]] as [number, number, number])
            : op.position;
          if (target.some((v) => !isFinite(v) || Math.abs(v) > BOUNDS)) {
            errors.push(`「${o.name}」移动后位置越界`);
            continue;
          }
          changes.push({
            op: op.op,
            object_id: o.id,
            summary: `移动「${o.name}」${op.relative ? '相对' : '到'} (${target.map((v) => v.toFixed(2)).join(', ')})`,
          });
        }
        if (op.rotation) changes.push({ op: op.op, object_id: o.id, summary: `旋转「${o.name}」` });
        break;
      }
      case 'set_size': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`对象不存在: ${op.object_id}`);
          continue;
        }
        if (op.size.some((v) => !isFinite(v) || v <= 0 || v > BOUNDS)) {
          errors.push(`「${o.name}」尺寸非法`);
          continue;
        }
        changes.push({ op: op.op, object_id: o.id, summary: `调整「${o.name}」尺寸为 ${op.size.join(' × ')}` });
        break;
      }
      case 'set_size_scale': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`对象不存在: ${op.object_id}`);
          continue;
        }
        if (!isFinite(op.scale) || op.scale <= 0 || op.scale > 10) {
          errors.push(`「${o.name}」缩放倍率非法`);
          continue;
        }
        changes.push({ op: op.op, object_id: o.id, summary: `「${o.name}」缩放 ×${op.scale}` });
        break;
      }
      case 'set_material': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`对象不存在: ${op.object_id}`);
          continue;
        }
        changes.push({ op: op.op, object_id: o.id, summary: `「${o.name}」材质更新${op.color ? `（颜色 ${op.color}）` : ''}` });
        break;
      }
      case 'rename_object': {
        const o = findObject(op.object_id);
        if (!o) {
          errors.push(`对象不存在: ${op.object_id}`);
          continue;
        }
        changes.push({ op: op.op, object_id: o.id, summary: `重命名「${o.name}」为「${op.name}」` });
        break;
      }
      case 'set_background': {
        changes.push({ op: op.op, summary: `背景颜色调整为 ${op.color}` });
        break;
      }
      case 'set_camera': {
        changes.push({ op: op.op, summary: `调整相机${op.name ? `「${op.name}」` : ''}${op.position ? `位置 (${op.position.join(', ')})` : ''}${op.fov ? ` FOV ${op.fov}°` : ''}` });
        break;
      }
      default:
        errors.push(`未知操作: ${(op as { op: string }).op}`);
    }
  }
  return { valid: errors.length === 0, changes, errors };
}

/** 在内存中生成场景草稿，供预览和版本保存共用。 */
export function applyOperationsToGraph(baseGraph: SceneGraph, ops: SceneOperation[], options: { strictReferences?: boolean } = {}): SceneGraph {
  const graph = structuredClone(baseGraph);
  const findObject = (ref: string) => {
    const object = objectByReference(graph, ref);
    if (!object && options.strictReferences) throw new Error(`模型引用的对象不存在：${ref}`);
    return object;
  };
  for (const op of ops) {
    switch (op.op) {
      case 'add_object': {
        const size = op.size ?? DEFAULT_SIZES[op.object_type] ?? [0.5, 0.5, 0.5];
        const obj: SceneObject = {
          id: newId('so').slice(0, 16),
          name: op.name || op.object_type,
          object_type: op.object_type,
          parent_id: null,
          position: [...op.position],
          rotation: op.rotation ? [...op.rotation] : [0, 0, 0],
          size: [...size],
          geometry: op.geometry,
          material: { color: op.color ?? '#c8ccd2', roughness: 0.85, opacity: op.opacity },
          intensity: op.intensity,
          meta: { created_by: 'scene_operation' },
        };
        graph.objects.push(obj);
        break;
      }
      case 'delete_object': {
        const o = findObject(op.object_id);
        if (o) graph.objects = graph.objects.filter((x) => x.id !== o.id && x.parent_id !== o.id);
        break;
      }
      case 'set_transform': {
        const o = findObject(op.object_id);
        if (!o) break;
        if (op.position) {
          if (op.relative) {
            o.position = [o.position[0] + op.position[0], o.position[1] + op.position[1], o.position[2] + op.position[2]];
          } else {
            o.position = [...op.position];
          }
        }
        if (op.position && options.strictReferences && !position(o.position)) throw new Error(`「${o.name}」移动后的位置超出场景范围`);
        if (op.rotation) o.rotation = [...op.rotation];
        break;
      }
      case 'set_size': {
        const o = findObject(op.object_id);
        if (o) o.size = [...op.size];
        break;
      }
      case 'set_size_scale': {
        const o = findObject(op.object_id);
        if (o) o.size = [o.size[0] * op.scale, o.size[1] * op.scale, o.size[2] * op.scale];
        if (o && options.strictReferences && !size(o.size)) throw new Error(`「${o.name}」缩放后的尺寸超出场景范围`);
        break;
      }
      case 'set_material': {
        const o = findObject(op.object_id);
        if (o) {
          if (op.color) o.material.color = op.color;
          if (op.opacity != null) o.material.opacity = op.opacity;
          if (op.roughness != null) o.material.roughness = op.roughness;
          if (op.metalness != null) o.material.metalness = op.metalness;
          if (op.intensity != null) o.intensity = op.intensity;
        }
        break;
      }
      case 'rename_object': {
        const o = findObject(op.object_id);
        if (o) o.name = op.name;
        break;
      }
      case 'set_background': {
        graph.background = op.color;
        break;
      }
      case 'set_camera': {
        const cam = op.camera_id ? graph.cameras.find((c) => c.id === op.camera_id) : graph.cameras[0];
        if (op.camera_id && !cam && options.strictReferences) throw new Error(`模型引用的机位不存在：${op.camera_id}`);
        if (cam) {
          if (op.name) cam.name = op.name;
          if (op.position) cam.position = [...op.position];
          if (op.target) cam.target = [...op.target];
          if (op.fov) cam.fov = op.fov;
        } else {
          graph.cameras.push({
            id: newId('cam').slice(0, 12),
            name: op.name ?? '新机位',
            position: op.position ?? [6, 3, 8],
            target: op.target ?? [0, 1, 0],
            fov: op.fov ?? 55,
          });
        }
        break;
      }
      default:
        break;
    }
  }
  return graph;
}

/** 应用操作 -> 新 SceneVersion */
export function applyOperations(sceneId: string, baseVersion: SceneVersion, ops: SceneOperation[], changeNote: string): SceneVersion {
  const graph = applyOperationsToGraph(baseVersion.scene_graph_json, ops);
  const version = createSceneVersion(sceneId, graph, changeNote, baseVersion.reference_media_ids);
  col<import('../../domain/types.js').Scene>('scenes').update(sceneId, { active_version_id: version.id });
  return version;
}

/** 创建全新场景版本（模板/程序化） */
export function createSceneVersion(sceneId: string, graph: SceneGraph, note: string, referenceIds: string[] = []): SceneVersion {
  const maxVersion = col<SceneVersion>('scene_versions').find((v) => v.scene_id === sceneId).reduce((m, v) => Math.max(m, v.version), 0);
  const version = col<SceneVersion>('scene_versions').insert({
    id: newId('sv'),
    created_at: nowIso(),
    updated_at: nowIso(),
    scene_id: sceneId,
    version: maxVersion + 1,
    scene_graph_json: graph,
    reference_media_ids: referenceIds,
    change_note: note,
  });
  return version;
}

// ---------- 白模模板 ----------

export function emptyScene(): SceneGraph {
  return {
    unit: 'meter', objects: [], cameras: [
      { id: newId('cam').slice(0, 12), name: '全景机位', position: [8, 6, 10], target: [0, 1, 0], fov: 55 },
    ],
  };
}

export function roomTemplate(): SceneGraph {
  const W = 6;
  const D = 5;
  const objects: SceneObject[] = [];
  const mk = (o: Omit<SceneObject, 'id' | 'parent_id' | 'rotation' | 'meta'> & { rotation?: [number, number, number] }): SceneObject => ({
    id: newId('so').slice(0, 16),
    parent_id: null,
    rotation: o.rotation ?? [0, 0, 0],
    meta: {},
    ...o,
  });
  objects.push(mk({ name: '地面', object_type: 'floor', position: [0, 0, 0], size: [W, 0.1, D], material: { color: '#a8adb5', roughness: 0.95 } }));
  objects.push(mk({ name: '后墙', object_type: 'wall', position: [0, 0, -D / 2], size: [W, 2.8, 0.2], material: { color: '#c4c9d0', roughness: 0.9 } }));
  objects.push(mk({ name: '左墙', object_type: 'wall', position: [-W / 2, 0, 0], size: [0.2, 2.8, D], material: { color: '#bcc2c9', roughness: 0.9 } }));
  objects.push(mk({ name: '右墙', object_type: 'wall', position: [W / 2, 0, 0], size: [0.2, 2.8, D], material: { color: '#bcc2c9', roughness: 0.9 } }));
  objects.push(mk({ name: '门', object_type: 'door', position: [W / 2 - 1, 0, 0], size: [0.15, 2.1, 1], material: { color: '#8a7256' } }));
  objects.push(mk({ name: '窗户', object_type: 'window', position: [0, 1.2, -D / 2 + 0.1], size: [1.6, 1.2, 0.12], material: { color: '#a8c8d8', opacity: 0.75 } }));
  objects.push(mk({ name: '桌子', object_type: 'furniture', position: [-1, 0, -1], size: [1.6, 0.75, 0.8], material: { color: '#c2a878' } }));
  objects.push(mk({ name: '椅子A', object_type: 'furniture', position: [-1, 0, -0.1], size: [0.5, 0.9, 0.5], material: { color: '#9aa0a8' } }));
  objects.push(mk({ name: '道具箱', object_type: 'prop', position: [1.6, 0, 0.8], size: [0.6, 0.5, 0.6], material: { color: '#d8b4b4' } }));
  return {
    unit: 'meter',
    objects,
    cameras: [
      { id: newId('cam').slice(0, 12), name: '主机位（广角）', position: [5.2, 3.4, 6.4], target: [0, 1, 0], fov: 55 },
      { id: newId('cam').slice(0, 12), name: '侧机位（中景）', position: [-6, 2.2, 3], target: [0, 1, 0], fov: 45 },
    ],
    lights: [{ id: 'l1', type: 'ambient', color: '#ffffff', intensity: 0.7 }],
  };
}

export function streetTemplate(): SceneGraph {
  const objects: SceneObject[] = [];
  const mk = (o: Omit<SceneObject, 'id' | 'parent_id' | 'rotation' | 'meta'>): SceneObject => ({
    id: newId('so').slice(0, 16),
    parent_id: null,
    rotation: [0, 0, 0],
    meta: {},
    ...o,
  });
  objects.push(mk({ name: '路面', object_type: 'floor', position: [0, 0, 0], size: [6, 0.1, 30], material: { color: '#8f939b', roughness: 0.95 } }));
  for (let i = 0; i < 3; i++) {
    const z = -8 + i * 8;
    objects.push(mk({ name: `建筑左${i + 1}`, object_type: 'building', position: [-7, 0, z], size: [6, 7 + i, 6], material: { color: i % 2 ? '#b0b4bc' : '#a6acb4' } }));
    objects.push(mk({ name: `建筑右${i + 1}`, object_type: 'building', position: [7, 0, z + 4], size: [6, 5 + i, 6], material: { color: i % 2 ? '#a6acb4' : '#b0b4bc' } }));
  }
  objects.push(mk({ name: '路灯1', object_type: 'light', position: [-3.4, 0, 2], size: [0.25, 4.5, 0.25], material: { color: '#f0e0a0' } }));
  objects.push(mk({ name: '路灯2', object_type: 'light', position: [3.4, 0, -6], size: [0.25, 4.5, 0.25], material: { color: '#f0e0a0' } }));
  return {
    unit: 'meter',
    objects,
    cameras: [
      { id: newId('cam').slice(0, 12), name: '街道全景', position: [4, 5, 16], target: [0, 1.5, 0], fov: 60 },
      { id: newId('cam').slice(0, 12), name: '低机位仰拍', position: [1.5, 1.2, 8], target: [-1, 4, -4], fov: 50 },
    ],
    lights: [{ id: 'l1', type: 'ambient', color: '#fff2dd', intensity: 0.75 }],
  };
}

export function officeTemplate(): SceneGraph {
  const objects: SceneObject[] = [];
  const mk = (o: Omit<SceneObject, 'id' | 'parent_id' | 'rotation' | 'meta'>): SceneObject => ({
    id: newId('so').slice(0, 16),
    parent_id: null,
    rotation: [0, 0, 0],
    meta: {},
    ...o,
  });
  objects.push(mk({ name: '地面', object_type: 'floor', position: [0, 0, 0], size: [8, 0.1, 7], material: { color: '#adb2b8' } }));
  objects.push(mk({ name: '后墙', object_type: 'wall', position: [0, 0, -3.5], size: [8, 2.8, 0.2], material: { color: '#c8ccd2' } }));
  objects.push(mk({ name: '大窗', object_type: 'window', position: [-1.5, 1.3, -3.4], size: [3.2, 1.6, 0.12], material: { color: '#a8c8d8', opacity: 0.7 } }));
  objects.push(mk({ name: '长桌', object_type: 'furniture', position: [0, 0, -1.5], size: [3.2, 0.75, 1.1], material: { color: '#c2a878' } }));
  for (let i = 0; i < 3; i++) {
    objects.push(mk({ name: `办公椅${i + 1}`, object_type: 'furniture', position: [-1 + i, 0, -0.4], size: [0.5, 0.9, 0.5], material: { color: '#707880' } }));
  }
  objects.push(mk({ name: '白板', object_type: 'prop', position: [2.5, 0, -3.2], size: [1.4, 1.1, 0.08], material: { color: '#e8eaee' } }));
  return {
    unit: 'meter',
    objects,
    cameras: [
      { id: newId('cam').slice(0, 12), name: '会议桌全景', position: [0, 2.6, 6], target: [0, 0.9, -1], fov: 55 },
      { id: newId('cam').slice(0, 12), name: '过肩机位', position: [1.6, 1.6, 0.8], target: [-1, 1, -2], fov: 42 },
    ],
    lights: [{ id: 'l1', type: 'ambient', color: '#ffffff', intensity: 0.8 }],
  };
}
