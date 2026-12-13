<script setup lang="ts">
/**
 * 剪辑台：轨道/片段拖拽/修剪/拆分/音量/字幕/导出。
 * 编辑决策只保存引用与入出点，源素材不被覆盖；导出由 FFmpeg 渲染。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, mediaUrl, type ListResult } from '@/api/client';
import type { GenerationTask, MediaAsset, Timeline, TimelineClip } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

// 当前项目来自全局项目 store（顶栏切换器）
const projectStore = useProjectStore();
const route = useRoute();
const router = useRouter();
const projects = computed(() => projectStore.projects);
const projectId = computed(() => projectStore.currentId);
const requestedTimelineId = computed(() => typeof route.query.timeline_id === 'string' ? route.query.timeline_id : '');
const timelines = ref<Timeline[]>([]);
const current = ref<Timeline | null>(null);
const loadingTimeline = ref(false);
const timelineError = ref('');
const mediaMap = ref<Record<string, MediaAsset>>({});
const mediaList = ref<MediaAsset[]>([]);
const selectedClipId = ref<string | null>(null);
const playhead = ref(0);
const pxPerSec = ref(60);
const exporting = ref(false);
const exportResult = ref<{ url: string; size: number } | null>(null);
const previewUrl = ref<string | null>(null);
const previewVisible = ref(false);
const timelinePreviewVideo = ref<HTMLVideoElement | null>(null);
const timelinePreviewSource = ref<string | null>(null);
const timelinePlaying = ref(false);
const timelinePreviewError = ref('');
let linkedProjectId = '';
let exportRun = 0;
let previewSyncRun = 0;
let playbackFrameId = 0;
let playbackStartedAt = 0;
let playbackStartPosition = 0;

let dragging: { clipId: string; kind: 'move' | 'trimIn' | 'trimOut'; startX: number; origPos: number; origIn: number; origOut: number } | null = null;

const timelineLen = computed(() => {
  let max = 10;
  for (const t of current.value?.tracks ?? []) {
    for (const c of t.clips) max = Math.max(max, c.position + (c.source_out - c.source_in));
  }
  return max + 4;
});

const videoTrack = computed(() => current.value?.tracks.find((t) => t.kind === 'video'));
const subtitleTrack = computed(() => current.value?.tracks.find((t) => t.kind === 'subtitle'));
const activePreviewClip = computed(() => videoTrack.value?.clips.find((clip) => (
  playhead.value >= clip.position && playhead.value < clip.position + clipDuration(clip)
)) ?? null);
const activePreviewSource = computed(() => {
  const clip = activePreviewClip.value;
  const media = clip ? mediaOf(clip.source_media_id) : undefined;
  return media ? mediaUrl(media.storage_uri) : null;
});
const activePreviewSignature = computed(() => {
  const clip = activePreviewClip.value;
  if (!clip) return '';
  return [clip.id, clip.position, clip.source_in, clip.source_out, activePreviewSource.value ?? ''].join('|');
});
const videoTrackEnd = computed(() => (videoTrack.value?.clips ?? []).reduce(
  (end, clip) => Math.max(end, clip.position + clipDuration(clip)),
  0,
));
const selectedClip = computed<TimelineClip | null>(() => {
  for (const t of current.value?.tracks ?? []) {
    const c = t.clips.find((x) => x.id === selectedClipId.value);
    if (c) return c;
  }
  return null;
});

async function loadMedia() {
  const res = await api.get<ListResult<MediaAsset>>('/media?page_size=500');
  const map: Record<string, MediaAsset> = {};
  for (const m of res.items) map[m.id] = m;
  mediaMap.value = map;
  mediaList.value = res.items.filter((m) => ['video', 'audio'].includes(m.media_type));
}

function chooseTimeline(id?: string) {
  return router.replace({ query: { ...route.query, timeline_id: id } });
}

watch([() => projectStore.loaded, projectId, requestedTimelineId], async ([loaded, id, requested], [wasLoaded, previousProject, previousRequest], onCleanup) => {
  if (!loaded) return;
  let active = true;
  onCleanup(() => { active = false; });
  const followsLink = id === linkedProjectId;
  linkedProjectId = '';

  pauseTimelinePlayback();
  current.value = null;
  timelinePreviewSource.value = null;
  timelinePreviewError.value = '';
  timelines.value = [];
  selectedClipId.value = null;
  timelineError.value = '';
  exportResult.value = null;
  exporting.value = false;
  exportRun += 1;
  playhead.value = 0;
  previewVisible.value = false;
  onMouseUp();

  loadingTimeline.value = true;
  try {
    if (wasLoaded && id !== previousProject && requested && requested === previousRequest && !followsLink) {
      await chooseTimeline();
      return;
    }
    const items = id ? (await api.get<ListResult<Timeline>>(`/timelines?project_id=${encodeURIComponent(id)}`)).items : [];
    if (!active) return;
    timelines.value = items;
    if (!requested || items.some((timeline) => timeline.id === requested)) {
      current.value = (requested ? items.find((timeline) => timeline.id === requested) : items[0]) ?? null;
      return;
    }

    const linked = await api.get<Timeline>(`/timelines/${encodeURIComponent(requested)}`);
    if (!active) return;
    if (linked.project_id === id) {
      timelines.value.push(linked);
      current.value = linked;
    } else {
      if (!projects.value.some((project) => project.id === linked.project_id)) throw new Error('时间线所属项目不存在');
      linkedProjectId = linked.project_id;
      projectStore.switchTo(linked.project_id);
    }
  } catch (e) {
    if (active) timelineError.value = (e as Error).message;
  } finally {
    if (active) loadingTimeline.value = false;
  }
}, { immediate: true });

function mediaOf(id: string): MediaAsset | undefined {
  return mediaMap.value[id];
}

function clipDuration(c: TimelineClip): number {
  return Math.max(0.1, c.source_out - c.source_in);
}

function clipStyle(c: TimelineClip): Record<string, string> {
  const m = mediaOf(c.source_media_id);
  const hue = m ? (m.filename.length * 37) % 360 : 210;
  return {
    left: `${c.position * pxPerSec.value}px`,
    width: `${clipDuration(c) * pxPerSec.value}px`,
    background: `hsla(${hue}, 40%, 30%, 0.9)`,
    border: selectedClipId.value === c.id ? '2px solid #5b8cff' : '1px solid rgba(255,255,255,.15)',
  };
}

// ---------- 编辑操作 ----------

function addClip(m: MediaAsset) {
  if (!current.value) return;
  const track = m.media_type === 'audio' ? current.value.tracks.find((t) => t.kind === 'audio') : videoTrack.value;
  if (!track) {
    ElMessage.warning(m.media_type === 'audio' ? '当前时间线没有音频轨' : '当前时间线没有视频轨');
    return;
  }
  const end = track.clips.reduce((mx, c) => Math.max(mx, c.position + clipDuration(c)), 0);
  const clip: TimelineClip = {
    id: `clip_${Math.random().toString(36).slice(2, 8)}`,
    source_media_id: m.id,
    source_in: 0,
    source_out: Math.min(m.duration ?? 4, 30),
    position: Math.round(end * 10) / 10,
    volume: 1,
  };
  track.clips.push(clip);
  selectedClipId.value = clip.id;
}

function removeClip() {
  if (!current.value || !selectedClipId.value) return;
  for (const t of current.value.tracks) t.clips = t.clips.filter((c) => c.id !== selectedClipId.value);
  selectedClipId.value = null;
}

function splitSelected() {
  const c = selectedClip.value;
  if (!c || !current.value) return;
  if (playhead.value <= c.position + 0.1 || playhead.value >= c.position + clipDuration(c) - 0.1) {
    ElMessage.warning('播放头不在片段内部，无法拆分');
    return;
  }
  const offset = playhead.value - c.position;
  const right: TimelineClip = {
    ...c,
    id: `clip_${Math.random().toString(36).slice(2, 8)}`,
    source_in: c.source_in + offset,
    position: playhead.value,
  };
  c.source_out = c.source_in + offset;
  const track = current.value.tracks.find((t) => t.clips.some((x) => x.id === c.id));
  track?.clips.push(right);
  selectedClipId.value = right.id;
}

function onClipMouseDown(ev: MouseEvent, clip: TimelineClip, kind: 'move' | 'trimIn' | 'trimOut') {
  ev.stopPropagation();
  ev.preventDefault();
  pauseTimelinePlayback();
  selectedClipId.value = clip.id;
  dragging = { clipId: clip.id, kind, startX: ev.clientX, origPos: clip.position, origIn: clip.source_in, origOut: clip.source_out };
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);
}

function onMouseMove(ev: MouseEvent) {
  if (!dragging || !current.value) return;
  const dt = (ev.clientX - dragging.startX) / pxPerSec.value;
  for (const t of current.value.tracks) {
    const c = t.clips.find((x) => x.id === dragging!.clipId);
    if (!c) continue;
    if (dragging.kind === 'move') {
      c.position = Math.max(0, Math.round((dragging.origPos + dt) * 10) / 10);
    } else if (dragging.kind === 'trimIn') {
      const newIn = Math.min(dragging.origOut - 0.2, Math.max(0, dragging.origIn + dt));
      c.position = Math.max(0, Math.round((dragging.origPos + (newIn - dragging.origIn)) * 10) / 10);
      c.source_in = Math.round(newIn * 100) / 100;
    } else {
      c.source_out = Math.round(Math.max(dragging.origIn + 0.2, dragging.origOut + dt) * 100) / 100;
    }
  }
}

function onMouseUp() {
  dragging = null;
  window.removeEventListener('mousemove', onMouseMove);
  window.removeEventListener('mouseup', onMouseUp);
}

function onLaneClick(ev: MouseEvent) {
  const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
  pauseTimelinePlayback();
  playhead.value = Math.max(0, Math.round(((ev.clientX - rect.left) / pxPerSec.value) * 10) / 10);
}

async function syncTimelinePreview() {
  const run = ++previewSyncRun;
  await nextTick();
  const video = timelinePreviewVideo.value;
  const clip = activePreviewClip.value;
  if (!video) return;
  if (!clip) {
    video.pause();
    return;
  }
  if (!activePreviewSource.value || video.getAttribute('src') !== timelinePreviewSource.value) return;
  if (video.readyState < 1 || run !== previewSyncRun) return;

  const target = Math.max(0, clip.source_in + playhead.value - clip.position);
  try {
    if (Math.abs(video.currentTime - target) > 0.04) video.currentTime = target;
  } catch {
    timelinePreviewError.value = '无法定位到当前片段的预览时间';
    return;
  }
  if (timelinePlaying.value) {
    void video.play().catch(() => {
      if (!timelinePlaying.value || run !== previewSyncRun) return;
      timelinePreviewError.value = '当前素材无法在浏览器中播放';
      pauseTimelinePlayback();
    });
  }
}

function startPlaybackFrame(now: number) {
  if (!timelinePlaying.value) return;
  const position = playbackStartPosition + (now - playbackStartedAt) / 1000;
  if (position >= videoTrackEnd.value) {
    playhead.value = videoTrackEnd.value;
    pauseTimelinePlayback();
    return;
  }
  playhead.value = position;
  playbackFrameId = window.requestAnimationFrame(startPlaybackFrame);
}

function pauseTimelinePlayback() {
  timelinePlaying.value = false;
  if (playbackFrameId) window.cancelAnimationFrame(playbackFrameId);
  playbackFrameId = 0;
  timelinePreviewVideo.value?.pause();
}

async function toggleTimelinePlayback() {
  if (timelinePlaying.value) {
    pauseTimelinePlayback();
    return;
  }
  if (!videoTrack.value?.clips.length) return;
  if (playhead.value >= videoTrackEnd.value) playhead.value = 0;
  timelinePreviewError.value = '';
  playbackStartPosition = playhead.value;
  playbackStartedAt = performance.now();
  timelinePlaying.value = true;
  await nextTick();
  if (!timelinePlaying.value) return;
  void syncTimelinePreview();
  playbackFrameId = window.requestAnimationFrame(startPlaybackFrame);
}

function returnToTimelineStart() {
  pauseTimelinePlayback();
  playhead.value = 0;
}

function onTimelinePreviewLoaded() {
  void syncTimelinePreview();
}

function onTimelinePreviewError() {
  timelinePreviewError.value = '当前素材无法在浏览器中预览';
  if (timelinePlaying.value) pauseTimelinePlayback();
}

watch(activePreviewSignature, (signature) => {
  timelinePreviewError.value = '';
  if (!signature) {
    timelinePreviewVideo.value?.pause();
    return;
  }
  if (activePreviewSource.value) timelinePreviewSource.value = activePreviewSource.value;
  void syncTimelinePreview();
}, { flush: 'post' });

watch(playhead, () => {
  if (!timelinePlaying.value) void syncTimelinePreview();
}, { flush: 'post' });

function previewClip(c: TimelineClip) {
  const m = mediaOf(c.source_media_id);
  if (m) {
    previewUrl.value = mediaUrl(m.storage_uri);
    previewVisible.value = true;
  }
}

async function saveTimeline(silent = false) {
  if (!current.value) return;
  await api.put(`/timelines/${current.value.id}`, { tracks: current.value.tracks, name: current.value.name });
  if (!silent) ElMessage.success('剪辑决策已保存（源素材未被修改）');
}

async function exportTimeline() {
  const timelineId = current.value?.id;
  if (!timelineId || exporting.value) return;
  const run = ++exportRun;
  exporting.value = true;
  exportResult.value = null;
  try {
    await saveTimeline(true);
    if (run !== exportRun) return;
    const r = await api.post<{ task_id: string }>(`/timelines/${timelineId}/render`, {});
    while (run === exportRun) {
      const task = await api.get<GenerationTask>(`/tasks/${r.task_id}`);
      if (run !== exportRun) return;
      if (task.status === 'Succeeded') {
        const mediaId = task.result?.media_id;
        if (typeof mediaId !== 'string') throw new Error('导出任务缺少成片');
        const media = await api.get<MediaAsset>(`/media/${mediaId}`);
        const url = mediaUrl(media.storage_uri);
        if (run !== exportRun || !url) return;
        exportResult.value = { url, size: media.size };
        ElMessage.success('导出完成');
        return;
      }
      if (['Cancelled', 'Failed', 'PartialSucceeded'].includes(task.status)) {
        throw new Error(task.error?.message ?? (task.status === 'Cancelled' ? '导出已取消' : '导出失败'));
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  } catch (e) {
    if (run === exportRun) ElMessage.error((e as Error).message);
  } finally {
    if (run === exportRun) exporting.value = false;
  }
}

function fmt(s: number): string {
  const m = Math.floor(s / 60);
  const sec = (s % 60).toFixed(1);
  return `${String(m).padStart(2, '0')}:${sec.padStart(4, '0')}`;
}

onMounted(() => { void loadMedia().catch((e: Error) => ElMessage.error(e.message)); });
onBeforeUnmount(() => {
  exportRun += 1;
  pauseTimelinePlayback();
  onMouseUp();
});
</script>

<template>
  <div style="display: flex; flex-direction: column; height: calc(100vh - 52px)">
    <!-- 顶部 -->
    <div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 10px 16px; background: var(--wb-panel); border-bottom: 1px solid var(--wb-border)">
      <el-select :model-value="projectId" size="small" style="width: 200px" filterable @update:model-value="projectStore.switchTo(String($event))">
        <el-option v-for="p in projects" :key="p.id" :label="p.name" :value="p.id" :disabled="p.status !== 'active'" />
      </el-select>
      <el-select :model-value="current?.id" size="small" style="width: 220px" placeholder="选择时间线" :loading="loadingTimeline" @update:model-value="chooseTimeline">
        <el-option v-for="t in timelines" :key="t.id" :label="t.name" :value="t.id" />
      </el-select>
      <el-divider direction="vertical" />
      <el-button size="small" :disabled="!selectedClip" @click="splitSelected">拆分（播放头）</el-button>
      <el-button size="small" type="danger" :disabled="!selectedClip" @click="removeClip">删除片段</el-button>
      <span style="font-size: 12px; color: var(--wb-text-dim)">播放头 {{ fmt(playhead) }}</span>
      <div style="flex: 1" />
      <el-button size="small" :disabled="!current" @click="saveTimeline()">保存草稿</el-button>
      <el-button size="small" type="success" :loading="exporting" :disabled="!videoTrack?.clips.length" @click="exportTimeline">导出 MP4（FFmpeg）</el-button>
    </div>

    <div style="flex: 1; display: flex; overflow: hidden">
      <!-- 主编辑区 -->
      <div v-loading="loadingTimeline" style="flex: 1; overflow: auto; padding: 12px">
        <el-alert v-if="timelineError" :title="timelineError" type="error" :closable="false" show-icon />
        <el-empty v-else-if="!current && !loadingTimeline" description="当前项目没有时间线草稿">
          <el-button @click="router.push({ name: 'director' })">返回导演台</el-button>
        </el-empty>
        <div v-if="current">
        <!-- 时间线成片预览 -->
        <section style="margin: 0 auto 16px; max-width: 920px">
          <div style="position: relative; width: 100%; height: min(52vh, 460px); min-height: 220px; display: flex; align-items: center; justify-content: center; overflow: hidden; border-radius: 8px; background: #080a0d; border: 1px solid var(--wb-border)">
            <video v-if="videoTrack?.clips.length && timelinePreviewSource" ref="timelinePreviewVideo" :src="timelinePreviewSource" preload="metadata" playsinline
              style="width: 100%; height: 100%; object-fit: contain" @loadedmetadata="onTimelinePreviewLoaded" @error="onTimelinePreviewError" />
            <div v-if="!activePreviewClip || !activePreviewSource || timelinePreviewError" style="position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 20px; color: var(--wb-text-dim); font-size: 13px; text-align: center; background: #080a0d; pointer-events: none">
              {{ timelinePreviewError || (!videoTrack?.clips.length ? '添加视频片段后可预览时间线' : activePreviewClip ? '当前片段没有可预览的素材' : '播放头位于空白区间') }}
            </div>
          </div>
          <div style="display: flex; gap: 8px; align-items: center; padding-top: 8px">
            <el-button size="small" :type="timelinePlaying ? 'warning' : 'primary'" :disabled="!videoTrack?.clips.length" @click="toggleTimelinePlayback">
              {{ timelinePlaying ? '暂停' : '播放时间线' }}
            </el-button>
            <el-button size="small" :disabled="!videoTrack?.clips.length" @click="returnToTimelineStart">回到开头</el-button>
            <span style="font-variant-numeric: tabular-nums; font-size: 12px; color: var(--wb-text-dim)">{{ fmt(playhead) }} / {{ fmt(videoTrackEnd) }}</span>
            <span v-if="activePreviewClip" style="margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--wb-text-dim)">
              {{ activePreviewClip.source_label || mediaOf(activePreviewClip.source_media_id)?.filename || '当前镜头' }}
            </span>
            <span v-else-if="timelinePlaying" style="margin-left: auto; font-size: 12px; color: var(--wb-text-dim)">空白区间</span>
          </div>
        </section>

        <div :style="{ width: `${90 + timelineLen * pxPerSec}px`, minWidth: '100%' }">
        <!-- 标尺 -->
        <div style="position: relative; height: 22px; margin-left: 90px; border-bottom: 1px solid var(--wb-border)" @click="onLaneClick">
          <div v-for="s in Math.ceil(timelineLen)" :key="s" style="position: absolute; font-size: 10px; color: var(--wb-text-dim)"
            :style="{ left: `${s * pxPerSec}px` }">{{ s }}s</div>
          <div style="position: absolute; top: 0; bottom: -6px; width: 2px; background: #e08080; z-index: 10"
            :style="{ left: `${90 + playhead * pxPerSec - 90}px` }" />
        </div>

        <template v-if="current">
          <!-- 字幕轨 -->
          <div style="display: flex; margin: 8px 0; align-items: flex-start">
            <div style="width: 90px; font-size: 12px; color: var(--wb-text-dim); flex-shrink: 0; padding-top: 8px">字幕轨</div>
            <div style="flex: 1; position: relative; height: 44px; background: var(--wb-panel-2); border-radius: 6px; overflow: hidden" @click.stop="onLaneClick($event)">
              <div v-for="c in subtitleTrack?.clips ?? []" :key="c.id"
                style="position: absolute; top: 4px; height: 36px; border-radius: 4px; background: rgba(236, 201, 75, .25); border: 1px solid rgba(236, 201, 75, .5); font-size: 11px; padding: 2px 6px; overflow: hidden; cursor: grab"
                :style="clipStyle(c)"
                @mousedown.stop="onClipMouseDown($event, c, 'move')"
                @click.stop
                @dblclick.stop="previewClip(c)">
                <input :value="c.subtitle_text" placeholder="字幕内容" style="width: 100%; background: transparent; border: none; color: var(--wb-text); font-size: 11px; outline: none"
                  @click.stop @change="(e: Event) => (c.subtitle_text = (e.target as HTMLInputElement).value)" />
              </div>
              <el-button v-if="(subtitleTrack?.clips.length ?? 0) === 0" size="small" text style="position: absolute; top: 8px; left: 8px"
                @click.stop="subtitleTrack?.clips.push({ id: `clip_${Math.random().toString(36).slice(2,8)}`, source_media_id: '', source_in: playhead, source_out: playhead + 3, position: playhead, subtitle_text: '' })">
                + 添加字幕
              </el-button>
            </div>
          </div>

          <!-- 视频轨 -->
          <div v-for="t in current.tracks.filter((x) => x.kind !== 'subtitle')" :key="t.id" style="display: flex; margin-bottom: 8px; align-items: flex-start">
            <div style="width: 90px; font-size: 12px; color: var(--wb-text-dim); flex-shrink: 0; padding-top: 14px">
              {{ t.name }}
              <div v-if="t.kind === 'video'" style="margin-top: 4px">
                <el-slider v-model="t.volume" :min="0" :max="1" :step="0.1" size="small" style="width: 80px" />
              </div>
            </div>
            <div style="flex: 1; position: relative; height: 64px; background: var(--wb-panel-2); border-radius: 6px; overflow: hidden" @click.stop="onLaneClick($event)">
              <div v-for="c in t.clips" :key="c.id"
                style="position: absolute; top: 6px; height: 52px; border-radius: 6px; overflow: hidden; cursor: grab; display: flex; align-items: center; padding: 0 6px; font-size: 11px"
                :style="clipStyle(c)"
                @mousedown.stop="onClipMouseDown($event, c, 'move')"
                @click.stop
                @dblclick.stop="previewClip(c)">
                <span style="pointer-events: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">
                  <span v-if="c.source_label" :title="c.source_label" style="color: var(--wb-text-dim)">{{ c.source_label }}</span>
                  <span v-else>{{ mediaOf(c.source_media_id)?.filename ?? '?' }}</span>
                  {{ clipDuration(c).toFixed(1) }}s
                </span>
                <span style="position: absolute; left: 0; top: 0; bottom: 0; width: 8px; cursor: w-resize; background: rgba(255,255,255,.25)"
                  @mousedown.stop="onClipMouseDown($event, c, 'trimIn')" />
                <span style="position: absolute; right: 0; top: 0; bottom: 0; width: 8px; cursor: e-resize; background: rgba(255,255,255,.25)"
                  @mousedown.stop="onClipMouseDown($event, c, 'trimOut')" />
              </div>
            </div>
          </div>
        </template>
        </div>
      </div>
      </div>

      <!-- 右侧素材库 + 属性 -->
      <div style="width: 280px; border-left: 1px solid var(--wb-border); background: var(--wb-panel); padding: 12px; overflow-y: auto; flex-shrink: 0">
        <h3 style="margin: 0 0 10px; font-size: 14px">素材库（点击加入时间线）</h3>
        <div v-for="m in mediaList" :key="m.id"
          style="display: flex; align-items: center; gap: 8px; padding: 6px; border: 1px solid var(--wb-border); border-radius: 6px; margin-bottom: 6px; cursor: pointer; font-size: 12px"
          @click="addClip(m)">
          <el-icon><VideoPlay /></el-icon>
          <span style="flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ m.filename }}</span>
          <span style="color: var(--wb-text-dim)">{{ (m.duration ?? 0).toFixed(1) }}s</span>
        </div>

        <template v-if="selectedClip">
          <el-divider content-position="left">片段属性</el-divider>
          <el-form size="small" label-width="60">
            <el-form-item label="位置"><el-input-number v-model="selectedClip.position" :min="0" :step="0.1" style="width: 120px" /></el-form-item>
            <el-form-item label="入点"><el-input-number v-model="selectedClip.source_in" :min="0" :step="0.1" style="width: 120px" /></el-form-item>
            <el-form-item label="出点"><el-input-number v-model="selectedClip.source_out" :min="0" :step="0.1" style="width: 120px" /></el-form-item>
            <el-form-item v-if="selectedClip.source_media_id" label="音量"><el-slider v-model="selectedClip.volume" :min="0" :max="1" :step="0.1" /></el-form-item>
            <el-form-item label="预览"><el-button size="small" @click="previewClip(selectedClip)">播放源片段</el-button></el-form-item>
          </el-form>
        </template>

        <template v-if="exportResult">
          <el-divider content-position="left">导出结果</el-divider>
          <MediaPreview :src="exportResult.url" media-type="video" height="220px" title="导出成片" />
          <div style="font-size: 11px; color: var(--wb-text-dim); margin-top: 6px">
            成片 {{ (exportResult.size / 1024).toFixed(0) }} KB ·
            <a :href="`${exportResult.url}?download=1`" download style="color: #5b8cff">下载 MP4</a>
          </div>
        </template>
      </div>
    </div>

    <!-- 片段预览 -->
    <el-dialog v-model="previewVisible" title="片段预览" width="720" @close="previewUrl = null">
      <video v-if="previewUrl" :src="previewUrl" controls autoplay style="width: 100%" />
    </el-dialog>
  </div>
</template>
