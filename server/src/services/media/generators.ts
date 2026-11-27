/**
 * 程序化媒体生成器（离线 Mock 管线）。
 * - renderSceneView：白模 SceneVersion + CameraPreset -> Clay 渲染图（可回链）
 * - renderStoryboard：镜头 -> 概念分镜占位图（确定性，支持多候选 seed）
 * - renderVideoFrames：运动提示词 -> 帧序列（ffmpeg 合成 MP4）
 * - synthesizeTtsWav：文本 -> WAV（角色音色占位）
 * 生产环境由 ComfyUI/Wan/TTS 等真实 Provider Adapter 替代。
 */
import zlib from 'node:zlib';
import { Canvas, Camera, Face3D, boxFaces, hexToRgb, hashString, mulberry32, renderFaces } from './png.js';
import type { SceneGraph, SceneObject, Shot } from '../../domain/types.js';

const OBJECT_COLORS: Record<string, string> = {
  floor: '#9aa0a8',
  wall: '#b8bec6',
  door: '#8a7256',
  window: '#a8c8d8',
  stair: '#a09080',
  furniture: '#c2a878',
  prop: '#d8b4b4',
  light: '#f0e0a0',
  camera: '#8098b8',
  building: '#b0b4bc',
};

function objectColor(o: SceneObject): [number, number, number] {
  return hexToRgb(o.material?.color || OBJECT_COLORS[o.object_type] || '#b0b0b0');
}

/** 白模视图渲染：SceneGraph + 指定相机 -> 图像 Buffer */
export function renderSceneView(
  graph: SceneGraph,
  camera: { position: [number, number, number]; target: [number, number, number]; fov: number },
  opts: { width?: number; height?: number; label?: string; style?: string } = {},
): Buffer {
  const width = opts.width ?? 960;
  const height = opts.height ?? 540;
  const cam: Camera = { position: camera.position, target: camera.target, fovDeg: camera.fov };
  const canvas = new Canvas(width, height, [225, 228, 233]);

  // 天空/地平线渐变
  const horizon = height * 0.62;
  for (let y = 0; y < horizon; y++) {
    const t = y / horizon;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      canvas.data[i] = 210 + 20 * (1 - t);
      canvas.data[i + 1] = 218 + 15 * (1 - t);
      canvas.data[i + 2] = 232 + 10 * (1 - t);
    }
  }

  const faces: Face3D[] = [];
  const objs = graph.objects ?? [];
  // 地面大平面
  const groundSize = 60;
  faces.push({
    pts: [
      [-groundSize, 0, -groundSize], [groundSize, 0, -groundSize],
      [groundSize, 0, groundSize], [-groundSize, 0, groundSize],
    ],
    color: [168, 172, 178],
    outline: false,
  });
  for (const o of objs) {
    if (o.object_type === 'camera') continue;
    const color = objectColor(o);
    const [w, h, d] = o.size;
    // position 为底面中心；墙面等较高物体直接用 position
    const cy = o.position[1] + h / 2;
    faces.push(...boxFaces([o.position[0], cy, o.position[2]], [w, h, d], color, o.rotation[1] ?? 0));
  }
  const lightDir: [number, number, number] = [-0.5, 0.9, 0.35];
  renderFaces(canvas, faces, cam, lightDir);

  // 相机安全框 + 标注
  const margin = 18;
  canvas.drawPolygonOutline(
    [{ x: margin, y: margin }, { x: width - margin, y: margin }, { x: width - margin, y: height - margin }, { x: margin, y: height - margin }],
    [90, 96, 105],
    1,
  );
  if (opts.label) {
    canvas.fillRect(0, height - 34, width, 34, [30, 33, 40]);
    canvas.drawText(opts.label.slice(0, 90), 16, height - 24, 2, [225, 228, 235]);
  }
  canvas.grain(6, hashString(opts.style ?? 'clay'));
  canvas.vignette(0.18);
  return canvas.toPng();
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 概念分镜图：镜头语言 + 角色/场景要素 -> 确定性合成图 */
export function renderStoryboard(opts: {
  seed: number;
  width?: number;
  height?: number;
  shotSize?: string;
  cameraAngle?: string;
  timeOfDay?: string;
  lighting?: string;
  styleTags?: string;
  characters?: Array<{ name: string; appearance?: string; hair?: string; state?: string }>;
  sceneHint?: string;
  caption: string;
  frameLabel: string;
}): Buffer {
  const width = opts.width ?? 960;
  const height = opts.height ?? 540;
  const rnd = mulberry32(opts.seed >>> 0);
  const canvas = new Canvas(width, height, [20, 22, 28]);

  // 时间段 -> 天空配色
  const tod = opts.timeOfDay ?? 'day';
  const palettes: Record<string, [[number, number, number], [number, number, number]]> = {
    day: [[126, 168, 216], [210, 226, 240]],
    sunset: [[214, 120, 76], [246, 196, 132]],
    night: [[18, 24, 44], [52, 62, 92]],
    dawn: [[92, 92, 138], [222, 178, 168]],
  };
  const [top, bottom] = palettes[tod] ?? palettes.day;
  canvas.gradientVertical(top, bottom);

  // 远景山/城市剪影
  const horizon = height * 0.68;
  const silhouette: [number, number, number] = tod === 'night' ? [30, 36, 58] : [88, 104, 128];
  let x = 0;
  while (x < width) {
    const bw = 30 + rnd() * 90;
    const bh = 30 + rnd() * 120;
    canvas.fillRect(x, horizon - bh, bw, bh, silhouette);
    x += bw + rnd() * 20;
  }
  canvas.fillRect(0, horizon, width, height - horizon, [64, 70, 62]);

  // 场景提示 -> 地面装饰
  const sceneHint = (opts.sceneHint ?? '').toLowerCase();
  if (/室内|房间|办公室|客厅|厨房/.test(sceneHint)) {
    for (let i = 0; i < 3; i++) {
      const pw = 60 + rnd() * 120;
      canvas.fillRect(rnd() * (width - pw), horizon + 20 + rnd() * 60, pw, 30 + rnd() * 50, [110, 92, 70]);
    }
  } else {
    for (let i = 0; i < 5; i++) {
      const tw = 6 + rnd() * 10;
      const tx = rnd() * width;
      canvas.fillRect(tx, horizon - 30 - rnd() * 50, tw, 80 + rnd() * 50, [44, 58, 40]);
    }
  }

  // 角色（由名字哈希决定身形/发色/衣色）
  const chars = opts.characters ?? [];
  const layout = chars.length;
  chars.forEach((c, idx) => {
    const seedH = hashString(c.name);
    const hr = mulberry32(seedH);
    const baseX = layout === 1 ? width * 0.5 : width * (0.22 + (0.56 * idx) / Math.max(1, layout - 1));
    const scale = opts.shotSize?.includes('近') || opts.shotSize?.toLowerCase().includes('close') ? 1.7 : 1.0;
    const hgt = (150 + hr() * 60) * scale;
    const bodyW = (28 + hr() * 14) * scale;
    const yBase = horizon + 40;
    const outfitColor: [number, number, number] = [hr() * 140 + 60, hr() * 140 + 60, hr() * 140 + 60];
    const hairColor: [number, number, number] = hr() > 0.5 ? [40, 32, 28] : [120, 88, 48];
    const skin: [number, number, number] = [226, 188, 158];
    // 身体
    canvas.fillPolygon(
      [
        { x: baseX - bodyW, y: yBase }, { x: baseX + bodyW, y: yBase },
        { x: baseX + bodyW * 0.7, y: yBase - hgt * 0.62 }, { x: baseX - bodyW * 0.7, y: yBase - hgt * 0.62 },
      ],
      outfitColor,
    );
    // 头
    const headR = bodyW * 0.52;
    const headY = yBase - hgt * 0.62 - headR * 1.2;
    canvas.fillPolygon(circlePoly(baseX, headY, headR), skin);
    // 头发
    canvas.fillPolygon(
      [
        { x: baseX - headR, y: headY - headR * 0.15 }, { x: baseX + headR, y: headY - headR * 0.15 },
        { x: baseX + headR * 0.8, y: headY - headR * 1.6 }, { x: baseX - headR * 0.8, y: headY - headR * 1.6 },
      ],
      hairColor,
    );
    // 情绪状态色标
    if (c.state && /伤|血|湿|昏/.test(c.state)) {
      canvas.fillRect(baseX - headR * 0.4, headY - headR * 0.2, headR * 0.8, headR * 0.25, [140, 40, 40]);
    }
  });

  // 光照氛围
  const lighting = (opts.lighting ?? '').toLowerCase();
  if (/逆光|背光|backlit/.test(lighting)) {
    canvas.fillRect(0, 0, width, height, [255, 240, 200]);
    // 用半透明感叠加：重画底部
  }
  if (/夜|night/.test(tod)) canvas.vignette(0.5);
  else canvas.vignette(0.25);
  canvas.grain(10, opts.seed);

  // 电影黑边 + 信息条
  const bar = Math.round(height * 0.045);
  canvas.fillRect(0, 0, width, bar, [8, 9, 12]);
  canvas.fillRect(0, height - bar, width, bar, [8, 9, 12]);
  canvas.drawText(opts.frameLabel, 14, height - bar - 22, 2, [235, 238, 245]);
  const caption = opts.caption.replace(/[\u4e00-\u9fff]/g, '').trim();
  canvas.drawText((caption || 'SCENE').slice(0, 80).toUpperCase(), 14, bar + 10, 2, [200, 205, 215]);

  return canvas.toPng();
}

function circlePoly(cx: number, cy: number, r: number, seg = 18): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

/** 运动提示词 -> 相机运动曲线（用于视频帧序列） */
function motionCurve(motion: string, t: number): { panX: number; zoom: number } {
  const m = (motion ?? '').toLowerCase();
  if (/推|zoom.?in|push/.test(m)) return { panX: 0, zoom: 1 + 0.18 * t };
  if (/拉|zoom.?out|pull/.test(m)) return { panX: 0, zoom: 1 - 0.15 * t };
  if (/左|pan.?left|左移/.test(m)) return { panX: -0.12 * t, zoom: 1 };
  if (/右|pan.?right|右移/.test(m)) return { panX: 0.12 * t, zoom: 1 };
  if (/摇|旋转|rotate/.test(m)) return { panX: Math.sin(t * Math.PI) * 0.15, zoom: 1 };
  return { panX: 0.04 * t, zoom: 1 + 0.02 * t }; // 默认轻推
}

/**
 * 视频帧序列：以分镜图为底 + 相机运动模拟（pan/zoom 采样）。
 * 提供 target（尾帧）时：末帧精确落在尾帧图上（w(1)=1），首帧精确等于底图（w(0)=0），
 * 中间帧按二次权重 w=t² 向尾帧过渡，保证首尾帧语义正确。
 */
export function renderVideoFrames(opts: {
  seed: number;
  frames: number;
  width: number;
  height: number;
  motion: string;
  base: Buffer; // 底图 PNG（本项目 encodePng 输出）
  target?: Buffer; // 尾帧 PNG（首尾帧模式）
}): Buffer[] {
  // 解码底图一次
  const src = new Canvas(opts.width, opts.height, [10, 10, 14]);
  drawPngToCanvas(src, opts.base);
  // 尾帧（可选）
  let dst: Canvas | null = null;
  if (opts.target) {
    dst = new Canvas(opts.width, opts.height, [10, 10, 14]);
    drawPngToCanvas(dst, opts.target);
  }
  const out: Buffer[] = [];
  for (let f = 0; f < opts.frames; f++) {
    const t = f / Math.max(1, opts.frames - 1);
    const { panX, zoom } = motionCurve(opts.motion, t);
    const frame = new Canvas(opts.width, opts.height, [10, 10, 14]);
    for (let y = 0; y < opts.height; y++) {
      for (let x = 0; x < opts.width; x++) {
        const sx = clamp((x - opts.width / 2) / zoom + opts.width / 2 - panX * opts.width * 0.3, 0, opts.width - 1);
        const sy = clamp((y - opts.height / 2) / zoom + opts.height / 2, 0, opts.height - 1);
        const si = (Math.round(sy) * opts.width + Math.round(sx)) * 4;
        const di = (y * opts.width + x) * 4;
        let r = src.data[si];
        let g = src.data[si + 1];
        let b = src.data[si + 2];
        if (dst) {
          // w(0)=0 -> 精确等于底图；w(1)=1 -> 精确等于尾帧
          const w = t * t;
          if (w > 0) {
            r = Math.round(r * (1 - w) + dst.data[di] * w);
            g = Math.round(g * (1 - w) + dst.data[di + 1] * w);
            b = Math.round(b * (1 - w) + dst.data[di + 2] * w);
          }
        }
        frame.data[di] = r;
        frame.data[di + 1] = g;
        frame.data[di + 2] = b;
        frame.data[di + 3] = 255;
      }
    }
    frame.grain(4, opts.seed + f);
    out.push(frame.toPng());
  }
  return out;
}

/** PNG 解码 → Canvas（标准 PNG：灰/RGB/调色板/灰+A/RGBA，位深 8 与 16，过滤器 0-4） */
export function drawPngToCanvas(canvas: Canvas, png: Buffer): void {
  // 定位 IHDR
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let idat: Buffer[] = [];
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('ascii', off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
      interlace = data.readUInt8(12);
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height || idat.length === 0) return;
  if (interlace !== 0) return; // 隔行(Adam7) PNG 不支持
  if (bitDepth !== 8 && bitDepth !== 16) return;
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels) return;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample; // 每像素字节数（滤波还原用）
  const stride = width * bpp;

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return;
  }
  if (raw.length < (stride + 1) * height) return;

  // 逐行反滤波（过滤器 0-4）
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  const w = Math.min(width, canvas.width);
  const h = Math.min(height, canvas.height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    line.copy(cur);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 1) cur[x] = (cur[x] + a) & 0xff;
      else if (filter === 2) cur[x] = (cur[x] + b) & 0xff;
      else if (filter === 3) cur[x] = (cur[x] + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) cur[x] = (cur[x] + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) return; // 未知过滤器
    }
    if (y < h) {
      for (let x = 0; x < w; x++) {
        const s = x * bpp;
        let r = 0;
        let g = 0;
        let b = 0;
        let al = 255;
        if (colorType === 0) {
          r = g = b = cur[s];
        } else if (colorType === 2) {
          r = cur[s]; g = cur[s + 1]; b = cur[s + 2];
        } else if (colorType === 3) {
          const idx = cur[s];
          if (palette && idx * 3 + 2 < palette.length) {
            r = palette[idx * 3]; g = palette[idx * 3 + 1]; b = palette[idx * 3 + 2];
          }
          if (trns && idx < trns.length) al = trns[idx];
        } else if (colorType === 4) {
          r = g = b = cur[s];
          al = cur[s + 1];
        } else {
          r = cur[s]; g = cur[s + 1]; b = cur[s + 2]; al = cur[s + 3];
        }
        const i = (y * canvas.width + x) * 4;
        canvas.data[i] = r;
        canvas.data[i + 1] = g;
        canvas.data[i + 2] = b;
        canvas.data[i + 3] = al;
      }
    }
    cur.copy(prev);
  }
}

/** 读取 PNG 尺寸（不解码像素） */
export function readPngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24) return null;
  if (png.readUInt32BE(12) !== 0x49484452) return null; // 'IHDR'
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Mock TTS：文本 -> WAV（16kHz 单声道 16bit），音高由 voiceSeed 决定 */
export function synthesizeTtsWav(text: string, voiceSeed: number, opts: { speed?: number } = {}): Buffer {
  const sampleRate = 16000;
  const speed = opts.speed ?? 1.0;
  const syllables = text.replace(/\s+/g, ' ').split('').filter((c) => /\S/.test(c));
  const durPerChar = 0.11 / speed;
  const totalSec = Math.max(0.4, syllables.length * durPerChar + 0.25);
  const n = Math.floor(totalSec * sampleRate);
  const pcm = Buffer.alloc(n * 2);
  const baseF = 140 + (voiceSeed % 80); // 140-220Hz 基频
  const rnd = mulberry32(voiceSeed >>> 0);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const charIdx = Math.floor(t / durPerChar);
    const inChar = (t % durPerChar) / durPerChar;
    let env = 0;
    if (charIdx < syllables.length) {
      // 音节包络：attack-decay，字间停顿
      const isPause = /[,，。.!！?？;；:：]/.test(syllables[charIdx]);
      env = isPause ? 0 : Math.sin(Math.PI * clamp(inChar, 0, 1)) ** 0.7;
    }
    const f0 = baseF * (1 + 0.08 * Math.sin(t * 3.1 + voiceSeed % 7) + 0.04 * rnd());
    const sample =
      0.5 * Math.sin(2 * Math.PI * f0 * t) +
      0.25 * Math.sin(2 * Math.PI * f0 * 2 * t) +
      0.12 * Math.sin(2 * Math.PI * f0 * 3 * t);
    const v = env * sample * 0.35;
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  // WAV 头
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export { lerp };
