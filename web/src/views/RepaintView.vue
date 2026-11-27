<script setup lang="ts">
/**
 * 视频转绘：上传源视频 -> 人物轨迹/映射 -> 替换模式 + 音频策略 -> 生成 -> 审核。
 * MVP：单人视频优先；任务记录源视频 Hash 与授权声明。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile, type ListResult } from '@/api/client';
import type { Character, MediaAsset, VideoRepaintJob } from '@/api/types';
import { useProjectStore } from '@/stores/project';
import MediaPreview from '@/components/MediaPreview.vue';

// 转绘任务归属项目：角色来自当前项目，任务记录写入当前项目
const projectStore = useProjectStore();

const jobs = ref<VideoRepaintJob[]>([]);
const videos = ref<MediaAsset[]>([]);
const characters = ref<Character[]>([]);
const mediaMap = ref<Record<string, MediaAsset>>({});
const formVisible = ref(false);
const creating = ref(false);
const uploadLoading = ref(false);
const detail = ref<VideoRepaintJob | null>(null);
const detailVisible = ref(false);

const form = reactive({
  source_media_id: '',
  character_id: '',
  repaint_mode: 'full_character',
  audio_strategy: 'keep_original',
  style_prompt: '',
  consent_declared: false,
});

const MODES = [
  { value: 'face_only', label: 'Face-only（仅替换人脸）' },
  { value: 'full_character', label: 'Full-character（人物整体替换）' },
  { value: 'outfit_edit', label: 'Outfit / 外观编辑' },
  { value: 'object_replace', label: '物体替换' },
];
const AUDIOS = [
  { value: 'keep_original', label: '保留原声（音轨直通不重编码）' },
  { value: 'character_voice', label: '角色声音（TTS 重配音）' },
  { value: 'silent', label: '静音' },
];

async function load() {
  const pid = projectStore.currentId;
  const [j, m, c] = await Promise.all([
    api.get<ListResult<VideoRepaintJob>>(`/video-repaint/jobs${pid ? `?project_id=${pid}` : ''}`),
    api.get<ListResult<MediaAsset>>('/media?media_type=video&page_size=100'),
    api.get<ListResult<Character>>(`/characters${pid ? `?project_id=${pid}` : ''}`),
  ]);
  jobs.value = j.items;
  videos.value = m.items;
  characters.value = c.items;
  const all = await api.get<ListResult<MediaAsset>>('/media?page_size=500');
  const map: Record<string, MediaAsset> = {};
  for (const x of all.items) map[x.id] = x;
  mediaMap.value = map;
}
onMounted(async () => {
  if (!projectStore.loaded) await projectStore.load();
  await load();
});
watch(() => projectStore.currentId, () => void load());

async function uploadVideo(file: File) {
  uploadLoading.value = true;
  try {
    const media = await uploadFile(file);
    form.source_media_id = media.id;
    ElMessage.success('源视频已上传');
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    uploadLoading.value = false;
  }
  return false;
}

async function createJob() {
  if (!form.source_media_id) {
    ElMessage.warning('请先上传源视频');
    return;
  }
  if (!form.consent_declared) {
    ElMessage.warning('必须勾选素材授权声明（真实人物素材需有合法使用依据）');
    return;
  }
  creating.value = true;
  try {
    const r = await api.post<{ job: VideoRepaintJob; task_id: string }>('/video-repaint/jobs', {
      project_id: projectStore.currentId || null,
      source_media_id: form.source_media_id,
      character_mapping: form.character_id ? [{ track_id: 'track_1', character_id: form.character_id }] : [],
      repaint_mode: form.repaint_mode,
      audio_strategy: form.audio_strategy,
      style_prompt: form.style_prompt,
      consent_declared: true,
    });
    ElMessage.success('转绘任务已创建');
    formVisible.value = false;
    await load();
    await watchJob(r.job.id);
  } catch (e) {
    ElMessage.error((e as Error).message);
  } finally {
    creating.value = false;
  }
}

async function watchJob(jobId: string) {
  const timer = setInterval(async () => {
    const j = await api.get<VideoRepaintJob>(`/video-repaint/jobs/${jobId}`);
    const t = await api.get<{ status: string }>(`/tasks?task_type=video.repaint`);
    void t;
    await load();
    const fresh = jobs.value.find((x) => x.id === jobId);
    if (fresh?.result_media_id) {
      clearInterval(timer);
      ElMessage.success('转绘完成，请审核输出');
    }
  }, 3000);
}

function modeLabel(mode: string): string {
  return MODES.find((m) => m.value === mode)?.label ?? mode;
}

function audioLabel(a: string): string {
  return AUDIOS.find((m) => m.value === a)?.label ?? a;
}

const jobMediaUrl = computed(() => (id?: string | null) => {
  if (!id) return null;
  const m = mediaMap.value[id];
  return m ? `/media/${m.storage_uri.replace(/^media\//, '')}` : null;
});
</script>

<template>
  <div>
    <div class="page-title">
      <h2>视频转绘</h2>
      <el-button type="primary" @click="formVisible = true"><el-icon><Plus /></el-icon>&nbsp;新建转绘任务</el-button>
    </div>

    <el-alert v-if="!projectStore.currentId" type="warning" :closable="false" style="margin-bottom: 14px"
      title="尚未选择项目" description="转绘任务归属项目，替换用的角色也来自当前项目。请在右上角选择当前项目（建议为「视频转绘」类型）。" />
    <el-alert v-else type="warning" :closable="false" style="margin-bottom: 14px"
      :title="`当前项目：${projectStore.current?.name ?? ''} · ${projectStore.currentTypeLabel}`"
      description="合规：不支持未经授权的真人替换。创建任务必须声明素材授权；任务记录源视频 Hash、角色版本、声音版本与授权声明。生产环境接 Wan2.2 Animate / Wan-Animate-2，当前为 Mock 风格化管线。" />

    <div class="wb-card">
      <h3>转绘任务（{{ jobs.length }}）</h3>
      <el-table :data="jobs" size="small" empty-text="暂无任务">
        <el-table-column label="源视频" min-width="150">
          <template #default="{ row }">{{ mediaMap[row.source_media_id]?.filename ?? '—' }}</template>
        </el-table-column>
        <el-table-column label="替换模式" width="150">
          <template #default="{ row }">{{ MODES.find((m) => m.value === row.repaint_mode)?.label ?? row.repaint_mode }}</template>
        </el-table-column>
        <el-table-column label="音频策略" min-width="140">
          <template #default="{ row }">{{ AUDIOS.find((m) => m.value === row.audio_strategy)?.label ?? row.audio_strategy }}</template>
        </el-table-column>
        <el-table-column label="分段" width="90">
          <template #default="{ row }">{{ row.shot_segments?.length ?? 0 }}</template>
        </el-table-column>
        <el-table-column label="授权" width="80">
          <template #default="{ row }">
            <el-tag size="small" :type="row.consent_declared ? 'success' : 'danger'">{{ row.consent_declared ? '已声明' : '缺失' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="源 Hash" width="120">
          <template #default="{ row }"><span style="font-family: monospace; font-size: 11px">{{ row.source_hash ?? '—' }}</span></template>
        </el-table-column>
        <el-table-column label="操作" width="90" fixed="right">
          <template #default="{ row }">
            <el-button size="small" text type="primary" @click="detail = row; detailVisible = true">详情</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 新建任务 -->
    <el-dialog v-model="formVisible" title="新建视频转绘任务" width="620">
      <el-form label-width="110" size="small">
        <el-form-item label="源视频">
          <el-upload :show-file-list="false" accept="video/*" :before-upload="uploadVideo">
            <el-button :loading="uploadLoading"><el-icon><Upload /></el-icon>&nbsp;上传视频（≤200MB）</el-button>
          </el-upload>
          <span v-if="form.source_media_id" style="font-size: 12px; color: #67c23a; margin-left: 10px">
            {{ mediaMap[form.source_media_id]?.filename }}
          </span>
        </el-form-item>
        <el-form-item label="目标角色">
          <el-select v-model="form.character_id" style="width: 220px" clearable placeholder="选择要替换为的角色">
            <el-option v-for="c in characters" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="替换模式">
          <el-select v-model="form.repaint_mode" style="width: 320px">
            <el-option v-for="m in MODES" :key="m.value" :label="m.label" :value="m.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="音频策略">
          <el-select v-model="form.audio_strategy" style="width: 320px">
            <el-option v-for="m in AUDIOS" :key="m.value" :label="m.label" :value="m.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="风格提示"><el-input v-model="form.style_prompt" type="textarea" :rows="2" placeholder="如：赛博朋克色调 / 水墨风" /></el-form-item>
        <el-form-item label="授权声明">
          <el-checkbox v-model="form.consent_declared">
            我声明已获得源视频中人物素材的合法使用授权，并遵守平台合规要求
          </el-checkbox>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="formVisible = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="createJob">创建并启动</el-button>
      </template>
    </el-dialog>

    <!-- 任务详情 -->
    <el-drawer v-model="detailVisible" :title="`转绘任务详情`" size="640">
      <template v-if="detail">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="替换模式">{{ modeLabel(detail.repaint_mode) }}</el-descriptions-item>
          <el-descriptions-item label="音频策略">{{ audioLabel(detail.audio_strategy) }}</el-descriptions-item>
          <el-descriptions-item label="分段数">{{ detail.shot_segments?.length ?? 0 }}</el-descriptions-item>
          <el-descriptions-item label="授权声明">{{ detail.consent_declared ? '已声明' : '缺失' }}</el-descriptions-item>
        </el-descriptions>

        <div v-if="detail.shot_segments?.length" style="margin: 14px 0">
          <h3 style="font-size: 13px; margin: 0 0 8px">镜头分段</h3>
          <el-tag v-for="s in detail.shot_segments" :key="s.index" size="small" style="margin-right: 6px" :type="s.status === 'done' ? 'success' : 'info'">
            段{{ s.index + 1 }} {{ s.start.toFixed(1) }}-{{ s.end.toFixed(1) }}s {{ s.status }}
          </el-tag>
        </div>

        <el-divider content-position="left">源视频</el-divider>
        <MediaPreview :storage-uri="mediaMap[detail.source_media_id]?.storage_uri" :media-type="'video'" height="200px" />

        <el-divider content-position="left">输出结果（人工审核）</el-divider>
        <template v-if="detail.result_media_id">
          <MediaPreview :src="jobMediaUrl(detail.result_media_id) ?? undefined" media-type="video" height="200px" title="转绘结果" />
          <div style="font-size: 12px; color: var(--wb-text-dim); margin-top: 6px">
            审核要点：人物身份 / 边缘稳定 / 背景闪烁 / 服装连续性 / 音画同步。不合格可重新创建任务只重做问题镜头。
          </div>
        </template>
        <div v-else style="color: var(--wb-text-dim); font-size: 12px">生成中，完成后此处显示结果视频。</div>
      </template>
    </el-drawer>
  </div>
</template>
