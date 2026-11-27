<script setup lang="ts">
/**
 * 剪辑台：轨道/片段拖拽/修剪/拆分/音量/字幕/导出。
 * 编辑决策只保存引用与入出点，源素材不被覆盖；导出由 FFmpeg 渲染。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, type ListResult } from '@/api/client';
import type { MediaAsset, Timeline, TimelineClip, TimelineTrack } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

// 当前项目来自全局项目 store（顶栏切换器）
const projectStore = useProjectStore();
const projects = computed(() => projectStore.projects);
const projectId = computed(() => projectStore.currentId);
const timelines = ref<Timeline[]>([]);
const current = ref<Timeline | null>(null);
const mediaMap = ref<Record<string, MediaAsset>>({});
const mediaList = ref<MediaAsset[]>([]);
const selectedClipId = ref<string | null>(null);
const playhead = ref(0);
const pxPerSec = ref(60);
const exporting = ref(false);
const exportResult = ref<{ url: string; size: number } | null>(null);
const previewUrl = ref<string | null>(null);
const previewVisible = ref(false);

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
const selectedClip = computed<TimelineClip | null>(() => {
  for (const t of current.value?.tracks ?? []) {
    const c = t.clips.find((x) => x.id === selectedClipId.value);
    if (c) return c;
  }
  return null;
});

async function loadAll() {
  await loadMedia();
  await loadTimelines();
}

async function loadMedia() {
  const res = await api.get<ListResult<MediaAsset>>('/media?page_size=500');
  const map: Record<string, MediaAsset> = {};
  for (const m of res.items) map[m.id] = m;
  mediaMap.value = map;
  mediaList.value = res.items.filter((m) => ['video', 'audio'].includes(m.media_type));
}

async function loadTimelines() {
  const res = await api.get<ListResult<Timeline>>(`/timelines?project_id=${projectId.value}`);
  timelines.value = res.items;
  if (timelines.value.length && !current.value) current.value = timelines.value[0];
}

async function openTimeline(t: Timeline | string) {
  const id = typeof t === 'string' ? t : t.id;
  current.value = await api.get<Timeline>(`/timelines/${id}`);
  selectedClipId.value = null;
  exportResult.value = null;
  playhead.value = 0;
}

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
  const track = current.value.tracks.find((t) => t.kind === (m.media_type === 'audio' ? 'audio' : 'video')) ?? current.value.tracks[0];
  if (!track) return;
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
    ...structuredClone(c),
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
  playhead.value = Math.max(0, Math.round(((ev.clientX - rect.left) / pxPerSec.value) * 10) / 10);
}

function previewClip(c: TimelineClip) {
  const m = mediaOf(c.source_media_id);
  if (m) {
    previewUrl.value = `/media/${m.storage_uri.replace(/^media\//, '')}`;
    previewVisible.value = true;
  }
}

async function saveTimeline(silent = false) {
  if (!current.value) return;
  await api.put(`/timelines/${current.value.id}`, { tracks: current.value.tracks, name: current.value.name });
  if (!silent) ElMessage.success('剪辑决策已保存（源素材未被修改）');
}

async function exportTimeline() {
  if (!current.value) return;
  exporting.value = true;
  exportResult.value = null;
  try {
    await saveTimeline(true);
    const r = await api.post<{ task_id: string }>(`/timelines/${current.value.id}/render`, {});
    const timer = setInterval(async () => {
      const t = await api.get<{ status: string; result?: { media_id: string }; error?: { message: string } }>(`/tasks/${r.task_id}`);
      if (['Succeeded', 'Failed'].includes(t.status)) {
        clearInterval(timer);
        exporting.value = false;
        if (t.status === 'Succeeded' && t.result?.media_id) {
          const m = await api.get<MediaAsset>(`/media/${t.result.media_id}`);
          exportResult.value = { url: `/media/${m.storage_uri.replace(/^media\//, '')}?download=1`, size: m.size };
          ElMessage.success('导出完成');
        } else {
          ElMessage.error(t.error?.message ?? '导出失败');
        }
      }
    }, 2000);
  } catch (e) {
    ElMessage.error((e as Error).message);
    exporting.value = false;
  }
}

function fmt(s: number): string {
  const m = Math.floor(s / 60);
  const sec = (s % 60).toFixed(1);
  return `${String(m).padStart(2, '0')}:${sec.padStart(4, '0')}`;
}

onMounted(async () => {
  if (!projectStore.loaded) await projectStore.load();
  await loadAll();
});
// 跟随全局当前项目：切换项目后重载时间线
watch(projectId, () => {
  current.value = null;
  void loadTimelines();
});
onBeforeUnmount(() => {
  window.removeEventListener('mousemove', onMouseMove);
  window.removeEventListener('mouseup', onMouseUp);
});
</script>

<template>
  <div style="display: flex; flex-direction: column; height: calc(100vh - 52px)">
    <!-- 顶部 -->
    <div style="display: flex; gap: 10px; align-items: center; padding: 10px 16px; background: var(--wb-panel); border-bottom: 1px solid var(--wb-border)">
      <el-select :model-value="projectId" size="small" style="width: 200px" filterable @update:model-value="projectStore.switchTo(String($event))">
        <el-option v-for="p in projects" :key="p.id" :label="p.name" :value="p.id" :disabled="p.status !== 'active'" />
      </el-select>
      <el-select :model-value="current" size="small" style="width: 220px" value-key="id" placeholder="选择时间线" @update:model-value="openTimeline">
        <el-option v-for="t in timelines" :key="t.id" :label="t.name" :value="t" />
      </el-select>
      <el-divider direction="vertical" />
      <el-button size="small" :disabled="!selectedClip" @click="splitSelected">拆分（播放头）</el-button>
      <el-button size="small" type="danger" :disabled="!selectedClip" @click="removeClip">删除片段</el-button>
      <span style="font-size: 12px; color: var(--wb-text-dim)">播放头 {{ fmt(playhead) }}</span>
      <div style="flex: 1" />
      <el-button size="small" @click="saveTimeline()">保存草稿</el-button>
      <el-button size="small" type="success" :loading="exporting" @click="exportTimeline">导出 MP4（FFmpeg）</el-button>
    </div>

    <div style="flex: 1; display: flex; overflow: hidden">
      <!-- 主编辑区 -->
      <div style="flex: 1; overflow: auto; padding: 12px" @click="onLaneClick">
        <!-- 标尺 -->
        <div style="position: relative; height: 22px; margin-left: 90px; border-bottom: 1px solid var(--wb-border)">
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
            <a :href="exportResult.url" :download="true" style="color: #5b8cff">下载 MP4</a>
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
