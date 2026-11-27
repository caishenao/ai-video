<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '@/api/client';
import MediaPreview from '@/components/MediaPreview.vue';

// ---------- 类型 ----------
interface Shot {
  id: string; shot_code: string; order_no: number; scene_unit_id: string;
  planned_duration_frames: number; shot_type: string; action_prompt: string;
  dialogue_json?: { text: string; character_id?: string } | null;
  continuity_type: string; continuity_note?: string; status: string;
  camera_plan_json: { angle?: string; move?: string };
}
interface Gen {
  id: string; generation_no: number; strategy: string; status: string; selected_flag: boolean;
  input_snapshot_json: Record<string, unknown>; task_id?: string | null; expected_duration_frames: number;
  attempt?: { output_media_ids: string[]; attempt_no: number; error_message?: string | null; metrics_json?: Record<string, unknown> } | null;
  qc?: { status: string; dimensions: Array<{ dimension: string; status: string; score?: number; confidence?: number; note?: string }> } | null;
}
interface SceneUnit { id: string; title: string; order_no: number; planned_duration_frames: number; environment_state_json: { time_of_day?: string; lighting?: string } }
interface Clip { id: string; track_id: string; source_generation_id?: string; media_id: string; timeline_start_frame: number; source_in_frame: number; source_out_frame: number; clip_props_json?: { label?: string; volume?: number } }
interface AudioSeg { id: string; audio_type: string; text?: string; start_frame: number; duration_frames: number; status: string; media_id?: string | null }
interface RenderJob { id: string; status: string; progress: number; stage?: string; output_media_id?: string | null; error_message?: string | null; timeline_version_no: number; created_at: string; render_profile_json: { resolution: string; width: number; height: number; fps: number } }

// ---------- 状态 ----------
const route = useRoute();
const router = useRouter();
const pid = String(route.params.id);
const project = ref<Record<string, any> | null>(null);
const overview = ref<any>(null);
const shots = ref<Shot[]>([]);
const sceneUnits = ref<SceneUnit[]>([]);
const gensByShot = ref<Record<string, Gen[]>>({});
const strategies = ref<Array<{ strategy: string; available: boolean; reason?: string }>>([]);
const timeline = ref<any>(null);
const clips = ref<Clip[]>([]);
const audioSegs = ref<AudioSeg[]>([]);
const renders = ref<RenderJob[]>([]);
const characters = ref<Array<{ id: string; name: string }>>([]);
const activeTab = ref('overview');
const loading = ref(false);
const planGenerating = ref(false);
const orchestrating = ref(false);
const genDialog = ref(false);
const reviewDialog = ref(false);
const planDialog = ref(false);
const dialogueDialog = ref(false);

const planForm = reactive({ brief: '', character_ids: [] as string[], scene_ids: [] as string[], asset_ids: [] as string[] });
const reviewForm = reactive({ generation: null as Gen | null, action: 'approve' as 'approve' | 'reject' | 'exempt', reason: '' });
const dialogueForm = reactive({ text: '', character_id: '', start_seconds: 0 });
const scenesLib = ref<Array<{ id: string; name: string }>>([]);
const assetsLib = ref<Array<{ id: string; name: string }>>([]);

const fps = computed(() => project.value?.fps ?? 24);
const fmtDur = (frames?: number) => (frames == null ? '—' : `${(frames / fps.value).toFixed(1)}s`);
const mediaUri = (id?: string | null) => (id ? mediaMap.value[id] : undefined);
const mediaMap = ref<Record<string, string>>({});
async function loadMediaMap() {
  const res = await api.get<{ items: Array<{ id: string; storage_uri: string }> }>('/media?page_size=500');
  const map: Record<string, string> = {};
  for (const m of res.items) map[m.id] = m.storage_uri;
  mediaMap.value = map;
}

const SHOT_TAG: Record<string, string> = {
  DRAFT: 'info', READY: 'info', QUEUED: 'primary', PREPARING: 'primary', GENERATING: 'primary',
  POST_PROCESSING: 'primary', AUTO_QC: 'warning', NEEDS_REVIEW: 'warning', APPROVED: 'success',
  REJECTED: 'danger', FAILED: 'danger', CANCELLED: 'info', BLOCKED: 'danger', VALIDATING: 'primary',
};

async function loadAll() {
  loading.value = true;
  try {
    overview.value = await api.get(`/long-video/projects/${pid}/overview`);
    project.value = overview.value.project;
    shots.value = overview.value.shots;
    sceneUnits.value = overview.value.scene_units;
    strategies.value = overview.value.strategies;
    renders.value = overview.value.renders;
    timeline.value = overview.value.timeline;
    // 时间线片段/音频段
    const tl = await api.get(`/long-video/projects/${pid}/timeline`);
    clips.value = tl.clips;
    audioSegs.value = tl.audio_segments;
    // 每镜头 generation（含 QC）
    const pairs = await Promise.all(shots.value.map(async (s) => [s.id, await api.get(`/long-video/shots/${s.id}/generations`)] as const));
    gensByShot.value = Object.fromEntries(pairs);
    void loadMediaMap();
    if (characters.value.length === 0) {
      const [c, s2, a] = await Promise.all([api.get('/characters'), api.get('/scenes'), api.get('/assets')]);
      characters.value = c.items.map((x: any) => ({ id: x.id, name: x.name }));
      scenesLib.value = s2.items.map((x: any) => ({ id: x.id, name: x.name }));
      assetsLib.value = a.items.map((x: any) => ({ id: x.id, name: x.name }));
    }
  } finally {
    loading.value = false;
  }
}
onMounted(loadAll);

let pollTimer: number | null = null;
function startPolling() {
  if (pollTimer != null) return;
  pollTimer = window.setInterval(async () => {
    const st = project.value?.status ?? '';
    if (['GENERATING', 'RENDERING', 'REVIEWING', 'PARTIAL'].includes(st)) await loadAll();
  }, 4000);
}
onMounted(startPolling);
onBeforeUnmount(() => { if (pollTimer != null) clearInterval(pollTimer); });

// ---------- 计划 ----------
function openPlanDialog() {
  planForm.brief = project.value?.brief ?? '';
  planForm.character_ids = [];
  planForm.scene_ids = [];
  planForm.asset_ids = [];
  planDialog.value = true;
}

async function generatePlan() {
  planGenerating.value = true;
  try {
    await api.post(`/long-video/projects/${pid}/plans/generate`, planForm);
    ElMessage.success('结构化计划已生成（章节/场景/镜头 + 时长分配）');
    planDialog.value = false;
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    planGenerating.value = false;
  }
}

async function validatePlan() {
  const plan = overview.value.plan;
  if (!plan) return;
  const r = await api.post(`/long-video/projects/${pid}/plans/${plan.id}/validate`);
  if (r.valid) ElMessage.success(`校验通过：计划 ${r.stats.planned_seconds}s / 目标 ${r.stats.target_seconds}s，预计成本 ¥${r.stats.cost_estimate_cny}`);
  else ElMessageBox.alert(r.issues.map((i: any) => `${i.level === 'error' ? '⛔' : '⚠'} ${i.message}`).join('\n'), '校验未通过', { customStyle: { whiteSpace: 'pre-wrap' } as any });
}

async function confirmPlan() {
  try {
    await api.post(`/long-video/projects/${pid}/plans/${overview.value.plan.id}/confirm`);
    ElMessage.success('计划已确认锁定（Plan Version 固化，进入 PLANNED）');
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function patchShot(s: Shot, frames: number) {
  await api.patch(`/long-video/shots/${s.id}`, { planned_duration_frames: frames });
  await loadAll();
}

async function splitShot(s: Shot) {
  await api.post(`/long-video/shots/${s.id}/split`);
  ElMessage.success('镜头已拆分（新 Plan 内容，历史生成不受影响）');
  await loadAll();
}

async function removeShot(s: Shot) {
  try {
    await api.delete(`/long-video/shots/${s.id}`);
    await loadAll();
  } catch (e) {
    ElMessage.warning((e as Error).message);
    await loadAll();
  }
}

async function addShot() {
  await api.post(`/long-video/plans/${overview.value.plan.id}/shots`, {});
  await loadAll();
}

// ---------- 编排 ----------
async function startOrchestration() {
  try {
    const r = await api.post(`/long-video/projects/${pid}/orchestration/start`);
    ElMessage.success(`编排已启动：提交 ${r.submittedShots} 个镜头（blocked ${r.blockedShots}）`);
    orchestrating.value = true;
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function orchestrationAction(action: 'pause' | 'resume' | 'cancel') {
  const job = overview.value.orchestration;
  if (!job) return;
  await api.post(`/long-video/orchestration/${job.id}/${action}`);
  ElMessage.success(`编排已${action === 'pause' ? '暂停（未调度任务已取消）' : action === 'resume' ? '恢复' : '取消'}`);
  await loadAll();
}

// ---------- 生成版本 ----------
function openGenDialog() { genDialog.value = false; }

async function generateShot(s: Shot, strategy: string) {
  try {
    await api.post(`/long-video/shots/${s.id}/generations`, { strategy });
    ElMessage.success(`${s.shot_code} 已提交 ${strategy} 生成（新 Generation，历史版本保留）`);
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function retryGeneration(gen: Gen) {
  try {
    await api.post(`/long-video/generations/${gen.id}/retry`);
    ElMessage.success('失败版本重试（新 Attempt，输入快照不变）');
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function openReview(g: Gen, action: 'approve' | 'reject' | 'exempt') {
  reviewForm.generation = g;
  reviewForm.action = action;
  reviewForm.reason = '';
  reviewDialog.value = true;
}

async function submitReview() {
  if (!reviewForm.generation) return;
  try {
    await api.post(`/long-video/generations/${reviewForm.generation.id}/review`, { action: reviewForm.action, reason: reviewForm.reason });
    ElMessage.success(`审核完成：${reviewForm.action === 'approve' ? '通过（引用锁定）' : reviewForm.action === 'exempt' ? '豁免后通过' : '已驳回（原因已记录）'}`);
    reviewDialog.value = false;
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

function genVideoMedia(g: Gen): string | null {
  const ids = g.attempt?.output_media_ids ?? [];
  return ids.at(-1) ?? null;
}

function strategyAvailable(strategy: string): boolean {
  return strategies.value.find((s) => s.strategy === strategy)?.available ?? false;
}

// ---------- 时间线 ----------
async function assemble() {
  try {
    const r = await api.post(`/long-video/projects/${pid}/timeline/assemble`);
    ElMessage.success(`时间线装配完成：${r.clips.length} 个片段${r.missing.length ? `，${r.missing.length} 个未审核镜头未纳入` : ''}`);
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function patchClip(c: Clip, field: 'timeline_start_frame' | 'source_in_frame' | 'source_out_frame', v: number) {
  await api.patch(`/long-video/timelines/${timeline.value.id}`, { clips: [{ id: c.id, [field]: v }] });
  await loadAll();
}

async function removeClip(c: Clip) {
  // 只删除剪辑决策，不动源 Generation/媒体
  await api.delete(`/long-video/clips/${c.id}`);
  await loadAll();
}

async function preflight() {
  const r = await api.post(`/long-video/timelines/${timeline.value.id}/preflight`);
  if (r.ok) ElMessage.success(`预检通过：${r.stats.clips} 片段，${r.stats.duration_seconds}s，音频 ${r.stats.ready_audio}/${r.stats.dialogue_segments}`);
  else ElMessageBox.alert(r.items.map((i: any) => `${i.level === 'error' ? '⛔' : '⚠'} ${i.message}`).join('\n'), '预检问题', { customStyle: { whiteSpace: 'pre-wrap' } as any });
}

async function render() {
  try {
    await api.post(`/long-video/timelines/${timeline.value.id}/renders`);
    ElMessage.success('渲染任务已创建（FFmpeg 归一化 → 拼接 → 混音 → 二次检查）');
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function addDialogue() {
  try {
    await api.post(`/long-video/projects/${pid}/audio-segments`, {
      audio_type: 'dialogue',
      text: dialogueForm.text,
      character_id: dialogueForm.character_id || undefined,
      start_frame: Math.round(dialogueForm.start_seconds * fps.value),
      duration_frames: Math.round((dialogueForm.text.length * 0.18) * fps.value),
    });
    dialogueDialog.value = false;
    ElMessage.success('对白段已添加');
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

async function genTts(seg: AudioSeg) {
  try {
    await api.post(`/long-video/audio-segments/${seg.id}/generate_tts`);
    ElMessage.success('TTS 任务已提交');
    await loadAll();
  } catch (e) {
    ElMessage.error((e as Error).message);
  }
}

const videoTrackId = computed(() => timeline.value?.tracks?.find((t: any) => t.track_type === 'video')?.id);
const videoClips = computed(() => clips.value.filter((c) => c.track_id === videoTrackId.value).sort((a, b) => a.timeline_start_frame - b.timeline_start_frame));

// 连续性状态快照（按镜头懒加载）
const stateByShot = ref<Record<string, { pre?: any; post?: any }>>({});
async function loadStates() {
  for (const s of shots.value.filter((x) => x.status !== 'CANCELLED')) {
    try {
      const d = await api.get(`/long-video/shots/${s.id}`);
      stateByShot.value[s.id] = {
        pre: d.state_snapshots.find((x: any) => x.snapshot_type === 'pre'),
        post: d.state_snapshots.find((x: any) => x.snapshot_type === 'post'),
      };
    } catch { /* ignore */ }
  }
}
watch(activeTab, (t) => { if (t === 'continuity' && Object.keys(stateByShot.value).length === 0) void loadStates(); });

function stateSummary(s: any): string {
  if (!s) return '—';
  const chars = (s.state_json?.characters ?? []).map((c: any) => `情绪:${c.state?.emotion ?? '—'}`).join('，');
  const scene = s.state_json?.scene_state ?? {};
  return `${chars}｜时段:${scene.time_of_day ?? '—'}｜光:${scene.lighting ?? '—'}`;
}
</script>

<template>
  <div v-loading="loading">
    <!-- 顶部项目区 -->
    <div class="wb-card" style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px">
      <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap">
        <el-button size="small" text @click="router.push('/long-video')"><el-icon><Back /></el-icon></el-button>
        <b style="font-size: 16px">{{ project?.name }}</b>
        <el-tag size="small">{{ project?.status }}</el-tag>
        <el-tag size="small" type="info" effect="plain">{{ ({ auto: '自动导演', manual: '人工导演', hybrid: '混合模式' } as Record<string, string>)[project?.mode ?? ''] ?? project?.mode }}</el-tag>
        <span style="font-size: 12px; color: var(--wb-text-dim)">
          {{ project?.aspect_ratio }} · {{ project?.resolution }} · {{ project?.fps }}fps
        </span>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <el-button size="small" @click="planDialog = true"><el-icon><MagicStick /></el-icon>&nbsp;AI 生成计划</el-button>
        <el-button size="small" :disabled="!overview?.plan" @click="validatePlan">校验</el-button>
        <el-button size="small" type="primary" :disabled="!overview?.plan || overview?.plan?.status === 'confirmed'" @click="confirmPlan">确认计划</el-button>
        <el-button size="small" type="success" :disabled="project?.status !== 'PLANNED' && project?.status !== 'PARTIAL' && project?.status !== 'PAUSED'" @click="startOrchestration">
          开始批量生成
        </el-button>
        <template v-if="overview?.orchestration?.status === 'RUNNING'">
          <el-button size="small" type="warning" @click="orchestrationAction('pause')">暂停</el-button>
          <el-button size="small" type="danger" @click="orchestrationAction('cancel')">取消编排</el-button>
        </template>
        <el-button v-if="overview?.orchestration?.status === 'PAUSED'" size="small" type="primary" @click="orchestrationAction('resume')">恢复</el-button>
      </div>
    </div>

    <el-tabs v-model="activeTab">
      <!-- ===== 总览 ===== -->
      <el-tab-pane label="制作总览" name="overview">
        <div class="stat-grid" style="grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); margin-bottom: 14px">
          <div class="stat-card"><div class="num" style="font-size: 19px">{{ overview?.durations?.target_seconds ?? 0 }}s</div><div class="label">目标时长</div></div>
          <div class="stat-card"><div class="num" style="font-size: 19px">{{ overview?.durations?.planned_seconds ?? 0 }}s</div><div class="label">计划时长</div></div>
          <div class="stat-card"><div class="num" style="font-size: 19px">{{ overview?.durations?.generated_seconds ?? 0 }}s</div><div class="label">已生成时长</div></div>
          <div class="stat-card"><div class="num" style="font-size: 19px">{{ overview?.durations?.approved_seconds ?? 0 }}s</div><div class="label">审核通过时长</div></div>
          <div class="stat-card"><div class="num" style="font-size: 19px">{{ overview?.durations?.timeline_seconds ?? 0 }}s</div><div class="label">时间线时长</div></div>
        </div>

        <div style="display: grid; grid-template-columns: 1.2fr 1fr; gap: 14px">
          <div class="wb-card">
            <h3>生产进度（{{ overview?.progress?.total ?? 0 }} 镜头）</h3>
            <el-progress :percentage="overview?.progress?.total ? Math.round(((overview.progress.succeeded + overview.progress.failed) / overview.progress.total) * 100) : 0" :stroke-width="12" />
            <div style="display: flex; gap: 14px; margin-top: 12px; flex-wrap: wrap; font-size: 12.5px">
              <span><el-tag size="small" type="success">APPROVED {{ overview?.progress?.succeeded ?? 0 }}</el-tag></span>
              <span><el-tag size="small" type="warning">待审核 {{ overview?.progress?.needs_review ?? 0 }}</el-tag></span>
              <span><el-tag size="small" type="primary">执行中 {{ overview?.progress?.running ?? 0 }}</el-tag></span>
              <span><el-tag size="small" type="danger">失败 {{ overview?.progress?.failed ?? 0 }}</el-tag></span>
              <span><el-tag size="small" type="info">待调度 {{ overview?.progress?.pending ?? 0 }}</el-tag></span>
            </div>
            <el-divider style="margin: 12px 0" />
            <div v-if="overview?.orchestration" style="font-size: 12.5px; color: var(--wb-text-dim)">
              编排任务 {{ overview.orchestration.id.slice(0, 14) }} ·
              <el-tag size="small" :type="overview.orchestration.status === 'RUNNING' ? 'primary' : overview.orchestration.status === 'PAUSED' ? 'warning' : 'success'">{{ overview.orchestration.status }}</el-tag>
              · 已提交 {{ overview.orchestration.submitted_shots }} / blocked {{ overview.orchestration.blocked_shots }}
            </div>
            <div v-else style="font-size: 12.5px; color: var(--wb-text-faint)">暂无编排任务（确认计划后点击"开始批量生成"）</div>
          </div>

          <div class="wb-card">
            <h3>生成策略（能力驱动）</h3>
            <div v-for="s in strategies" :key="s.strategy" style="display: flex; justify-content: space-between; padding: 5px 0; font-size: 12.5px">
              <span class="mono">{{ s.strategy }}</span>
              <el-tag size="small" :type="s.available ? 'success' : 'info'">{{ s.available ? '可用' : '不可用' }}</el-tag>
            </div>
            <div style="font-size: 11px; color: var(--wb-text-faint); margin-top: 6px">策略由模型能力注册驱动，不支持的操作不展示为可用（PRD §5.3）。</div>
          </div>
        </div>

        <div class="wb-card" style="margin-top: 14px">
          <h3>交付 / 导出记录</h3>
          <el-table :data="renders" size="small" empty-text="暂无渲染记录">
            <el-table-column label="时间" width="95">
              <template #default="{ row }">{{ new Date(row.created_at).toLocaleTimeString('zh-CN') }}</template>
            </el-table-column>
            <el-table-column label="时间线版本" width="90">
              <template #default="{ row }">v{{ row.timeline_version_no }}</template>
            </el-table-column>
            <el-table-column label="规格" width="130">
              <template #default="{ row }">{{ row.render_profile_json.resolution }} {{ row.render_profile_json.width }}×{{ row.render_profile_json.height }}@{{ row.render_profile_json.fps }}</template>
            </el-table-column>
            <el-table-column label="状态" width="110">
              <template #default="{ row }"><el-tag size="small" :type="row.status === 'Succeeded' ? 'success' : row.status === 'Failed' ? 'danger' : 'primary'">{{ row.status }}</el-tag></template>
            </el-table-column>
            <el-table-column prop="stage" label="阶段" min-width="140" />
            <el-table-column label="产物" min-width="140">
              <template #default="{ row }">
                <MediaPreview
                  v-if="row.output_media_id"
                  :storage-uri="mediaMap[row.output_media_id]"
                  media-type="video"
                  height="56px"
                  :title="`成片 ${row.shot_code ?? ''}`" />
                <span v-else style="color: var(--wb-text-faint); font-size: 11px">{{ row.error_message?.slice(0, 40) ?? '—' }}</span>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- ===== 计划 ===== -->
      <el-tab-pane :label="`剧本与计划（${shots.length} 镜头）`" name="plan">
        <div class="wb-card" v-if="overview?.plan">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px">
            <h3 style="margin: 0">Plan Version v{{ overview.plan.version_no }}（{{ overview.plan.status }}）</h3>
            <span style="font-size: 12px; color: var(--wb-text-dim)">
              计划 {{ fmtDur(overview.plan.planned_duration_frames) }} / 目标 {{ fmtDur(overview.plan.target_duration_frames) }}
              <el-tag size="small" :type="Math.abs(overview.plan.planned_duration_frames - overview.plan.target_duration_frames) / Math.max(1, overview.plan.target_duration_frames) > 0.05 ? 'danger' : 'success'">
                偏差 {{ (((overview.plan.planned_duration_frames - overview.plan.target_duration_frames) / Math.max(1, overview.plan.target_duration_frames)) * 100).toFixed(1) }}%
              </el-tag>
            </span>
          </div>
          <div style="font-size: 12.5px; color: var(--wb-text-dim); margin-bottom: 10px">{{ overview.plan.plan_json?.synopsis }}</div>
          <div style="display: flex; gap: 8px; margin-bottom: 10px">
            <el-button size="small" @click="addShot">+ 加镜头</el-button>
            <el-button size="small" @click="validatePlan">校验计划</el-button>
            <el-button size="small" type="primary" :disabled="overview.plan.status === 'confirmed'" @click="confirmPlan">确认锁定</el-button>
          </div>

          <div v-for="su in sceneUnits" :key="su.id" style="margin-bottom: 14px">
            <div style="display: flex; justify-content: space-between; padding: 6px 10px; background: var(--wb-panel-2); border-radius: 8px; font-size: 13px">
              <b>{{ su.title }}</b>
              <span style="color: var(--wb-text-dim)">{{ su.environment_state_json?.time_of_day }} · {{ fmtDur(su.planned_duration_frames) }}</span>
            </div>
            <el-table :data="shots.filter((s) => s.scene_unit_id === su.id)" size="small" style="margin-top: 6px">
              <el-table-column prop="shot_code" label="#" width="80" />
              <el-table-column label="景别/机位" width="120">
                <template #default="{ row }">{{ row.shot_type }} / {{ row.camera_plan_json?.move ?? '—' }}</template>
              </el-table-column>
              <el-table-column prop="action_prompt" label="动作/内容" min-width="200" show-overflow-tooltip />
              <el-table-column label="对白" min-width="140" show-overflow-tooltip>
                <template #default="{ row }">{{ row.dialogue_json?.text ?? '—' }}</template>
              </el-table-column>
              <el-table-column label="时长(帧)" width="150">
                <template #default="{ row }">
                  <el-input-number :model-value="row.planned_duration_frames" size="small" :step="12" :min="12" style="width: 120px"
                    @change="(v: number) => patchShot(row, v)" />
                </template>
              </el-table-column>
              <el-table-column label="连续性" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.continuity_type === 'CONTINUOUS' ? 'warning' : 'info'" effect="plain">{{ row.continuity_type }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="操作" width="130" fixed="right">
                <template #default="{ row }">
                  <el-button size="small" text type="primary" @click="splitShot(row)">拆分</el-button>
                  <el-button size="small" text type="danger" @click="removeShot(row)">删</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </div>
        <el-empty v-else description="还没有制作计划 — 点击右上角「AI 生成计划」" />
      </el-tab-pane>

      <!-- ===== 镜头生成 ===== -->
      <el-tab-pane label="镜头生成与审核" name="shots">
        <div class="stat-grid" style="grid-template-columns: repeat(auto-fill, minmax(330px, 1fr))">
          <div v-for="s in shots" :key="s.id" class="wb-card hover-lift" style="margin-bottom: 0">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px">
              <b>{{ s.shot_code }} · {{ s.shot_type }}</b>
              <el-tag size="small" :type="SHOT_TAG[s.status] ?? 'info'">{{ s.status }}</el-tag>
            </div>
            <div style="font-size: 12px; color: var(--wb-text-dim); margin-bottom: 6px">
              {{ s.action_prompt }}<template v-if="s.dialogue_json?.text">｜对白：「{{ s.dialogue_json.text }}」</template>
            </div>
            <div style="font-size: 11px; color: var(--wb-text-faint); margin-bottom: 8px">
              {{ fmtDur(s.planned_duration_frames) }} · {{ s.continuity_type }}
            </div>
            <!-- 当前采用版本预览 -->
            <div v-if="genVideoMedia((gensByShot[s.id] ?? []).find((g) => g.selected_flag) ?? (gensByShot[s.id] ?? [])[0])" style="margin-bottom: 8px">
              <MediaPreview
                :storage-uri="mediaUri(genVideoMedia((gensByShot[s.id] ?? []).find((g) => g.selected_flag) ?? (gensByShot[s.id] ?? [])[0]))"
                media-type="video" height="130px" />
            </div>
            <!-- Generation 版本列表 -->
            <div v-for="g in gensByShot[s.id] ?? []" :key="g.id" style="border-top: 1px solid var(--wb-border); padding: 6px 0; font-size: 12px">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap">
                <span>
                  <span class="mono">G{{ g.generation_no }}</span>
                  <el-tag size="small" style="margin-left: 6px" effect="plain">{{ g.strategy }}</el-tag>
                  <el-tag size="small" :type="SHOT_TAG[g.status] ?? 'info'" style="margin-left: 4px">{{ g.status }}</el-tag>
                  <el-tag v-if="g.selected_flag" size="small" type="success" style="margin-left: 4px">采用中</el-tag>
                </span>
                <span style="display: flex; gap: 2px">
                  <el-button v-if="['FAILED', 'REJECTED', 'CANCELLED'].includes(g.status)" size="small" text type="warning" style="padding: 0" @click="retryGeneration(g)">重试</el-button>
                  <el-button v-if="g.status === 'NEEDS_REVIEW'" size="small" text type="success" style="padding: 0" @click="openReview(g, 'approve')">通过</el-button>
                  <el-button v-if="g.status === 'NEEDS_REVIEW'" size="small" text type="danger" style="padding: 0" @click="openReview(g, 'reject')">驳回</el-button>
                  <el-button v-if="g.status === 'NEEDS_REVIEW' && g.qc?.status === 'REVIEW'" size="small" text style="padding: 0" @click="openReview(g, 'exempt')">豁免</el-button>
                </span>
              </div>
              <!-- QC 分维度 -->
              <div v-if="g.qc" style="margin-top: 4px; color: var(--wb-text-faint); font-size: 11px">
                QC {{ g.qc.status }}：
                <span v-for="d in g.qc.dimensions" :key="d.dimension" style="margin-right: 8px">
                  {{ d.dimension }}<el-tag size="small" effect="plain" style="margin-left: 2px; padding: 0 4px"
                    :type="d.status === 'PASS' ? 'success' : d.status === 'FAIL' ? 'danger' : d.status === 'REVIEW' ? 'warning' : 'info'">{{ d.status }}</el-tag>
                </span>
              </div>
              <div v-if="g.attempt?.error_message" style="color: var(--wb-danger); font-size: 11px; margin-top: 2px">{{ g.attempt.error_message }}</div>
            </div>
            <!-- 生成按钮 -->
            <div style="display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap">
              <el-button size="small" type="primary" :disabled="!strategyAvailable('T2V')" @click="generateShot(s, 'T2V')">T2V 生成</el-button>
              <el-button size="small" :disabled="!strategyAvailable('I2V')" @click="generateShot(s, 'I2V')">I2V（先出首帧）</el-button>
              <el-tooltip :disabled="strategyAvailable('EXTEND')" content="模型未注册 Extend 能力（V1.1）">
                <el-button size="small" :disabled="!strategyAvailable('EXTEND')">续写</el-button>
              </el-tooltip>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <!-- ===== 连续性 ===== -->
      <el-tab-pane label="连续性管理" name="continuity">
        <el-alert type="info" :closable="false" style="margin-bottom: 12px"
          title="CUT 允许重新构图但继承身份/服装/道具；CONTINUOUS 全量继承动作与机位方向。状态快照随计划确认固化，修改上游镜头时下游标记需复核。" />
        <div class="wb-card">
          <el-table :data="shots.filter((s) => s.status !== 'CANCELLED')" size="small">
            <el-table-column prop="shot_code" label="镜头" width="80" />
            <el-table-column label="关系" width="110">
              <template #default="{ row }">
                <el-tag size="small" :type="row.continuity_type === 'CONTINUOUS' ? 'warning' : 'info'" effect="plain">{{ row.continuity_type }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="Pre-State（继承）" min-width="260">
              <template #default="{ row }">
                <span style="font-size: 11px; color: var(--wb-text-dim)">{{ stateSummary(stateByShot[row.id]?.pre) }}</span>
              </template>
            </el-table-column>
            <el-table-column prop="continuity_note" label="说明" min-width="200" show-overflow-tooltip />
          </el-table>
        </div>
        <div class="wb-card" v-for="s in shots.filter((x) => x.continuity_type === 'CONTINUOUS' || x.continuity_type === 'EXTEND')" :key="s.id">
          <h3>{{ s.shot_code }} · {{ s.continuity_type }} 链路状态快照</h3>
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px">
            <div>
              <div style="font-size: 11px; color: var(--wb-text-faint); margin-bottom: 4px">Pre-State（入口状态）</div>
              <pre style="font-size: 10.5px; color: var(--wb-text-dim); margin: 0; white-space: pre-wrap; background: var(--wb-panel-2); padding: 8px; border-radius: 6px">{{ JSON.stringify(stateByShot[s.id]?.pre?.state_json ?? {}, null, 1).slice(0, 600) }}</pre>
            </div>
            <div>
              <div style="font-size: 11px; color: var(--wb-text-faint); margin-bottom: 4px">Post-State（出口状态）</div>
              <pre style="font-size: 10.5px; color: var(--wb-text-dim); margin: 0; white-space: pre-wrap; background: var(--wb-panel-2); padding: 8px; border-radius: 6px">{{ JSON.stringify(stateByShot[s.id]?.post?.state_json ?? {}, null, 1).slice(0, 600) }}</pre>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <!-- ===== 时间线 ===== -->
      <el-tab-pane label="时间线与导出" name="timeline">
        <div class="toolbar">
          <el-button size="small" type="primary" @click="assemble">从已审核镜头装配</el-button>
          <el-button size="small" @click="preflight">渲染预检</el-button>
          <el-button size="small" type="success" @click="render">渲染导出 MP4</el-button>
          <el-button size="small" @click="dialogueDialog = true">+ 对白</el-button>
          <span style="font-size: 12px; color: var(--wb-text-dim)">时间线 {{ timeline?.duration_frames }} 帧（{{ ((timeline?.duration_frames ?? 0) / fps).toFixed(1) }}s）· v{{ timeline?.version_no }}</span>
        </div>

        <div class="wb-card">
          <h3>视频轨片段（{{ videoClips.length }}）</h3>
          <el-table :data="videoClips" size="small">
            <el-table-column label="顺序" width="60">
              <template #default="{ row }">{{ videoClips.indexOf(row) + 1 }}</template>
            </el-table-column>
            <el-table-column label="标签" width="90">
              <template #default="{ row }">{{ row.clip_props_json?.label ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="Generation" width="150">
              <template #default="{ row }"><span class="mono" style="font-size: 11px">{{ row.source_generation_id?.slice(0, 14) }}</span></template>
            </el-table-column>
            <el-table-column label="时间线起点(帧)" width="160">
              <template #default="{ row }">
                <el-input-number :model-value="row.timeline_start_frame" size="small" :step="12" :min="0" style="width: 130px" @change="(v: number) => patchClip(row, 'timeline_start_frame', v)" />
              </template>
            </el-table-column>
            <el-table-column label="入点(帧)" width="150">
              <template #default="{ row }">
                <el-input-number :model-value="row.source_in_frame" size="small" :step="12" :min="0" style="width: 120px" @change="(v: number) => patchClip(row, 'source_in_frame', v)" />
              </template>
            </el-table-column>
            <el-table-column label="出点(帧)" width="150">
              <template #default="{ row }">
                <el-input-number :model-value="row.source_out_frame" size="small" :step="12" style="width: 120px" @change="(v: number) => patchClip(row, 'source_out_frame', v)" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="70" fixed="right">
              <template #default="{ row }"><el-button size="small" text type="danger" @click="removeClip(row)">移除</el-button></template>
            </el-table-column>
          </el-table>
        </div>

        <div class="wb-card">
          <h3>对白 / 音频段（{{ audioSegs.length }}）</h3>
          <el-table :data="audioSegs" size="small" empty-text="暂无音频段 — 添加对白后生成 TTS，渲染时按帧位置混音">
            <el-table-column label="类型" width="90">
              <template #default="{ row }"><el-tag size="small" effect="plain">{{ row.audio_type }}</el-tag></template>
            </el-table-column>
            <el-table-column prop="text" label="文本" min-width="200" show-overflow-tooltip />
            <el-table-column label="起点" width="90">
              <template #default="{ row }">{{ (row.start_frame / fps).toFixed(1) }}s</template>
            </el-table-column>
            <el-table-column label="状态" width="100">
              <template #default="{ row }">
                <el-tag size="small" :type="row.status === 'ready' ? 'success' : row.status === 'failed' ? 'danger' : 'info'">{{ row.status }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="110" fixed="right">
              <template #default="{ row }">
                <el-button v-if="row.status === 'draft'" size="small" text type="primary" @click="genTts(row)">生成 TTS</el-button>
                <audio v-if="row.media_id" :src="`/media/${mediaUri(row.media_id)?.replace(/^media\//, '') ?? ''}`" controls style="height: 30px" />
              </template>
            </el-table-column>
          </el-table>
        </div>

        <div class="wb-card">
          <h3>渲染任务（{{ renders.length }}）</h3>
          <el-table :data="renders" size="small" empty-text="暂无渲染任务">
            <el-table-column label="时间" width="95">
              <template #default="{ row }">{{ new Date(row.created_at).toLocaleTimeString('zh-CN') }}</template>
            </el-table-column>
            <el-table-column label="状态" width="100">
              <template #default="{ row }"><el-tag size="small" :type="row.status === 'Succeeded' ? 'success' : row.status === 'Failed' ? 'danger' : 'primary'">{{ row.status }}</el-tag></template>
            </el-table-column>
            <el-table-column label="进度" min-width="150">
              <template #default="{ row }"><el-progress :percentage="row.progress" :stroke-width="8" /></template>
            </el-table-column>
            <el-table-column prop="stage" label="阶段" min-width="150" />
            <el-table-column label="结果" min-width="180">
              <template #default="{ row }">
                <span v-if="row.error_message" style="color: var(--wb-danger); font-size: 11px">{{ row.error_message.slice(0, 60) }}</span>
                <MediaPreview
                  v-else-if="row.output_media_id"
                  :storage-uri="mediaUri(row.output_media_id)"
                  media-type="video"
                  height="60px"
                  :title="`产物 ${row.shot_code ?? ''}`" />
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>
    </el-tabs>

    <!-- AI 生成计划对话框 -->
    <el-dialog v-model="planDialog" title="AI 生成制作计划" width="640">
      <el-form label-width="100" size="small">
        <el-form-item label="创作简报"><el-input v-model="planForm.brief" type="textarea" :rows="3" /></el-form-item>
        <el-form-item label="绑定角色">
          <el-select v-model="planForm.character_ids" multiple style="width: 100%" placeholder="选择项目角色">
            <el-option v-for="c in characters" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="绑定场景">
          <el-select v-model="planForm.scene_ids" multiple style="width: 100%">
            <el-option v-for="s in scenesLib" :key="s.id" :label="s.name" :value="s.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="绑定资产">
          <el-select v-model="planForm.asset_ids" multiple style="width: 100%">
            <el-option v-for="a in assetsLib" :key="a.id" :label="a.name" :value="a.id" />
          </el-select>
        </el-form-item>
        <el-alert type="info" :closable="false" title="生成后进入草稿计划：可调整镜头时长/拆分/删除，校验通过并确认后锁定 Plan Version。" />
      </el-form>
      <template #footer>
        <el-button @click="planDialog = false">取消</el-button>
        <el-button type="primary" :loading="planGenerating" @click="generatePlan">生成计划</el-button>
      </template>
    </el-dialog>

    <!-- 审核对话框 -->
    <el-dialog v-model="reviewDialog" :title="{ approve: '审核通过', reject: '驳回生成版本', exempt: '豁免检查项' }[reviewForm.action]" width="520">
      <div v-if="reviewForm.generation?.qc" style="margin-bottom: 12px">
        <div style="font-size: 12px; color: var(--wb-text-dim); margin-bottom: 6px">自动 QC 结果：</div>
        <div v-for="d in reviewForm.generation.qc.dimensions" :key="d.dimension" style="font-size: 12px; display: flex; justify-content: space-between; padding: 3px 0">
          <span>{{ d.dimension }}<span style="color: var(--wb-text-faint)">（置信度 {{ d.confidence ?? '—' }}）</span></span>
          <el-tag size="small" :type="d.status === 'PASS' ? 'success' : d.status === 'FAIL' ? 'danger' : d.status === 'REVIEW' ? 'warning' : 'info'">{{ d.status }}</el-tag>
        </div>
      </div>
      <el-input v-model="reviewForm.reason" type="textarea" :rows="2"
        :placeholder="reviewForm.action === 'reject' ? '驳回原因（必填，将记录到审核历史）' : '备注（可选）'" />
      <template #footer>
        <el-button @click="reviewDialog = false">取消</el-button>
        <el-button type="primary" @click="submitReview">确认{{ { approve: '通过', reject: '驳回', exempt: '豁免' }[reviewForm.action] }}</el-button>
      </template>
    </el-dialog>

    <!-- 对白对话框 -->
    <el-dialog v-model="dialogueDialog" title="添加对白段" width="520">
      <el-form label-width="90" size="small">
        <el-form-item label="对白文本"><el-input v-model="dialogueForm.text" type="textarea" :rows="2" /></el-form-item>
        <el-form-item label="角色">
          <el-select v-model="dialogueForm.character_id" clearable style="width: 200px">
            <el-option v-for="c in characters" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="起点(秒)"><el-input-number v-model="dialogueForm.start_seconds" :min="0" :step="0.5" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogueDialog = false">取消</el-button>
        <el-button type="primary" @click="addDialogue">添加</el-button>
      </template>
    </el-dialog>
  </div>
</template>
