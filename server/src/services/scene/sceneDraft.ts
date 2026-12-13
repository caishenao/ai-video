import type { SceneGraph, SceneOperation } from '../../domain/types.js';
import { createLLMAdapter, type LLMAdapter } from '../llm/adapter.js';
import { decryptSecret, getModel, getProvider } from '../models/registry.js';
import { applyOperationsToGraph, isSceneGraph, isSceneOperations, OBJECT_TYPES } from './sceneOps.js';

const SCENE_PROMPT = `你是 Three.js 场景代码生成器，负责根据用户描述创建和编辑可视化的 3D 白模场景。
目标是构思一份完整、结构清楚、可运行的 Three.js 场景 JavaScript。应用会将你返回的场景操作编译为 Three.js 源码并在编辑器中渲染，因此请先按 Three.js 场景图、Object3D、Mesh、几何体、材质、相机和灯光的方式规划，再用下方白名单操作表达结果。不要输出原始 JavaScript、HTML、Markdown 或解释文字。

Three.js 场景知识与生成要求：
- 场景使用 Y-up 坐标系，单位为米。物体 position 是中心点，box 几何尺寸由 size 缩放；地面物体中心 Y 通常为 -height / 2，地面上的物体中心 Y 通常为自身高度 / 2。
- 可用几何体只有 box、sphere、cylinder、cone。墙体、门窗、楼梯、家具和建筑均需组合这些基础几何体表达。门窗可用门洞两侧立柱、顶部横梁或窗框组合，楼梯可用连续踏步，屋顶可用斜放 box 或 cone。
- 白模以浅灰、中灰等克制的实体材质表达体块和结构，不依赖纹理、贴图、外部模型、浏览器 API 或额外依赖。优先保证比例、空间关系、层次、可读性和相机中的完整构图。
- 室内场景优先搭建地面、边界墙、出入口和描述中的主体家具。室外场景优先搭建地面、主体建筑和环境构件。根据描述选择合理尺度、留出通道，并避免物体互相严重穿插或全部堆在原点。
- 使用可识别的中文对象名称。相机使用适合观察整体的透视视角。大场景中合理扩大相机距离，始终将主体放入视野。

只输出 JSON：{"operations":[...],"note":"一句中文说明"}。每一项必须是扁平操作对象，并且在根级包含 op 字段，例如 {"op":"add_object","object_type":"prop","name":"岩石","position":[0,0.5,0]}。不要使用 {"add_object":{...}} 或 {"delete_object":{...}} 这类嵌套格式。operations 会被服务端校验并编译为可运行的 Three.js 场景代码，不能绕过操作格式。
允许的操作及字段：
- add_object {object_type,name,position,size?,rotation?,geometry?,color?,opacity?,intensity?}
- delete_object {object_id}
- set_transform {object_id,position?,rotation?,relative?}
- set_size {object_id,size} 或 set_size_scale {object_id,scale}
- set_material {object_id,color?,opacity?,roughness?,metalness?,intensity?}
- rename_object {object_id,name}
- set_background {color}
- set_camera {camera_id?,name?,position?,target?,fov?}
object_type 仅限 ${OBJECT_TYPES.join(' / ')}，geometry 仅限 box / sphere / cylinder / cone。light 使用点光源，intensity 范围 0 到 50。
position 是物体中心 [x,y,z]（米，Y 轴向上，坐标范围 ±200），size 为三轴外尺寸，rotation 为欧拉角（弧度）。颜色用 #RRGGBB。
把构件摆在可见位置。地面上方的物体中心 Y 应为其高度的一半，利用多种几何、颜色和灯光组合出布局。
当前场景的 objects 项按 [id,name,type,position,size,color,geometry] 排列，cameras 项按 [id,name,position,target,fov] 排列。引用当前对象或机位时使用第一列 ID。需要在同一轮进一步修改刚添加的对象时，可以用 @name:完整名称。修改局部时保留无关对象。
用户要求从头构建时，删除模板中不需要的对象，再添加新构件。没有可用操作时返回空数组并在 note 说明原因。`;

const OPERATION_NAMES = new Set<SceneOperation['op']>([
  'add_object', 'delete_object', 'set_transform', 'set_size', 'set_size_scale',
  'set_material', 'rename_object', 'set_background', 'set_camera',
]);

export function getSceneTextModel(modelId: string) {
  const model = getModel(modelId);
  if (!model?.enabled || (model.capability !== 'text' && model.capability !== 'vision')) return undefined;
  const provider = getProvider(model.provider_id);
  if (!provider?.enabled) return undefined;
  return { model, provider };
}

export async function generateSceneDraft(
  adapter: LLMAdapter,
  graph: SceneGraph,
  instruction: string,
  scene: { name: string; description?: string },
): Promise<{ graph: SceneGraph; note: string }> {
  // 当前 3D 草稿就是下一轮的上下文，包含本地手动编辑及先前生成的全部结果。
  const context = JSON.stringify({
    name: scene.name,
    description: scene.description?.slice(0, 160),
    background: graph.background,
    cameras: graph.cameras.map(({ id, name, position, target, fov }) => [id, name, position, target, fov]),
    objects: graph.objects.map(({ id, name, object_type, position, size, material, geometry }) =>
      [id, name, object_type, position, size, material.color, geometry]),
  });
  const user = adapter.kind === 'mock' ? instruction : `当前场景：${context}\n本轮要求：${instruction}`;
  const answer = await adapter.chatJSON<{ operations?: unknown; note?: unknown }>(SCENE_PROMPT, user);
  const operations = normalizeOperations(answer?.operations);
  if (!isSceneOperations(operations)) throw new Error('模型返回的场景指令格式无效或参数超出范围');
  const note = typeof answer.note === 'string' ? answer.note.trim().slice(0, 300) : '';
  if (!operations.length) throw new Error(note || '模型没有返回可预览的场景变更');
  const draft = applyOperationsToGraph(graph, operations, { strictReferences: true });
  if (!isSceneGraph(draft)) throw new Error('生成后的场景尺寸、坐标或物体数量超出范围');
  return { graph: draft, note: note || `已生成 ${operations.length} 项场景变更` };
}

function normalizeOperations(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || 'op' in candidate) return candidate;
    const entries = Object.entries(candidate);
    if (entries.length !== 1) return candidate;
    const [operation, payload] = entries[0]!;
    if (!OPERATION_NAMES.has(operation as SceneOperation['op'])
      || !payload || typeof payload !== 'object' || Array.isArray(payload)) return candidate;
    return { ...(payload as Record<string, unknown>), op: operation };
  });
}

export function sceneTextAdapter(selection: NonNullable<ReturnType<typeof getSceneTextModel>>): LLMAdapter {
  const { model, provider } = selection;
  return createLLMAdapter(provider, decryptSecret(provider.encrypted_credential), model.model_id, model);
}
