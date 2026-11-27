import zlib from 'node:zlib';

/**
 * 纯 Node PNG 编码 + 2D 光栅化 + 3D 投影渲染。
 * 用途：白模视图 Clay 渲染、分镜占位图、视频帧序列（离线 Mock 生成管线）。
 * 生产环境中这些由 ComfyUI / 扩散模型 / Three.js 渲染 Worker 替代，接口不变。
 */

export type RGB = [number, number, number];

export class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer; // RGBA

  constructor(width: number, height: number, bg: RGB = [24, 26, 32]) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      this.data[i * 4] = bg[0];
      this.data[i * 4 + 1] = bg[1];
      this.data[i * 4 + 2] = bg[2];
      this.data[i * 4 + 3] = 255;
    }
  }

  setPixel(x: number, y: number, c: RGB): void {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 4;
    this.data[i] = Math.max(0, Math.min(255, Math.round(c[0])));
    this.data[i + 1] = Math.max(0, Math.min(255, Math.round(c[1])));
    this.data[i + 2] = Math.max(0, Math.min(255, Math.round(c[2])));
    this.data[i + 3] = 255;
  }

  fillRect(x0: number, y0: number, w: number, h: number, c: RGB): void {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(this.height, Math.round(y0 + h)); y++) {
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(this.width, Math.round(x0 + w)); x++) {
        this.setPixel(x, y, c);
      }
    }
  }

  fillPolygon(pts: Array<{ x: number; y: number }>, c: RGB): void {
    if (pts.length < 3) return;
    let ymin = Infinity;
    let ymax = -Infinity;
    for (const p of pts) {
      ymin = Math.min(ymin, p.y);
      ymax = Math.max(ymax, p.y);
    }
    const yStart = Math.max(0, Math.ceil(ymin));
    const yEnd = Math.min(this.height - 1, Math.floor(ymax));
    const edges: Array<[{ x: number; y: number }, { x: number; y: number }]> = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (a.y !== b.y) edges.push([a, b]);
    }
    for (let y = yStart; y <= yEnd; y++) {
      const xs: number[] = [];
      for (const [a, b] of edges) {
        const lo = Math.min(a.y, b.y);
        const hi = Math.max(a.y, b.y);
        if (y + 0.5 >= lo && y + 0.5 < hi) {
          const t = (y + 0.5 - a.y) / (b.y - a.y);
          xs.push(a.x + t * (b.x - a.x));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x0 = Math.max(0, Math.ceil(xs[k]));
        const x1 = Math.min(this.width - 1, Math.floor(xs[k + 1]));
        for (let x = x0; x <= x1; x++) this.setPixel(x, y, c);
      }
    }
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, c: RGB, thickness = 1): void {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
    if (steps === 0) {
      this.fillRect(x0 - thickness, y0 - thickness, thickness * 2, thickness * 2, c);
      return;
    }
    const half = Math.max(0.5, thickness / 2);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const x = x0 + t * (x1 - x0);
      const y = y0 + t * (y1 - y0);
      this.fillRect(x - half, y - half, half * 2 + 0.5, half * 2 + 0.5, c);
    }
  }

  drawPolygonOutline(pts: Array<{ x: number; y: number }>, c: RGB, thickness = 1): void {
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      this.drawLine(a.x, a.y, b.x, b.y, c, thickness);
    }
  }

  drawText(text: string, x: number, y: number, scale: number, c: RGB): void {
    let cx = x;
    for (const ch of text.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT['?'];
      if (glyph) {
        for (let row = 0; row < 7; row++) {
          for (let col = 0; col < 5; col++) {
            if (glyph[row][col] === 'X') {
              this.fillRect(cx + col * scale, y + row * scale, scale, scale, c);
            }
          }
        }
      }
      cx += 6 * scale;
    }
  }

  /** 垂直渐变背景 */
  gradientVertical(top: RGB, bottom: RGB): void {
    for (let y = 0; y < this.height; y++) {
      const t = y / Math.max(1, this.height - 1);
      const c: RGB = [
        top[0] + (bottom[0] - top[0]) * t,
        top[1] + (bottom[1] - top[1]) * t,
        top[2] + (bottom[2] - top[2]) * t,
      ];
      for (let x = 0; x < this.width; x++) this.setPixel(x, y, c);
    }
  }

  /** 胶片颗粒/噪点，用于模拟风格化 */
  grain(amount: number, seed: number): void {
    let s = seed >>> 0 || 1;
    const rnd = () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      return s / 0xffffffff;
    };
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const i = (y * this.width + x) * 4;
        const n = (rnd() - 0.5) * amount;
        this.data[i] = Math.max(0, Math.min(255, this.data[i] + n));
        this.data[i + 1] = Math.max(0, Math.min(255, this.data[i + 1] + n));
        this.data[i + 2] = Math.max(0, Math.min(255, this.data[i + 2] + n));
      }
    }
  }

  vignette(strength = 0.35): void {
    const cx = this.width / 2;
    const cy = this.height / 2;
    const maxD = Math.hypot(cx, cy);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const d = Math.hypot(x - cx, y - cy) / maxD;
        const f = 1 - strength * Math.pow(d, 2);
        const i = (y * this.width + x) * 4;
        this.data[i] = this.data[i] * f;
        this.data[i + 1] = this.data[i + 1] * f;
        this.data[i + 2] = this.data[i + 2] * f;
      }
    }
  }

  toPng(): Buffer {
    return encodePng(this.width, this.height, this.data);
  }
}

// ---------- PNG 编码 ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // 每行前置 filter byte 0
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- 3D 投影与白模渲染 ----------

export type Vec3 = [number, number, number];

export interface Camera {
  position: Vec3;
  target: Vec3;
  fovDeg: number;
}

export function lookAtBasis(cam: Camera) {
  const forward = norm(sub(cam.target, cam.position));
  const worldUp: Vec3 = [0, 1, 0];
  const right = norm(cross(forward, worldUp));
  const up = cross(right, forward);
  return { forward, right, up };
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export interface Projected {
  x: number;
  y: number;
  z: number; // 视空间深度
}

export function projectPoint(p: Vec3, cam: Camera, width: number, height: number): Projected | null {
  const { right, up, forward } = lookAtBasis(cam);
  const rel = sub(p, cam.position);
  const z = dot(rel, forward);
  if (z < 0.05) return null;
  const x = dot(rel, right);
  const y = dot(rel, up);
  const f = height / 2 / Math.tan(((cam.fovDeg / 2) * Math.PI) / 180);
  return { x: width / 2 + (f * x) / z, y: height / 2 - (f * y) / z, z };
}

/** 视空间变换（供近平面裁剪） */
function toView(p: Vec3, cam: Camera): Vec3 {
  const { right, up, forward } = lookAtBasis(cam);
  const rel = sub(p, cam.position);
  return [dot(rel, right), dot(rel, up), dot(rel, forward)];
}

/** 多边形近平面裁剪（z > NEAR） */
function clipNear(viewPts: Vec3[], near = 0.05): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < viewPts.length; i++) {
    const a = viewPts[i];
    const b = viewPts[(i + 1) % viewPts.length];
    const aIn = a[2] > near;
    const bIn = b[2] > near;
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      const t = (near - a[2]) / (b[2] - a[2]);
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), near]);
    }
  }
  return out;
}

export interface Face3D {
  pts: Vec3[];
  color: RGB;
  outline?: boolean;
}

function shade(base: RGB, lambert: number, ambient = 0.35): RGB {
  const f = ambient + (1 - ambient) * lambert;
  return [base[0] * f, base[1] * f, base[2] * f];
}

/**
 * 渲染一组 3D 面（画家算法 + Lambert 光照）。
 * lightDir：指向光源的方向（世界空间）。
 */
export function renderFaces(canvas: Canvas, faces: Face3D[], cam: Camera, lightDir: Vec3): void {
  const L = norm(lightDir);
  const projected: Array<{ pts: Projected[]; color: RGB; depth: number; outline: boolean }> = [];
  for (const face of faces) {
    const viewPts = face.pts.map((p) => toView(p, cam));
    const clipped = clipNear(viewPts);
    if (clipped.length < 3) continue;
    // 面法线（世界空间）
    const u: Vec3 = sub(face.pts[1], face.pts[0]);
    const v: Vec3 = sub(face.pts[2], face.pts[0]);
    const n = norm(cross(u, v));
    const lambert = Math.max(0, dot(n, L));
    const screenPts: Projected[] = [];
    let depthSum = 0;
    for (const vp of clipped) {
      const z = vp[2];
      if (z < 0.05) {
        screenPts.length = 0;
        break;
      }
      const f = canvas.height / 2 / Math.tan(((cam.fovDeg / 2) * Math.PI) / 180);
      screenPts.push({ x: canvas.width / 2 + (f * vp[0]) / z, y: canvas.height / 2 - (f * vp[1]) / z, z });
      depthSum += z;
    }
    if (screenPts.length < 3) continue;
    projected.push({
      pts: screenPts,
      color: shade(face.color, lambert),
      depth: depthSum / screenPts.length,
      outline: face.outline ?? true,
    });
  }
  projected.sort((a, b) => b.depth - a.depth); // 远->近
  for (const f of projected) {
    canvas.fillPolygon(f.pts, f.color);
    if (f.outline) {
      const darker: RGB = [f.color[0] * 0.55, f.color[1] * 0.55, f.color[2] * 0.55];
      canvas.drawPolygonOutline(f.pts, darker, 1);
    }
  }
}

/** 轴对齐盒子的 6 个面 */
export function boxFaces(center: Vec3, size: Vec3, color: RGB, rotYRad = 0): Face3D[] {
  const [w, h, d] = [size[0] / 2, size[1] / 2, size[2] / 2];
  const corners: Vec3[] = [
    [-w, -h, -d], [w, -h, -d], [w, h, -d], [-w, h, -d],
    [-w, -h, d], [w, -h, d], [w, h, d], [-w, h, d],
  ].map(([x, y, z]) => {
    const rx = x * Math.cos(rotYRad) + z * Math.sin(rotYRad);
    const rz = -x * Math.sin(rotYRad) + z * Math.cos(rotYRad);
    return [center[0] + rx, center[1] + y, center[2] + rz] as Vec3;
  });
  const idx = [
    [0, 1, 2, 3], // 前
    [5, 4, 7, 6], // 后
    [4, 0, 3, 7], // 左
    [1, 5, 6, 2], // 右
    [3, 2, 6, 7], // 上
    [4, 5, 1, 0], // 下
  ];
  return idx.map((quad) => ({ pts: quad.map((i) => corners[i]), color, outline: true }));
}

export function hexToRgb(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [128, 128, 128];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ---------- 5x7 点阵字体 ----------

export const FONT: Record<string, string[]> = buildFont();

function buildFont(): Record<string, string[]> {
  const G = (rows: string[]) => rows;
  const map: Record<string, string[]> = {
    ' ': G(['.....', '.....', '.....', '.....', '.....', '.....', '.....']),
    A: G(['.XXX.', 'X...X', 'X...X', 'XXXXX', 'X...X', 'X...X', 'X...X']),
    B: G(['XXXX.', 'X...X', 'X...X', 'XXXX.', 'X...X', 'X...X', 'XXXX.']),
    C: G(['.XXXX', 'X....', 'X....', 'X....', 'X....', 'X....', '.XXXX']),
    D: G(['XXX..', 'X..X.', 'X...X', 'X...X', 'X...X', 'X..X.', 'XXX..']),
    E: G(['XXXXX', 'X....', 'X....', 'XXXX.', 'X....', 'X....', 'XXXXX']),
    F: G(['XXXXX', 'X....', 'X....', 'XXXX.', 'X....', 'X....', 'X....']),
    G: G(['.XXX.', 'X...X', 'X....', 'X.XXX', 'X...X', 'X...X', '.XXXX']),
    H: G(['X...X', 'X...X', 'X...X', 'XXXXX', 'X...X', 'X...X', 'X...X']),
    I: G(['XXXXX', '..X..', '..X..', '..X..', '..X..', '..X..', 'XXXXX']),
    J: G(['..XXX', '...X.', '...X.', '...X.', '...X.', 'X..X.', '.XX..']),
    K: G(['X...X', 'X..X.', 'X.X..', 'XX...', 'X.X..', 'X..X.', 'X...X']),
    L: G(['X....', 'X....', 'X....', 'X....', 'X....', 'X....', 'XXXXX']),
    M: G(['X...X', 'XX.XX', 'X.X.X', 'X.X.X', 'X...X', 'X...X', 'X...X']),
    N: G(['X...X', 'XX..X', 'X.X.X', 'X..XX', 'X...X', 'X...X', 'X...X']),
    O: G(['.XXX.', 'X...X', 'X...X', 'X...X', 'X...X', 'X...X', '.XXX.']),
    P: G(['XXXX.', 'X...X', 'X...X', 'XXXX.', 'X....', 'X....', 'X....']),
    Q: G(['.XXX.', 'X...X', 'X...X', 'X...X', 'X.X.X', 'X..X.', '.XX.X']),
    R: G(['XXXX.', 'X...X', 'X...X', 'XXXX.', 'X.X..', 'X..X.', 'X...X']),
    S: G(['.XXXX', 'X....', 'X....', '.XXX.', '....X', '....X', 'XXXX.']),
    T: G(['XXXXX', '..X..', '..X..', '..X..', '..X..', '..X..', '..X..']),
    U: G(['X...X', 'X...X', 'X...X', 'X...X', 'X...X', 'X...X', '.XXX.']),
    V: G(['X...X', 'X...X', 'X...X', 'X...X', 'X...X', '.X.X.', '..X..']),
    W: G(['X...X', 'X...X', 'X...X', 'X.X.X', 'X.X.X', 'XX.XX', 'X...X']),
    X: G(['X...X', 'X...X', '.X.X.', '..X..', '.X.X.', 'X...X', 'X...X']),
    Y: G(['X...X', 'X...X', '.X.X.', '..X..', '..X..', '..X..', '..X..']),
    Z: G(['XXXXX', '....X', '...X.', '..X..', '.X...', 'X....', 'XXXXX']),
    '0': G(['.XXX.', 'X...X', 'X..XX', 'X.X.X', 'XX..X', 'X...X', '.XXX.']),
    '1': G(['..X..', '.XX..', '..X..', '..X..', '..X..', '..X..', '.XXX.']),
    '2': G(['.XXX.', 'X...X', '....X', '...X.', '..X..', '.X...', 'XXXXX']),
    '3': G(['XXXXX', '...X.', '..X..', '...X.', '....X', 'X...X', '.XXX.']),
    '4': G(['...X.', '..XX.', '.X.X.', 'X..X.', 'XXXXX', '...X.', '...X.']),
    '5': G(['XXXXX', 'X....', 'XXXX.', '....X', '....X', 'X...X', '.XXX.']),
    '6': G(['..XX.', '.X...', 'X....', 'XXXX.', 'X...X', 'X...X', '.XXX.']),
    '7': G(['XXXXX', '....X', '...X.', '..X..', '.X...', '.X...', '.X...']),
    '8': G(['.XXX.', 'X...X', 'X...X', '.XXX.', 'X...X', 'X...X', '.XXX.']),
    '9': G(['.XXX.', 'X...X', 'X...X', '.XXXX', '....X', '...X.', '.XX..']),
    '-': G(['.....', '.....', '.....', 'XXXXX', '.....', '.....', '.....']),
    '.': G(['.....', '.....', '.....', '.....', '.....', '..XX.', '..XX.']),
    ',': G(['.....', '.....', '.....', '.....', '..XX.', '..X..', 'X....']),
    ':': G(['.....', '..XX.', '..XX.', '.....', '..XX.', '..XX.', '.....']),
    '!': G(['..X..', '..X..', '..X..', '..X..', '..X..', '.....', '..X..']),
    '?': G(['.XXX.', 'X...X', '....X', '...X.', '..X..', '.....', '..X..']),
    '/': G(['....X', '....X', '...X.', '..X..', '.X...', 'X....', 'X....']),
    '(': G(['...X.', '..X..', '.X...', '.X...', '.X...', '..X..', '...X.']),
    ')': G(['.X...', '..X..', '...X.', '...X.', '...X.', '..X..', '.X...']),
    '+': G(['.....', '..X..', '..X..', 'XXXXX', '..X..', '..X..', '.....']),
    '_': G(['.....', '.....', '.....', '.....', '.....', '.....', 'XXXXX']),
    '=': G(['.....', '.....', 'XXXXX', '.....', 'XXXXX', '.....', '.....']),
    '%': G(['XX..X', 'XX..X', '...X.', '..X..', '.X...', 'X..XX', 'X..XX']),
    '&': G(['.XX..', 'X..X.', 'X.X..', '.X...', 'X.X.X', 'X..X.', '.XX.X']),
    '*': G(['.....', 'X.X.X', '.XXX.', 'XXXXX', '.XXX.', 'X.X.X', '.....']),
    '#': G(['.X.X.', 'XXXXX', '.X.X.', '.X.X.', 'XXXXX', '.X.X.', '.....']),
    '<': G(['...X.', '..X..', '.X...', 'X....', '.X...', '..X..', '...X.']),
    '>': G(['.X...', '..X..', '...X.', '....X', '...X.', '..X..', '.X...']),
    '"': G(['.X.X.', '.X.X.', '.....', '.....', '.....', '.....', '.....']),
    "'": G(['..X..', '..X..', '.....', '.....', '.....', '.....', '.....']),
  };
  return map;
}

/** 稳定哈希（种子/缓存键） */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 从种子构造确定性随机序列 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
