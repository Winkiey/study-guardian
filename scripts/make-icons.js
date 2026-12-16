/**
 * 生成 PWA 图标（PNG）。
 *
 * 为什么要有这个脚本：PWA 的 manifest 需要 PNG 图标，
 * 但我们不想在仓库里塞二进制源文件、也不想引入 canvas / sharp 之类的库。
 * 所以这里用纯 Node（zlib + CRC32 + 自己光栅化）把图标画出来。
 *
 * 造型（2026-12，图标定稿）：**纸底 + 墨色合上的书 + 垂出来的墨色书签**
 *   · 合上的书 = 学习 / 课程 / 资料；垂下来的书签 = 进度 / 标记；
 *   · 书签尾巴从书封底边垂出来（墨色剪影，不靠挖空）：缩到 16px 也认得出是「书 + 书签」；
 *   · 书封里留一道象牙白书脊、底部一条纸色书页边，让 192px 像一本合上的书；
 *   · 与 layout.js 的 brandMark()、favicon.svg 是同一套 64 单位几何
 *     （书封 x17 y10.5 w30 h35.5 rx4.5；书签尾巴 / 书脊 / 页边见下方常量）。
 *
 * 三种裁切：
 *   · icon-192 / icon-512：圆角纸底（透明角），对应 manifest 里 purpose "any"；
 *   · icon-maskable：满铺纸底（系统自己裁圆/方），书封在安全区内；
 *   · apple-touch-icon：满铺纸底（iOS 会自己加圆角，图里不要再带透明角）。
 *
 * 用法：node scripts/make-icons.js
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'src', 'web', 'public');

// ------------------------------------------------------------
// 最小 PNG 编码器
// ------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** 把 RGBA 像素数组编码成 PNG */
function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // 位深
  ihdr[9] = 6;   // 颜色类型：RGBA
  ihdr[10] = 0;  // 压缩方法
  ihdr[11] = 0;  // 滤波方法
  ihdr[12] = 0;  // 隔行扫描：无

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------------
// 图标造型：纸底 + 墨色合上的书 + 纸色书签（64 单位坐标系，与 SVG 同源）
// ------------------------------------------------------------

const TILE = [0xf5, 0xf3, 0xef];   // 暖纸色底
const INK = [0x16, 0x15, 0x13];    // 墨色书封
const PAPER = [0xf6, 0xf4, 0xf0];  // 书脊用的象牙白

const UNITS = 64;
const TILE_RX = 14;
const BOOK = { x: 17, y: 10.5, w: 30, h: 35.5, rx: 4.5 };
// 书签尾巴（从书封底边垂出来的墨色五边形；与 layout.js 的 BRAND_BOOKMARK 同形）
const BOOKMARK = [[36.5, 37.5], [43.5, 37.5], [43.5, 54], [40, 49.8], [36.5, 54]];
const PAGE_LINE = { x1: 21.5, x2: 42.5, y: 41.5, half: 0.8, alpha: 0.55, color: TILE };
const SPINE = { x: 23.5, y1: 15.5, y2: 36.5, half: 0.8, alpha: 0.3, color: PAPER };

/** 点是否在圆角矩形内（x0,y0,w,h,r） */
function inRoundRect(x, y, x0, y0, w, h, r) {
  if (x < x0 || x > x0 + w || y < y0 || y > y0 + h) return false;
  const px = Math.min(Math.max(x, x0 + r), x0 + w - r);
  const py = Math.min(Math.max(y, y0 + r), y0 + h - r);
  return (x - px) ** 2 + (y - py) ** 2 <= r * r;
}

/** 点是否在一条圆头线段上 */
function onSegment(x, y, x1, y1, x2, y2, half) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((x - x1) * dx + (y - y1) * dy) / len2));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return (x - cx) ** 2 + (y - cy) ** 2 <= half * half;
}

/** 点是否在多边形内（射线法；书签是个凹五边形） */
function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const blend = (a, b, alpha) => [
  a[0] * (1 - alpha) + b[0] * alpha,
  a[1] * (1 - alpha) + b[1] * alpha,
  a[2] * (1 - alpha) + b[2] * alpha,
];

/** 64 单位坐标里某点应该是什么颜色（先按层算好；采样时再由外向内判定） */
function inTile(x, y, fullBleed) {
  return fullBleed || inRoundRect(x, y, 0, 0, UNITS, UNITS, TILE_RX);
}
function colorAt(x, y) {
  const onBook = inRoundRect(x, y, BOOK.x, BOOK.y, BOOK.w, BOOK.h, BOOK.rx);
  if (onBook) {
    let c = INK;
    if (onSegment(x, y, SPINE.x, SPINE.y1, SPINE.x, SPINE.y2, SPINE.half)) c = blend(c, SPINE.color, SPINE.alpha);
    if (onSegment(x, y, PAGE_LINE.x1, PAGE_LINE.y, PAGE_LINE.x2, PAGE_LINE.y, PAGE_LINE.half)) {
      c = blend(c, PAGE_LINE.color, PAGE_LINE.alpha);
    }
    // 书签尾巴画在最上层（和书封同是墨色，盖住底边与页边）
    if (inPolygon(x, y, BOOKMARK)) c = INK;
    return c;
  }
  if (inPolygon(x, y, BOOKMARK)) return INK;
  return TILE;
}

/**
 * 渲染图标（4×4 超采样抗锯齿）。
 * @param {number} size 边长（px）
 * @param {{ fullBleed?: boolean }} opts fullBleed=true 时满铺纸底（遮罩版 / iOS 版）
 */
function renderIcon(size, { fullBleed = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const k = size / UNITS;
  const SS = 4;
  const samples = SS * SS;

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let tileHits = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const ux = (px + (sx + 0.5) / SS) / k;
          const uy = (py + (sy + 0.5) / SS) / k;
          if (!inTile(ux, uy, fullBleed)) continue;
          tileHits += 1;
          const c = colorAt(ux, uy);
          rSum += c[0];
          gSum += c[1];
          bSum += c[2];
        }
      }
      const idx = (py * size + px) * 4;
      if (tileHits === 0) {
        rgba[idx + 3] = 0;
        continue;
      }
      rgba[idx] = Math.round(rSum / tileHits);
      rgba[idx + 1] = Math.round(gSum / tileHits);
      rgba[idx + 2] = Math.round(bSum / tileHits);
      rgba[idx + 3] = Math.round((tileHits / samples) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

// ------------------------------------------------------------
// 输出
// ------------------------------------------------------------

function main() {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });

  const targets = [
    { file: 'icon-192.png', size: 192, fullBleed: false },
    { file: 'icon-512.png', size: 512, fullBleed: false },
    { file: 'icon-maskable.png', size: 512, fullBleed: true },
    { file: 'apple-touch-icon.png', size: 180, fullBleed: true },
  ];

  for (const target of targets) {
    const png = renderIcon(target.size, { fullBleed: target.fullBleed });
    const outPath = path.join(PUBLIC_DIR, target.file);
    fs.writeFileSync(outPath, png);
    console.log(`✓ ${target.file}  ${target.size}×${target.size}  ${(png.length / 1024).toFixed(1)} KB`);
  }

  console.log(`\n图标已生成到 ${PUBLIC_DIR}`);
}

main();
