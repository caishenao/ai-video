import { newId, nowIso } from '../../core/ids.js';
import { col } from '../../core/store.js';
import type { Character, ModelConfig, ProductionProfile, Project, Scene, Script, ScriptReference, Shot, StoryScene } from '../../domain/types.js';
import { framesToSeconds, secondsToFrames } from '../duration/budget.js';
import { alignDurationToModel, assertVideoCapability, resolveLLM, videoLimits } from '../models/registry.js';
import { taskStore } from '../tasks/taskEngine.js';
import { listScriptShots } from './timelineAssembly.js';

const mentionsIn = (text: string) => [...new Set(Array.from(text.matchAll(/@「([^」\r\n]+)」/g), (m) => m[1]))];
const string = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];

function projectLibrary(projectId: string) {
  return {
    characters: col<Character>('characters').find((item) => item.project_id === projectId).map(({ id, name }) => ({ id, name })),
    scenes: col<Scene>('scenes').find((item) => item.project_id === projectId).map(({ id, name, description }) => ({ id, name, description })),
  };
}

function libraryReferences(library: ReturnType<typeof projectLibrary>): ScriptReference[] {
  const labels = new Map<string, ScriptReference | null>();
  for (const kind of ['character', 'scene'] as const) {
    for (const item of kind === 'character' ? library.characters : library.scenes) {
      const label = `${kind === 'character' ? '角色' : '场景'}·${item.name.replace(/[「」\r\n]/g, ' ').trim()}`;
      labels.set(label, labels.has(label) ? null : { label, kind, id: item.id });
    }
  }
  return [...labels.values()].filter((ref): ref is ScriptReference => ref !== null);
}

export function screenplayInput(projectId: string, content: unknown, references: unknown) {
  if (typeof content !== 'string') throw new Error('请提供剧本正文');
  if (references !== undefined && !Array.isArray(references)) throw new Error('剧本引用应为列表');
  const labels = mentionsIn(content);
  const provided = (references ?? []) as ScriptReference[];
  const library = projectLibrary(projectId);
  const defaults = new Map(libraryReferences(library).map((ref) => [ref.label, ref]));
  const resolved = labels.map((label): ScriptReference => {
    const ref = provided.find((item) => item?.label === label) ?? defaults.get(label);
    if (ref?.kind === 'character' && library.characters.some((item) => item.id === ref.id)) return { label, kind: ref.kind, id: ref.id };
    if (ref?.kind === 'scene' && library.scenes.some((item) => item.id === ref.id)) return { label, kind: ref.kind, id: ref.id };
    throw new Error(`引用「${label}」不可用，请通过 @ 重新选择当前项目中的角色或场景`);
  });
  return { content_text: content, references: resolved };
}

export async function writeScreenplay(input: {
  projectId: string; textModelId?: string; target: 'description' | 'body';
  title: string; description: string; brief: string; text: string; references: ScriptReference[];
}) {
  const { adapter } = await resolveLLM(input.textModelId, input.projectId);
  const context = { title: input.title, description: input.description, brief: input.brief, content_text: input.text };
  if (input.target === 'description') {
    const result = await adapter.chatJSON<{ description?: string }>(
      `你是影视编剧。输出 SCREENPLAY_DESCRIPTION_SCHEMA JSON：{"description":"一段剧本描述"}。
       概括故事背景、主角与核心冲突。有正文时以正文为依据，没有正文时根据标题、现有描述和创作要求拟写。使用普通文本。`,
      JSON.stringify(context),
    );
    const description = string(result?.description);
    if (!description) throw new Error('文本模型没有返回剧本描述');
    return { description };
  }

  const referenceMap = new Map(input.references.map((item) => [item.label, item]));
  for (const item of libraryReferences(projectLibrary(input.projectId))) {
    if (!referenceMap.has(item.label)) referenceMap.set(item.label, item);
  }
  const references = [...referenceMap.values()];
  const result = await adapter.chatJSON<{ content_text?: string }>(
    `你是影视编剧。输出 SCREENPLAY_DRAFT_SCHEMA JSON：{"content_text":"完整的 Markdown 剧本正文"}。
     根据剧本标题、描述和创作要求编写或改编。用 Markdown 二级标题划分场次，包含地点、时间、可见动作和角色对白。
     content_text 应可直接放入 Markdown 编辑器，避免用整段代码围栏包裹正文。沿用原稿中适用的 @「引用」标记。
     使用项目角色或场景时，将对应 references 中的 label 原样写在 @「」内；自行创作的新角色或地点使用普通文字。`,
    JSON.stringify({ ...context, references }),
  );
  const generated = string(result?.content_text);
  const text = (generated.match(/^(`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n\1$/i)?.[2] ?? generated).trim();
  if (!text) throw new Error('文本模型没有返回剧本正文');
  // 没有对应项目资产的名称仍保留在正文里，作为普通角色或地点。
  const content = text.replace(/@「([^」\r\n]+)」/g, (token, label: string) => referenceMap.has(label) ? token : label);
  return { title: input.title || '未命名剧本', ...screenplayInput(input.projectId, content, references) };
}

/** 给长文本分段时优先使用换行或句尾，并保留所有原文。 */
export function screenplaySections(text: string, limit: number): string[] {
  const sections: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length) {
      const boundary = Math.max(text.lastIndexOf('\n', end - 1), text.lastIndexOf('。', end - 1));
      if (boundary > start + limit / 2) end = boundary + 1;
      const openMention = text.lastIndexOf('@「', end - 1);
      if (openMention > start && openMention > text.lastIndexOf('」', end - 1)) end = openMention;
    }
    const section = text.slice(start, end);
    if (section.trim()) sections.push(section);
    start = end;
  }
  return sections;
}

export function screenplayDurationLimits(model: ModelConfig, profileMax?: number) {
  const limits = videoLimits(model);
  const minimum = limits.min_duration ?? 1;
  const ceiling = Math.min(limits.max_duration ?? 0, Math.max(profileMax ?? Infinity, minimum));
  const step = limits.duration_step && limits.duration_step > 0 ? limits.duration_step : undefined;
  const configured = limits.supported_durations ?? [];
  const tiers = [...new Set(configured.filter((duration) => Number.isFinite(duration) && duration >= minimum && duration <= ceiling))].sort((a, b) => a - b);
  const maximum = tiers.at(-1) ?? (step ? Number((minimum + Math.floor((ceiling - minimum) / step + 1e-9) * step).toFixed(6)) : ceiling);
  if (ceiling < minimum || (configured.length && !tiers.length)) throw new Error('当前单镜头时长上限没有可用的模型档位，请调整模型或上限');
  return { minimum: tiers[0] ?? minimum, maximum, tiers, step };
}

const shotFields = [
  'shot_size', 'camera_angle', 'camera_position', 'camera_move', 'composition',
  'subject_action', 'expression', 'dialogue', 'environment', 'lighting', 'sound',
] as const satisfies readonly (keyof Shot['shot_language_json'])[];

type ScenePlan = { scene: StoryScene; shots: Shot[] };

export async function planScreenplay(options: {
  script: Script; project: Project; model: ModelConfig; profile: ProductionProfile; textModelId?: string;
  progress: (completed: number, total: number) => void;
}): Promise<ScenePlan[]> {
  const { script, project, model, profile } = options;
  const text = script.content_text?.trim();
  if (!text) throw new Error('请先填写并保存剧本正文');
  const { references } = screenplayInput(script.project_id, text, script.references);
  const { adapter } = await resolveLLM(options.textModelId ?? profile.text_model_id ?? undefined, project.id);
  const { minimum, maximum, tiers, step } = screenplayDurationLimits(model, profile.max_shot_duration_sec);
  const library = projectLibrary(project.id);
  const fps = project.fps || 24;
  const sections = screenplaySections(text, 2200);
  const plans: ScenePlan[] = [];
  const stamp = nowIso();

  for (const [index, section] of sections.entries()) {
    options.progress(index, sections.length);
    const labels = new Set(mentionsIn(section));
    const mentioned = references.filter((ref) => labels.has(ref.label));
    const linkedScenes = mentioned.filter((ref) => ref.kind === 'scene');
    const linkedCharacters = mentioned.filter((ref) => ref.kind === 'character');
    const user = [
      `片段 ${index + 1}/${sections.length}。视频模型 ${model.display_name}，每镜 ${minimum}–${maximum} 秒。`,
      tiers.length ? `只能使用时长档位 ${tiers.join('、')} 秒。` : step ? `以 ${minimum} 秒为起点，步进 ${step} 秒。` : '',
      `期望镜头节奏约 ${Math.min(maximum, Math.max(minimum, profile.avg_shot_duration_sec))} 秒。按剧情节拍决定镜头数量，过长动作拆成有不同起止画面的连续镜头。`,
      `项目资产及正文 @ 引用：${JSON.stringify({ ...library, references: mentioned })}`,
      `正文：\n${section}`,
    ].filter(Boolean).join('\n');
    let feedback = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const output = await adapter.chatJSON<{ scenes?: Array<Record<string, unknown>> }>(
          `你是影视分镜师。按原文顺序输出 SCREENPLAY_SHOTS_SCHEMA JSON：{"scenes":[{"title":"场次名","scene_id":"场景库ID或空","environment":"地点和环境","time_of_day":"时间","summary":"剧情","shots":[{"title":"镜头名","duration":3,"character_ids":[],"character_names":[],"subject_action":"具体动作","camera_position":"机位相对人物或环境的位置","camera_angle":"角度","shot_size":"景别","camera_move":"运镜","composition":"构图","lighting":"光线","dialogue":"对白","first_frame_prompt":"起始画面","last_frame_prompt":"结束画面","motion_prompt":"连续动作及运镜"}]}]}。
           用中文，忠实保留事件与对白。每镜都写出角色、可执行的动作、机位和景别；空镜可没有角色。@ 引用使用对应项目 ID，只给出本镜头实际出场的角色 ID。未入库的人名、地点用文本填写。`,
          user + feedback,
        );
        if (!Array.isArray(output?.scenes) || !output.scenes.length) throw new Error('模型没有返回场次');
        const segment = output.scenes.map((raw, offset): ScenePlan => {
          if (!Array.isArray(raw?.shots) || !raw.shots.length) throw new Error('模型返回了没有镜头的场次');
          const environment = string(raw.environment);
          const title = string(raw.title) || `场次 ${plans.length + offset + 1}`;
          const matchingReference = linkedScenes.find((item) => [environment, title, string(raw.summary)].some((text) => text.includes(`@「${item.label}」`)));
          const location = library.scenes.find((item) => item.id === (matchingReference?.id ?? raw.scene_id))
            ?? library.scenes.find((item) => item.name === environment || item.name === title);
          const scene: StoryScene = {
            id: newId('ss'), created_at: stamp, updated_at: stamp, project_id: project.id, script_id: script.id,
            episode_index: 1, order_no: plans.length + offset + 1, title,
            scene_id: location?.id ?? (linkedScenes.length === 1 && output.scenes?.length === 1 ? linkedScenes[0].id : null),
            time_of_day: string(raw.time_of_day), environment_state: environment, summary: string(raw.summary),
          };
          const shots = (raw.shots as Array<Record<string, unknown>>).map((draft, shotIndex): Shot => {
            const requested = Number(draft?.duration);
            if (!Number.isFinite(requested) || requested <= 0 || requested > maximum + 1e-6) {
              throw new Error(`第 ${shotIndex + 1} 个镜头时长无效，必须拆成每段不超过 ${maximum} 秒的镜头`);
            }
            const duration = alignDurationToModel(model, requested).durationSec;
            assertVideoCapability(model, { durationSec: duration });
            const durationFrames = secondsToFrames(duration, fps);
            const language = Object.fromEntries(shotFields.map((field) => [field, string(draft[field])])) as Shot['shot_language_json'];
            if (!language.subject_action || !language.camera_position) throw new Error('镜头缺少具体动作或机位位置');
            language.environment ||= environment || location?.name || title;
            const names = strings(draft.character_names);
            const usedIds = new Set(strings(draft.character_ids));
            for (const item of library.characters) {
              const literal = linkedCharacters.some((ref) => ref.id === item.id
                && [language.subject_action, language.dialogue, draft.first_frame_prompt].some((value) => string(value).includes(`@「${ref.label}」`)));
              const named = names.includes(item.name) && library.characters.filter((character) => character.name === item.name).length === 1;
              if (literal || named) usedIds.add(item.id);
            }
            const cast = library.characters.filter((item) => usedIds.has(item.id));
            return {
              id: newId('shot'), created_at: stamp, updated_at: stamp, project_id: project.id, story_scene_id: scene.id,
              order_no: shotIndex + 1, title: string(draft.title) || `镜头 ${shotIndex + 1}`, status: 'draft',
              duration: framesToSeconds(durationFrames, fps), duration_frames: durationFrames, fps, generation_duration_sec: duration,
              shot_language_json: language, first_frame_prompt: string(draft.first_frame_prompt), last_frame_prompt: string(draft.last_frame_prompt),
              motion_prompt: string(draft.motion_prompt), character_names: [...new Set([...names, ...cast.map((item) => item.name)])],
              character_refs: cast.map((item) => ({ character_id: item.id })), asset_refs: [],
              continuity_type: shotIndex === 0 ? 'CUT' : 'CONTINUOUS', budget_source: 'ai', profile_id: profile.id, model_id: model.id,
            };
          });
          return { scene, shots };
        });
        plans.push(...segment);
        break;
      } catch (err) {
        if (attempt) throw new Error(`第 ${index + 1} 段拆镜失败：${(err as Error).message}`);
        feedback = `\n请重新生成完整 JSON，修正：${(err as Error).message}`;
      }
    }
  }
  return plans;
}

export function replaceScreenplayShots(script: Script, plans: ScenePlan[]): Shot[] {
  const current = col<Script>('scripts').get(script.id);
  if (!current || current.version !== script.version) throw new Error('剧本已更新，请基于最新版本重新拆镜');
  const { scenes, shots } = listScriptShots(script);
  const ids = new Set(shots.map((shot) => shot.id));
  const generating = taskStore().find((task) => ['Queued', 'Running'].includes(task.status)
    && (ids.has(String(task.input_snapshot.shot_id)) || (Array.isArray(task.input_snapshot.shot_ids)
      && task.input_snapshot.shot_ids.some((id) => ids.has(id)))));
  if (generating.length) throw new Error('当前镜头还有生成任务，请在任务结束后重新拆镜');

  for (const take of col('storyboard_takes').find((item) => ids.has(item.shot_id))) col('storyboard_takes').delete(take.id);
  for (const shot of shots) col<Shot>('shots').delete(shot.id);
  for (const scene of scenes) col<StoryScene>('story_scenes').delete(scene.id);
  const created: Shot[] = [];
  for (const plan of plans) {
    col<StoryScene>('story_scenes').insert(plan.scene);
    for (const shot of plan.shots) created.push(col<Shot>('shots').insert(shot));
  }
  col<Script>('scripts').update(script.id, { shot_plan_version: script.version, status: 'review' });
  return created;
}
