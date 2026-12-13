<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, mediaUrl, uploadFile } from '@/api/client';
import type { CharacterView } from '@/api/types';

export interface CropSourceItem {
  id: string;
  label: string;
  storageUri: string;
  isPrimary?: boolean;
}

const props = defineProps<{
  visible: boolean;
  characterId: string;
  characterName: string;
  views: CharacterView[];
  mediaMap: Record<string, { storage_uri: string; media_type: string }>;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'saved', mediaId: string): void;
}>();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit('update:visible', v),
});

const VIEW_LABELS: Record<string, string> = {
  front_portrait: '正面头像',
  front_half_body: '正面半身',
  three_quarter_left: '左侧 45°',
  three_quarter_right: '右侧 45°',
  profile: '侧面',
  full_body: '全身',
  back: '背面',
  custom: '自定义',
};

const sources = computed<CropSourceItem[]>(() =>
  props.views
    .filter((v) => v.media_id && props.mediaMap[v.media_id]?.storage_uri)
    .map((v) => ({
      id: v.id,
      label: v.label || VIEW_LABELS[v.view_type] || v.view_type,
      storageUri: props.mediaMap[v.media_id!]!.storage_uri,
      isPrimary: v.is_primary,
    })),
);

const selectedSourceId = ref('');
const customBlobUrl = ref('');
const loadedObjectUrl = ref('');
const imgEl = ref<HTMLImageElement | null>(null);
const previewCanvas = ref<HTMLCanvasElement | null>(null);
const stageRef = ref<HTMLDivElement | null>(null);

const lockSquare = ref(true);
const saving = ref(false);
const loadingImg = ref(false);

/** 图片在画布舞台中的渲染尺寸与原始像素尺寸 */
const imgMetrics = reactive({
  natW: 0,
  natH: 0,
  dispW: 0,
  dispH: 0,
});

/** 裁剪框（以显示区域像素为单位：0..dispW, 0..dispH） */
const box = reactive({ x: 40, y: 20, w: 180, h: 180 });

const cropPixelSize = computed(() => {
  if (!imgMetrics.dispW || !imgMetrics.natW) return { w: 0, h: 0 };
  const sx = imgMetrics.natW / imgMetrics.dispW;
  const sy = imgMetrics.natH / imgMetrics.dispH;
  return {
    w: Math.max(1, Math.round(box.w * sx)),
    h: Math.max(1, Math.round(box.h * sy)),
  };
});

function cleanupUrls() {
  if (loadedObjectUrl.value) {
    URL.revokeObjectURL(loadedObjectUrl.value);
    loadedObjectUrl.value = '';
  }
  if (customBlobUrl.value) {
    URL.revokeObjectURL(customBlobUrl.value);
    customBlobUrl.value = '';
  }
}

onBeforeUnmount(() => {
  cleanupUrls();
  detachPointerListeners();
});

async function loadImageFromUrl(url: string) {
  loadingImg.value = true;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`图片加载失败 HTTP ${res.status}`);
    const blob = await res.blob();
    if (loadedObjectUrl.value) URL.revokeObjectURL(loadedObjectUrl.value);
    const objUrl = URL.createObjectURL(blob);
    loadedObjectUrl.value = objUrl;

    await new Promise<void>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        imgEl.value = img;
        imgMetrics.natW = img.naturalWidth;
        imgMetrics.natH = img.naturalHeight;
        // 适配到 460x400 舞台内保持原比例
        const maxW = 460;
        const maxH = 400;
        const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);
        imgMetrics.dispW = Math.max(80, Math.round(img.naturalWidth * scale));
        imgMetrics.dispH = Math.max(80, Math.round(img.naturalHeight * scale));
        resetCropBox();
        resolve();
      };
      img.onerror = () => reject(new Error('图片解码失败'));
      img.src = objUrl;
    });
    await nextTick();
    renderPreview();
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    loadingImg.value = false;
  }
}

function resetCropBox() {
  const { dispW, dispH } = imgMetrics;
  if (!dispW || !dispH) return;
  // 默认框选上部偏中位置（通常为角色头部与脸部）
  const side = Math.round(Math.min(dispW, dispH) * 0.5);
  box.w = Math.max(48, side);
  box.h = Math.max(48, side);
  box.x = Math.round((dispW - box.w) / 2);
  box.y = Math.round(Math.max(0, Math.min(dispH - box.h, dispH * 0.08)));
  renderPreview();
}

function renderPreview() {
  const canvas = previewCanvas.value;
  const img = imgEl.value;
  if (!canvas || !img || !imgMetrics.dispW || !imgMetrics.dispH) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const sx = (box.x / imgMetrics.dispW) * imgMetrics.natW;
  const sy = (box.y / imgMetrics.dispH) * imgMetrics.natH;
  const sw = Math.max(1, (box.w / imgMetrics.dispW) * imgMetrics.natW);
  const sh = Math.max(1, (box.h / imgMetrics.dispH) * imgMetrics.natH);

  const previewSize = 188;
  canvas.width = previewSize;
  canvas.height = previewSize;
  ctx.clearRect(0, 0, previewSize, previewSize);

  const ratio = Math.min(previewSize / sw, previewSize / sh);
  const dw = sw * ratio;
  const dh = sh * ratio;
  const dx = (previewSize - dw) / 2;
  const dy = (previewSize - dh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
}

watch(
  () => props.visible,
  async (open) => {
    if (!open) {
      cleanupUrls();
      return;
    }
    const preferred = sources.value.find((s) => s.isPrimary)
      ?? sources.value[0];
    if (preferred) {
      selectedSourceId.value = preferred.id;
      const url = mediaUrl(preferred.storageUri);
      if (url) await loadImageFromUrl(url);
    } else {
      selectedSourceId.value = '';
      imgEl.value = null;
    }
  },
);

watch(lockSquare, (locked) => {
  if (!locked || !imgMetrics.dispW) return;
  const side = Math.min(box.w, box.h, imgMetrics.dispW - box.x, imgMetrics.dispH - box.y);
  box.w = Math.max(36, Math.round(side));
  box.h = box.w;
  renderPreview();
});

async function selectSource(item: CropSourceItem) {
  selectedSourceId.value = item.id;
  const url = mediaUrl(item.storageUri);
  if (url) await loadImageFromUrl(url);
}

async function onCustomFile(file: { raw?: File }) {
  const raw = file.raw;
  if (!raw) return;
  selectedSourceId.value = '__custom__';
  if (customBlobUrl.value) URL.revokeObjectURL(customBlobUrl.value);
  customBlobUrl.value = URL.createObjectURL(raw);
  await loadImageFromUrl(customBlobUrl.value);
}

// ==================== 拖拽移动 / 四角缩放 / 自由框选 ====================

type DragMode = 'move' | 'draw' | 'nw' | 'ne' | 'sw' | 'se' | null;
let dragMode: DragMode = null;
let startClientX = 0;
let startClientY = 0;
let startBox = { x: 0, y: 0, w: 0, h: 0 };
let anchorX = 0;
let anchorY = 0;

function stagePoint(ev: PointerEvent): { x: number; y: number } {
  const rect = stageRef.value?.getBoundingClientRect();
  if (!rect) return { x: 0, y: 0 };
  return {
    x: Math.max(0, Math.min(imgMetrics.dispW, ev.clientX - rect.left)),
    y: Math.max(0, Math.min(imgMetrics.dispH, ev.clientY - rect.top)),
  };
}

function startDrag(mode: DragMode, ev: PointerEvent) {
  if (!imgMetrics.dispW) return;
  ev.preventDefault();
  ev.stopPropagation();
  dragMode = mode;
  startClientX = ev.clientX;
  startClientY = ev.clientY;
  startBox = { ...box };
  if (mode === 'draw') {
    const pt = stagePoint(ev);
    anchorX = pt.x;
    anchorY = pt.y;
    box.x = pt.x;
    box.y = pt.y;
    box.w = 1;
    box.h = 1;
  } else if (mode === 'nw') {
    anchorX = startBox.x + startBox.w;
    anchorY = startBox.y + startBox.h;
  } else if (mode === 'ne') {
    anchorX = startBox.x;
    anchorY = startBox.y + startBox.h;
  } else if (mode === 'sw') {
    anchorX = startBox.x + startBox.w;
    anchorY = startBox.y;
  } else if (mode === 'se') {
    anchorX = startBox.x;
    anchorY = startBox.y;
  }
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
}

function onPointerMove(ev: PointerEvent) {
  if (!dragMode || !imgMetrics.dispW) return;
  const minSize = 32;
  if (dragMode === 'move') {
    const dx = ev.clientX - startClientX;
    const dy = ev.clientY - startClientY;
    box.x = Math.max(0, Math.min(imgMetrics.dispW - box.w, Math.round(startBox.x + dx)));
    box.y = Math.max(0, Math.min(imgMetrics.dispH - box.h, Math.round(startBox.y + dy)));
  } else {
    const pt = stagePoint(ev);
    let dx = pt.x - anchorX;
    let dy = pt.y - anchorY;
    if (lockSquare.value) {
      const side = Math.max(minSize, Math.min(
        Math.max(Math.abs(dx), Math.abs(dy)),
        dx >= 0 ? imgMetrics.dispW - anchorX : anchorX,
        dy >= 0 ? imgMetrics.dispH - anchorY : anchorY,
      ));
      dx = dx >= 0 ? side : -side;
      dy = dy >= 0 ? side : -side;
    } else {
      if (Math.abs(dx) < minSize) dx = dx >= 0 ? minSize : -minSize;
      if (Math.abs(dy) < minSize) dy = dy >= 0 ? minSize : -minSize;
    }
    const nx = Math.max(0, Math.min(anchorX, anchorX + dx));
    const ny = Math.max(0, Math.min(anchorY, anchorY + dy));
    const nw = Math.min(imgMetrics.dispW - nx, Math.abs(dx));
    const nh = Math.min(imgMetrics.dispH - ny, Math.abs(dy));
    box.x = Math.round(nx);
    box.y = Math.round(ny);
    box.w = Math.max(minSize, Math.round(nw));
    box.h = Math.max(minSize, Math.round(nh));
  }
  renderPreview();
}

function detachPointerListeners() {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
}

function onPointerUp() {
  dragMode = null;
  detachPointerListeners();
  renderPreview();
}

/** 导出裁剪后的高清 PNG 并保存为角色的 face_anchor_media_id */
async function confirmCrop() {
  const img = imgEl.value;
  if (!img || !imgMetrics.dispW || !imgMetrics.dispH) {
    ElMessage.warning('请先选择一张多视角图或上传图片');
    return;
  }
  saving.value = true;
  try {
    const sx = (box.x / imgMetrics.dispW) * imgMetrics.natW;
    const sy = (box.y / imgMetrics.dispH) * imgMetrics.natH;
    const sw = Math.max(1, (box.w / imgMetrics.dispW) * imgMetrics.natW);
    const sh = Math.max(1, (box.h / imgMetrics.dispH) * imgMetrics.natH);

    // 导出清晰脸部主图（长边控制在 512~1024px 之间）
    const maxEdge = Math.max(sw, sh);
    const targetScale = maxEdge > 1024 ? 1024 / maxEdge : maxEdge < 512 ? 512 / maxEdge : 1;
    const outW = Math.max(64, Math.round(sw * targetScale));
    const outH = Math.max(64, Math.round(sh * targetScale));

    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const ctx = outCanvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);

    const blob = await new Promise<Blob | null>((resolve) => outCanvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('裁剪导出图片失败');

    const file = new File([blob], `${props.characterName || 'character'}_face_anchor.png`, { type: 'image/png' });
    const uploaded = await uploadFile(file);
    await api.patch(`/characters/${props.characterId}`, { face_anchor_media_id: uploaded.id });
    ElMessage.success('已保存为角色「脸部基准主图」，后续表情将仅针对此脸部特写生成');
    dialogVisible.value = false;
    emit('saved', uploaded.id);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <el-dialog
    v-model="dialogVisible"
    title="从多视角图手动截取「脸部基准主图」"
    width="820px"
    top="5vh"
    destroy-on-close
  >
    <!-- 来源多视角图选择条 -->
    <div class="source-bar">
      <div class="source-bar-head">
        <span>选择截取来源（角色多视角参考图）</span>
        <el-upload :show-file-list="false" accept="image/*" :auto-upload="false" :on-change="onCustomFile">
          <el-button size="small" plain><el-icon><Upload /></el-icon>&nbsp;从本地图片截取</el-button>
        </el-upload>
      </div>
      <div v-if="sources.length" class="source-strip">
        <button
          v-for="s in sources"
          :key="s.id"
          type="button"
          class="source-chip"
          :class="{ active: selectedSourceId === s.id }"
          @click="selectSource(s)"
        >
          <img :src="mediaUrl(s.storageUri) ?? ''" :alt="s.label" />
          <span>{{ s.label }}</span>
        </button>
      </div>
      <div v-else class="source-empty">当前角色还没有多视角参考图，请先上传多视角图或点击右侧「从本地图片截取」。</div>
    </div>

    <!-- 主裁剪区域 + 实时脸部预览 -->
    <div class="crop-workspace" v-loading="loadingImg">
      <div class="crop-stage-wrap">
        <div
          v-if="loadedObjectUrl && imgMetrics.dispW"
          ref="stageRef"
          class="crop-stage"
          :style="{ width: `${imgMetrics.dispW}px`, height: `${imgMetrics.dispH}px` }"
          @pointerdown="(e) => startDrag('draw', e)"
        >
          <img :src="loadedObjectUrl" class="stage-img" draggable="false" />
          <!-- 裁剪选框 -->
          <div
            class="crop-box"
            :style="{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }"
            @pointerdown="(e) => startDrag('move', e)"
          >
            <div class="grid-line h1" />
            <div class="grid-line h2" />
            <div class="grid-line v1" />
            <div class="grid-line v2" />
            <span class="handle nw" @pointerdown="(e) => startDrag('nw', e)" />
            <span class="handle ne" @pointerdown="(e) => startDrag('ne', e)" />
            <span class="handle sw" @pointerdown="(e) => startDrag('sw', e)" />
            <span class="handle se" @pointerdown="(e) => startDrag('se', e)" />
          </div>
        </div>
        <el-empty v-else description="请选择上方多视角参考图" :image-size="60" />

        <div class="crop-tools">
          <el-checkbox v-model="lockSquare" size="small">锁定 1:1 正方形（推荐表情特写）</el-checkbox>
          <el-button size="small" link type="primary" @click="resetCropBox">重置脸部选框</el-button>
        </div>
      </div>

      <div class="crop-preview-pane">
        <div class="preview-title">脸部主图预览</div>
        <div class="preview-frame">
          <canvas ref="previewCanvas" width="188" height="188" />
        </div>
        <div class="preview-meta">
          截取尺寸：{{ cropPixelSize.w }} × {{ cropPixelSize.h }} px
        </div>
        <div class="preview-tips">
          框选时建议紧贴角色<b>头部与脸部</b>，尽量去掉躯干和四肢；保存后 AI 生成表情将严格只围绕该脸部特写变化五官神态。
        </div>
      </div>
    </div>

    <template #footer>
      <el-button @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!imgEl" @click="confirmCrop">
        截取并设为脸部基准主图
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.source-bar {
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 14px;
}
.source-bar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--wb-text);
  margin-bottom: 8px;
}
.source-strip {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 2px;
}
.source-chip {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--wb-border);
  background: var(--wb-panel);
  cursor: pointer;
  flex-shrink: 0;
  width: 74px;
  color: var(--wb-text-dim);
  font-size: 11px;
  transition: all 0.15s ease;
}
.source-chip img {
  width: 64px;
  height: 54px;
  object-fit: cover;
  border-radius: 5px;
}
.source-chip.active {
  border-color: var(--wb-accent);
  color: var(--wb-text-strong);
  box-shadow: 0 0 0 1px var(--wb-accent) inset;
}
.source-empty {
  font-size: 12px;
  color: var(--wb-text-dim);
}
.crop-workspace {
  display: grid;
  grid-template-columns: 1fr 220px;
  gap: 16px;
  align-items: start;
}
.crop-stage-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
  min-height: 360px;
  justify-content: center;
}
.crop-stage {
  position: relative;
  user-select: none;
  touch-action: none;
  overflow: hidden;
  border-radius: 6px;
  cursor: crosshair;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.stage-img {
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.crop-box {
  position: absolute;
  border: 2px solid #6d8dff;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.56);
  cursor: move;
  box-sizing: border-box;
}
.grid-line {
  position: absolute;
  background: rgba(255, 255, 255, 0.32);
  pointer-events: none;
}
.grid-line.h1 { left: 0; right: 0; top: 33.33%; height: 1px; }
.grid-line.h2 { left: 0; right: 0; top: 66.66%; height: 1px; }
.grid-line.v1 { top: 0; bottom: 0; left: 33.33%; width: 1px; }
.grid-line.v2 { top: 0; bottom: 0; left: 66.66%; width: 1px; }
.handle {
  position: absolute;
  width: 12px;
  height: 12px;
  background: #ffffff;
  border: 2px solid #6d8dff;
  border-radius: 3px;
}
.handle.nw { top: -6px; left: -6px; cursor: nwse-resize; }
.handle.ne { top: -6px; right: -6px; cursor: nesw-resize; }
.handle.sw { bottom: -6px; left: -6px; cursor: nesw-resize; }
.handle.se { bottom: -6px; right: -6px; cursor: nwse-resize; }
.crop-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
}
.crop-preview-pane {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  background: var(--wb-panel-2);
  border: 1px solid var(--wb-border);
}
.preview-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--wb-text-strong);
}
.preview-frame {
  width: 188px;
  height: 188px;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--wb-border-strong);
  background: var(--wb-panel-3);
  display: flex;
  align-items: center;
  justify-content: center;
}
.preview-meta {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  font-variant-numeric: tabular-nums;
}
.preview-tips {
  font-size: 11.5px;
  color: var(--wb-text-dim);
  line-height: 1.55;
  text-align: left;
}
</style>
