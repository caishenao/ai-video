<script setup lang="ts">
/**
 * 媒体缩略图预览。
 * - 图片：点击整块放大（灯箱）
 * - 视频：右上角「放大」按钮打开大播放器；缩略图本身仍可直接播放
 */
import { computed, ref } from 'vue';
import { mediaUrl } from '@/api/client';
import MediaLightbox from '@/components/MediaLightbox.vue';

const props = withDefaults(defineProps<{
  storageUri?: string | null;
  /** 直接可用的 URL（优先于 storageUri） */
  src?: string | null;
  mediaType?: string;
  width?: string;
  height?: string;
  /** 放大后显示的标题 */
  title?: string;
  /** 放大后显示的元信息 */
  meta?: string;
  /** 关闭点击放大（个别场景不需要） */
  noZoom?: boolean;
}>(), { width: '100%', height: '120px', mediaType: 'image' });

const failed = ref(false);
const url = computed(() => (props.src ? props.src : mediaUrl(props.storageUri)));
const zoomed = ref(false);

const canZoom = computed(() => !props.noZoom && !failed.value && !!url.value && ['image', 'video'].includes(props.mediaType));
</script>

<template>
  <div class="media-thumb" :style="{ width, height }">
    <template v-if="url && !failed">
      <img
        v-if="mediaType === 'image'"
        :src="url"
        loading="lazy"
        :style="canZoom ? 'cursor: zoom-in' : ''"
        :title="canZoom ? '点击放大' : ''"
        @error="failed = true"
        @click="canZoom && (zoomed = true)" />
      <div v-else-if="mediaType === 'video'" style="position: relative; width: 100%; height: 100%">
        <video :src="url" controls preload="metadata" style="max-height: 100%" />
        <button
          v-if="canZoom"
          class="media-zoom-btn"
          title="放大播放"
          @click.stop="zoomed = true">⛶</button>
      </div>
      <audio v-else-if="mediaType === 'audio'" :src="url" controls />
      <div v-else style="color: var(--wb-text-dim); font-size: 12px; padding: 8px; text-align: center">模型/文档文件</div>
    </template>
    <div v-else style="color: var(--wb-text-dim); font-size: 12px">{{ failed ? '加载失败' : '暂无媒体' }}</div>
  </div>

  <MediaLightbox
    :visible="zoomed"
    :storage-uri="props.storageUri"
    :src="props.src"
    :media-type="props.mediaType"
    :title="props.title"
    :meta="props.meta"
    @close="zoomed = false" />
</template>

<style scoped>
.media-zoom-btn {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, .2);
  background: rgba(12, 14, 20, .6);
  color: #e6e9ef;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  z-index: 2;
  opacity: .85;
}
.media-zoom-btn:hover { background: rgba(12, 14, 20, .85); opacity: 1; }
</style>
