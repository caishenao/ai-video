<script setup lang="ts">
/**
 * 媒体灯箱：点击缩略图放大查看图片 / 播放视频。
 * 全局 Teleport 到 body，支持 ESC / 点击遮罩关闭。
 */
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import { mediaUrl } from '@/api/client';

const props = withDefaults(defineProps<{
  visible: boolean;
  /** 媒体存储 URI（media/xxx），会经 mediaUrl 转换 */
  storageUri?: string | null;
  /** 直接可用的 URL（优先于 storageUri） */
  src?: string | null;
  mediaType?: string;
  title?: string;
  /** 元信息（尺寸/时长/大小等） */
  meta?: string;
}>(), { mediaType: 'image' });

const emit = defineEmits<{ (e: 'close'): void }>();

const url = computed(() => {
  if (props.visible && props.src) return props.src;
  return props.visible ? (mediaUrl(props.storageUri) ?? '') : '';
});

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.visible) emit('close');
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

// 关闭时停止播放（视频元素随 v-if 销毁）
watch(() => props.visible, (v) => { if (!v) emit('close'); });
</script>

<template>
  <Teleport to="body">
    <div v-if="visible" class="wb-lightbox" @click.self="emit('close')">
      <div class="wb-lb-toolbar" @click.stop>
        <span class="wb-lb-title">{{ title || (mediaType === 'video' ? '视频预览' : '图片预览') }}</span>
        <span v-if="meta" class="wb-lb-meta">{{ meta }}</span>
        <button class="wb-lb-close" title="关闭 (ESC)" @click="emit('close')">×</button>
      </div>
      <div class="wb-lb-body" @click.stop>
        <img v-if="mediaType === 'image'" class="wb-lb-image" :src="url" :alt="title || '预览'" />
        <video v-else-if="mediaType === 'video'" class="wb-lb-video" :src="url" controls autoplay playsinline />
        <audio v-else-if="mediaType === 'audio'" class="wb-lb-audio" :src="url" controls autoplay />
        <div v-else class="wb-lb-fallback">该类型暂不支持放大预览</div>
      </div>
      <div class="wb-lb-hint" @click.stop>点击遮罩或按 ESC 关闭</div>
    </div>
  </Teleport>
</template>

<style>
.wb-lightbox {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: rgba(8, 10, 14, .88);
  backdrop-filter: blur(2px);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  animation: wb-lb-in .12s ease-out;
}
@keyframes wb-lb-in { from { opacity: 0 } to { opacity: 1 } }

.wb-lb-toolbar {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  color: #e6e9ef;
  font-size: 13px;
  box-sizing: border-box;
}
.wb-lb-title { font-weight: 600; }
.wb-lb-meta { color: #97a0b0; font-size: 12px; }
.wb-lb-close {
  margin-left: auto;
  width: 28px; height: 28px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .18);
  background: rgba(255, 255, 255, .08);
  color: #e6e9ef;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.wb-lb-close:hover { background: rgba(255, 255, 255, .16); }

.wb-lb-body {
  flex: 1;
  width: 100%;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 24px;
  box-sizing: border-box;
}
.wb-lb-image {
  max-width: 94vw;
  max-height: 84vh;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, .55);
  background: #12151c;
}
.wb-lb-video {
  max-width: 94vw;
  max-height: 84vh;
  border-radius: 8px;
  box-shadow: 0 18px 60px rgba(0, 0, 0, .55);
  background: #000;
}
.wb-lb-audio { width: min(640px, 92vw); }
.wb-lb-fallback { color: #97a0b0; font-size: 13px; }

.wb-lb-hint {
  padding: 8px 0 14px;
  color: rgba(220, 226, 236, .55);
  font-size: 11px;
}
</style>
