<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { api, uploadFile } from '@/api/client';
import type { DirectorShot, SceneGraph, ShotCodeAnimation } from '@/api/types';
import { followDirectorTask } from './directorTask';

const props = defineProps<{
  shot: DirectorShot;
  mode: 'shot' | 'scene';
  sceneName?: string;
  sceneGraph?: SceneGraph;
  textModelId?: string;
}>();
const emit = defineEmits<{ updated: [] }>();
const open = defineModel<boolean>({ required: true });

const code = ref('');
const duration = ref(3);
const width = 720;
const height = 405;
const running = ref(false);
const saving = ref(false);
const generating = ref(false);
const exporting = ref(false);
const recording = ref(false);
const hasSaved = ref(false);
const previewFrame = ref<HTMLIFrameElement>();
const previewReady = ref(false);
const savedAnimation = ref<ShotCodeAnimation>();
let recordTimer: ReturnType<typeof setTimeout> | undefined;
let workerUrl: string | undefined;

const title = computed(() => props.mode === 'scene' ? '生成场景动画' : '代码动画');
const contextName = computed(() => props.sceneName || '未关联场景');

const previewDocument = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#11151b}body{display:grid;place-items:center}canvas{display:block;width:100%;height:100%;object-fit:contain}</style></head>
<body><canvas></canvas><script>
const canvas=document.querySelector('canvas');
const ctx=canvas.getContext('2d');
let worker=null;let recorder=null;let chunks=[];let stream=null;
function send(message,transfer){parent.postMessage(message,'*',transfer||[])}
function stopWorker(){if(worker){worker.terminate();worker=null}if(workerUrl){URL.revokeObjectURL(workerUrl);workerUrl=undefined}}
function startWorker(payload){
 stopWorker();canvas.width=payload.width;canvas.height=payload.height;
 const workerSource=[
  'const sourceCode='+JSON.stringify(payload.code)+';',
  'const sceneData='+JSON.stringify(payload.scene)+';',
  'const width='+Number(payload.width)+';const height='+Number(payload.height)+';const fps='+Number(payload.fps)+';',
  'const canvas=new OffscreenCanvas(width,height);const ctx=canvas.getContext("2d");let draw;',
  'try{draw=new Function("ctx","time","frame","scene",sourceCode)}catch(error){postMessage({type:"error",message:error.message});close()}',
  'let started=performance.now();let last=0;let frame=0;function tick(now){if(now-last>=1000/fps){try{draw(ctx,(now-started)/1000,frame,sceneData);const bitmap=canvas.transferToImageBitmap();postMessage({type:"frame",bitmap},[bitmap])}catch(error){postMessage({type:"error",message:error.message});close();return}last=now;frame++}requestAnimationFrame(tick)}requestAnimationFrame(tick);',
  'onmessage=event=>{if(event.data&&event.data.type==="stop")close()};'
 ].join('\\n');
 workerUrl=URL.createObjectURL(new Blob([workerSource],{type:'text/javascript'}));worker=new Worker(workerUrl);
 worker.onmessage=event=>{if(event.data.type==='error'){send({type:'error',message:event.data.message});return}if(event.data.type==='frame'){ctx.drawImage(event.data.bitmap,0,0,canvas.width,canvas.height);event.data.bitmap.close()}};
 worker.onerror=event=>send({type:'error',message:event.message||'动画代码运行失败'});
}
function startRecording(){
 if(!canvas.captureStream||!window.MediaRecorder){send({type:'error',message:'当前浏览器不支持 Canvas 视频录制'});return}
 const mime=MediaRecorder.isTypeSupported('video/webm;codecs=vp9')?'video/webm;codecs=vp9':MediaRecorder.isTypeSupported('video/webm')?'video/webm':'';
 if(!mime){send({type:'error',message:'当前浏览器没有可用的 WebM 编码器'});return}
 stream=canvas.captureStream(24);chunks=[];recorder=new MediaRecorder(stream,{mimeType:mime});
 recorder.ondataavailable=event=>{if(event.data.size)chunks.push(event.data)};
 recorder.onstop=async()=>{try{const blob=new Blob(chunks,{type:recorder.mimeType});const bytes=await blob.arrayBuffer();send({type:'recorded',bytes,mime:blob.type},[bytes])}catch(error){send({type:'error',message:error.message||'视频封装失败'})}finally{stream.getTracks().forEach(track=>track.stop());stream=null;recorder=null;chunks=[]}};
 recorder.start(250);send({type:'recording',active:true});
}
window.addEventListener('message',event=>{const message=event.data;if(!message||typeof message.type!=='string')return;if(message.type==='run')startWorker(message);if(message.type==='record-start')startRecording();if(message.type==='record-stop'&&recorder&&recorder.state!=='inactive')recorder.stop();if(message.type==='stop')stopWorker()});
send({type:'ready'});
</scr${''}ipt></body></html>`;

function postToPreview(message: Record<string, unknown>) {
  previewFrame.value?.contentWindow?.postMessage(message, '*');
}

function scenePayload() {
  return props.sceneGraph ? {
    name: props.sceneName,
    background: props.sceneGraph.background,
    objects: props.sceneGraph.objects.slice(0, 120),
    cameras: props.sceneGraph.cameras,
  } : null;
}

function runPreview() {
  if (!previewReady.value) return;
  if (!code.value.trim()) {
    ElMessage.warning('请先生成或编写 Canvas 动画代码');
    return;
  }
  postToPreview({ type: 'run', code: code.value, scene: scenePayload(), width, height, fps: 24 });
  running.value = true;
}

async function saveCode(showMessage = true) {
  if (!code.value.trim()) throw new Error('动画代码不能为空');
  const value: ShotCodeAnimation = {
    engine: 'canvas2d', code: code.value, duration_sec: duration.value, width, height,
    updated_at: new Date().toISOString(), exports: savedAnimation.value?.exports ?? [],
  };
  saving.value = true;
  try {
    savedAnimation.value = await api.patch<DirectorShot>('/shots/' + props.shot.id, { code_animation_json: value }).then((shot) => shot.code_animation_json ?? value);
    hasSaved.value = true;
    emit('updated');
    if (showMessage) ElMessage.success('动画代码已保存');
    return savedAnimation.value;
  } finally { saving.value = false; }
}

async function generateCode() {
  generating.value = true;
  try {
    const result = await api.post<{ task_id: string }>('/shots/' + props.shot.id + '/animation-script/generate', {
      mode: props.mode, text_model_id: props.textModelId || undefined,
    });
    const task = await followDirectorTask(result.task_id, () => true);
    if (!task) return;
    const generated = task.result as { code?: string; duration_sec?: number; width?: number; height?: number };
    if (!generated.code?.trim()) throw new Error('AI 没有返回动画代码');
    code.value = generated.code;
    duration.value = generated.duration_sec ?? duration.value;
    hasSaved.value = false;
    ElMessage.success('动画代码已生成，可预览后保存');
  } catch (err) { ElMessage.error((err as Error).message); }
  finally { generating.value = false; }
}

async function startExport() {
  if (!code.value.trim()) {
    ElMessage.warning('请先生成或编写动画代码');
    return;
  }
  try {
    await saveCode(false);
    if (!previewReady.value) throw new Error('动画预览画布尚未就绪');
    runPreview();
    await new Promise((resolve) => setTimeout(resolve, 400));
    exporting.value = true;
    recording.value = true;
    postToPreview({ type: 'record-start' });
    recordTimer = setTimeout(() => stopExport(), Math.max(0.5, duration.value) * 1000);
  } catch (err) {
    exporting.value = false;
    recording.value = false;
    ElMessage.error((err as Error).message);
  }
}

function stopExport() {
  if (recordTimer) clearTimeout(recordTimer);
  recordTimer = undefined;
  if (!recording.value) return;
  recording.value = false;
  postToPreview({ type: 'record-stop' });
}

async function onPreviewMessage(event: MessageEvent) {
  if (event.source !== previewFrame.value?.contentWindow) return;
  const message = event.data as { type?: string; message?: string; bytes?: ArrayBuffer; mime?: string };
  if (message.type === 'ready') previewReady.value = true;
  if (message.type === 'error') {
    exporting.value = false;
    recording.value = false;
    ElMessage.error(message.message || '动画运行失败');
  }
  if (message.type !== 'recorded' || !message.bytes) return;
  try {
    const file = new File([message.bytes], `shot-${props.shot.order_no}-animation.webm`, { type: message.mime || 'video/webm' });
    const media = await uploadFile(file);
    await api.post('/shots/' + props.shot.id + '/animation-export', { media_id: media.id });
    const exports = [...(savedAnimation.value?.exports ?? []), { media_id: media.id, created_at: new Date().toISOString() }];
    if (savedAnimation.value) savedAnimation.value = { ...savedAnimation.value, exports };
    hasSaved.value = true;
    emit('updated');
    ElMessage.success('动画视频已导出并加入镜头视频版本');
  } catch (err) { ElMessage.error((err as Error).message); }
  finally { exporting.value = false; }
}

function onPreviewLoad() {
  previewReady.value = true;
  window.addEventListener('message', onPreviewMessage);
}

function loadShotAnimation() {
  savedAnimation.value = props.shot.code_animation_json ?? undefined;
  code.value = savedAnimation.value?.code ?? '';
  duration.value = savedAnimation.value?.duration_sec ?? props.shot.generation_duration_sec ?? props.shot.duration;
  hasSaved.value = !!savedAnimation.value;
  running.value = false;
}

watch(() => [props.shot.id, props.mode], loadShotAnimation, { immediate: true });
onBeforeUnmount(() => {
  window.removeEventListener('message', onPreviewMessage);
  if (recordTimer) clearTimeout(recordTimer);
  postToPreview({ type: 'stop' });
});
</script>

<template>
  <el-dialog v-model="open" :title="title" width="min(1040px, calc(100% - 28px))" top="4vh"
    :close-on-click-modal="false" @close="stopExport">
    <div class="animation-dialog">
      <div class="animation-toolbar">
        <div class="animation-meta">
          <strong>{{ shot.title || '镜头 ' + shot.order_no }}</strong>
          <span>{{ mode === 'scene' ? '场景 ' + contextName : '2D Canvas' }} · {{ duration.toFixed(1) }} 秒</span>
        </div>
        <el-input-number v-model="duration" :min="0.5" :max="60" :step="0.5" aria-label="动画时长" :disabled="recording" />
      </div>
      <div class="animation-layout">
        <div class="preview-wrap">
          <iframe ref="previewFrame" title="动画预览画布" sandbox="allow-scripts" :srcdoc="previewDocument" @load="onPreviewLoad" />
          <div v-if="!running" class="preview-cover">运行预览后在此查看动画</div>
        </div>
        <div class="code-wrap">
          <label for="shot-animation-code">JavaScript · CanvasRenderingContext2D</label>
          <el-input id="shot-animation-code" v-model="code" type="textarea" :rows="18" resize="vertical" spellcheck="false"
            placeholder="AI 生成后可在这里修改。代码每帧通过 ctx 绘制画面，参数为 ctx、time、frame、scene。" :disabled="recording" />
          <p>代码运行在隔离的 Canvas 环境中，每帧通过 ctx 绘制画面。场景动画会将场景对象和相机信息提供给代码。</p>
        </div>
      </div>
      <div class="animation-actions">
        <el-button :loading="generating" :disabled="recording" @click="generateCode">
          <el-icon><MagicStick /></el-icon>{{ mode === 'scene' ? 'AI 生成场景动画' : 'AI 生成动画代码' }}
        </el-button>
        <el-button :disabled="recording || !code.trim()" @click="runPreview">运行预览</el-button>
        <el-button :loading="saving" :disabled="recording || !code.trim()" @click="saveCode()">保存代码</el-button>
        <el-button v-if="recording" type="warning" @click="stopExport">停止导出</el-button>
        <el-button v-else type="primary" :loading="exporting" :disabled="!code.trim()" @click="startExport">导出为视频</el-button>
        <span v-if="hasSaved" class="saved-state"><el-icon><Check /></el-icon>已保存</span>
      </div>
    </div>
  </el-dialog>
</template>

<style scoped>
.animation-dialog { display: grid; gap: 14px; }
.animation-toolbar, .animation-meta, .animation-actions { display: flex; align-items: center; gap: 10px; }
.animation-toolbar, .animation-actions { justify-content: space-between; flex-wrap: wrap; }
.animation-meta { align-items: baseline; }
.animation-meta strong { color: var(--wb-text-strong); }
.animation-meta span, .code-wrap p { color: var(--wb-text-dim); font-size: 12px; }
.animation-layout { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(290px, .85fr); gap: 14px; }
.preview-wrap { position: relative; min-height: 280px; overflow: hidden; border: 1px solid var(--wb-border); border-radius: 8px; background: #11151b; }
.preview-wrap iframe { display: block; width: 100%; height: 100%; min-height: 280px; border: 0; }
.preview-cover { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; color: #a7b0c0; font-size: 13px; background: #11151b; }
.code-wrap { display: grid; align-content: start; gap: 7px; min-width: 0; }
.code-wrap label { color: var(--wb-text); font-size: 12px; font-weight: 650; }
.code-wrap :deep(textarea) { font-family: var(--wb-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); line-height: 1.5; }
.code-wrap p { margin: 0; line-height: 1.5; }
.animation-actions { justify-content: flex-start; }
.saved-state { margin-left: auto; color: var(--wb-success); font-size: 12px; }
@media (max-width: 760px) { .animation-layout { grid-template-columns: 1fr; } .preview-wrap iframe { min-height: 230px; } }
</style>
