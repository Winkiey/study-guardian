/**
 * 生成 PWA 图标（PNG）。
 *
 * 为什么要有这个脚本：PWA 的 manifest 需要 PNG 图标，
 * 但我们不想在仓库里塞二进制源文件、也不想引入 canvas / sharp 之类的库。
 * 所以这里用纯 Node（zlib + CRC32 + 自己光栅化）把图标画出来。
 *
 * 造型（2026-12，图标第二次改）：**纸底圆印**
 *   · 暖纸色圆角方块 + 墨色实心圆印 + 纸色衬线「守」（wght 800，白文印）；
 *   · 字形取自 Noto Serif SC（OFL，见 src/web/public/fonts/noto-serif-sc/OFL.txt），
 *     轮廓已经转成 path，存在 GLYPH_PATH 里 —— 不依赖系统里装了什么字体；
 *   · 同一个造型贯穿：侧栏品牌印记（layout.js 的 brandMark）、登录页、favicon.svg、
 *     手机主屏图标（本脚本产出）。改造型时这几处要一起改（favicon.svg 里有提示）。
 *
 * 三种裁切：
 *   · icon-192 / icon-512：圆角纸底（透明角），对应 manifest 里 purpose "any"；
 *   · icon-maskable：满铺纸底（系统自己裁圆/方），内容收在安全区里；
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
// 图标造型：纸底圆印（与 layout.js / favicon.svg 同源）
// ------------------------------------------------------------

/** 与 layout.js 的 BRAND_MARK_PATH / favicon.svg 是同一份轮廓：Noto Serif SC wght 800，U+5B88 */
const GLYPH_PATH = 'M789 680L857 747L973 637Q967 631 958.5 628.5Q950 626 934 625Q906 600 862 569.5Q818 539 780 519L772 526Q778 548 783.5 576.5Q789 605 794 632.5Q799 660 800 680ZM171 741Q197 679 199 630Q201 581 185.5 547Q170 513 144 497Q126 485 103 485.5Q80 486 60 499Q40 512 32 536Q23 570 39 595Q55 620 84 634Q101 642 118.5 658.5Q136 675 148 696.5Q160 718 159 741ZM847 680L847 652L161 652L161 680ZM404 850Q484 852 528 835.5Q572 819 589 793.5Q606 768 601 742Q596 716 575.5 698Q555 680 525 678Q495 676 463 700Q463 741 445 780.5Q427 820 398 844ZM818 524Q818 524 831 514Q844 504 863.5 488.5Q883 473 904.5 455.5Q926 438 944 422Q943 414 934.5 410Q926 406 915 406L80 406L72 434L748 434ZM204 375Q289 357 339 326Q389 295 410 260.5Q431 226 428.5 194Q426 162 407.5 141.5Q389 121 360 119Q331 117 297 142Q291 183 275.5 223.5Q260 264 239 301.5Q218 339 196 369ZM730 603Q729 592 721 585.5Q713 579 696 577L696 60Q696 15 683.5 -18Q671 -51 632 -70Q593 -89 514 -97Q511 -63 504.5 -40Q498 -17 482 -1Q466 14 442 26Q418 38 370 46L370 59Q370 59 392 58Q414 57 444 55Q474 53 500.5 52Q527 51 537 51Q550 51 555 55.5Q560 60 560 69L560 618Z';
/** 字形轮廓的字体单位包围盒（wght 800 的那份，供居中换算用） */
const GLYPH_BBOX = { minX: 28.76, minY: -97, maxX: 973, maxY: 850.2162162162163 };

// 颜色（纸 / 墨 / 象牙白；与 app.css 的 --c-bg / --c-text / logo 同色系）
const TILE = [0xf5, 0xf3, 0xef];   // 暖纸色底
const INK = [0x16, 0x15, 0x13];    // 墨色圆印
const PAPER = [0xf6, 0xf4, 0xf0];  // 纸色「守」

// 64 单位坐标系里的几何（与 favicon.svg / layout.js 一致）
const UNITS = 64;
const TILE_RX = 14;
const SEAL_CX = 32;
const SEAL_CY = 31.6;
const SEAL_R = 24.2;
const GLYPH_H = 29.5;
const GLYPH_DY = -0.4;

/** 把 GLYPH_PATH 展平成若干条闭合折线（只用到 M / L / Q / Z，坐标是字体单位、y 向上） */
function flattenGlyph() {
  const tokens = GLYPH_PATH.match(/[MLQZ]|-?\d*\.?\d+/g) || [];
  const contours = [];
  let cur = null;
  let i = 0;
  let x = 0;
  let y = 0;
  let cmd = '';
  while (i < tokens.length) {
    if (/[MLQZ]/.test(tokens[i])) cmd = tokens[i++];
    if (cmd === 'Z') {
      if (cur && cur.length) contours.push(cur);
      cur = null;
      cmd = '';
      continue;
    }
    if (cmd === 'M') {
      x = Number(tokens[i++]);
      y = Number(tokens[i++]);
      cur = [[x, y]];
      cmd = 'L';
    } else if (cmd === 'L') {
      x = Number(tokens[i++]);
      y = Number(tokens[i++]);
      cur.push([x, y]);
    } else if (cmd === 'Q') {
      const cx = Number(tokens[i++]);
      const cy = Number(tokens[i++]);
      const nx = Number(tokens[i++]);
      const ny = Number(tokens[i++]);
      const steps = 10;
      for (let st = 1; st <= steps; st += 1) {
        const t = st / steps;
        const u = 1 - t;
        cur.push([
          u * u * x + 2 * u * t * cx + t * t * nx,
          u * u * y + 2 * u * t * cy + t * t * ny,
        ]);
      }
      x = nx;
      y = ny;
    } else {
      i += 1; // 出现不认识的记号就跳过，别死循环
    }
  }
  if (cur && cur.length) contours.push(cur);
  return contours;
}

const CONTOURS = flattenGlyph();

// 归一到「字形高 = 1、中心在原点、y 向下」的坐标，判定时就不用反复换算
const GLYPH_W = GLYPH_BBOX.maxX - GLYPH_BBOX.minX;
const GLYPH_UNIT_H = GLYPH_BBOX.maxY - GLYPH_BBOX.minY;
const GLYPH_CX = (GLYPH_BBOX.minX + GLYPH_BBOX.maxX) / 2;
const GLYPH_CY = (GLYPH_BBOX.minY + GLYPH_BBOX.maxY) / 2;
const NORM_CONTOURS = CONTOURS.map((c) => c.map(([gx, gy]) => [
  (gx - GLYPH_CX) / GLYPH_UNIT_H,
  -(gy - GLYPH_CY) / GLYPH_UNIT_H,
]));

/** 判断归一化坐标（-0.5..0.5 为字形高）里的点是否在字形内（非零环绕规则） */
function inGlyph(nx, ny) {
  let winding = 0;
  for (const c of NORM_CONTOURS) {
    for (let i = 0; i < c.length; i += 1) {
      const [x1, y1] = c[i];
      const [x2, y2] = c[(i + 1) % c.length];
      if (y1 <= ny && y2 > ny) {
        if ((x2 - x1) * (ny - y1) - (nx - x1) * (y2 - y1) > 0) winding += 1;
      } else if (y1 > ny && y2 <= ny) {
        if ((x2 - x1) * (ny - y1) - (nx - x1) * (y2 - y1) < 0) winding -= 1;
      }
    }
  }
  return winding !== 0;
}

/** 点是否在圆角矩形内（像素坐标系 0..size） */
function inRoundedRect(x, y, size, r) {
  if (r <= 0) return x >= 0 && x <= size && y >= 0 && y <= size;
  const px = Math.min(Math.max(x, r), size - r);
  const py = Math.min(Math.max(y, r), size - r);
  return (x - px) ** 2 + (y - py) ** 2 <= r * r;
}

/**
 * 渲染图标（4×4 超采样抗锯齿）。
 * 每层按「字形 > 圆印 > 纸底」叠：先看采样点落在哪一层，再按覆盖率合成。
 * @param {number} size 边长
 * @param {{ fullBleed?: boolean }} opts fullBleed=true 时满铺纸底（遮罩版 / iOS 版）
 */
function renderIcon(size, { fullBleed = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const k = size / UNITS;
  const radius = fullBleed ? 0 : TILE_RX * k;
  const cx = SEAL_CX * k;
  const cy = SEAL_CY * k;
  const rr = SEAL_R * k;
  const glyphUnit = GLYPH_H * k;   // 「字形高 = 1」在像素里的长度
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
          const x = px + (sx + 0.5) / SS;
          const y = py + (sy + 0.5) / SS;
          if (!fullBleed && !inRoundedRect(x, y, size, radius)) continue;
          tileHits += 1;
          // 归一化到「圆印中心为原点、字形高 = 1」的坐标
          const ux = (x - cx) / glyphUnit;
          const uy = (y - cy) / glyphUnit;
          let color = TILE;
          if (ux * ux + uy * uy <= (rr / glyphUnit) ** 2) {
            color = INK;
            if (Math.abs(ux) <= 0.55 && Math.abs(uy) <= 0.55 && inGlyph(ux, uy)) color = PAPER;
          }
          rSum += color[0];
          gSum += color[1];
          bSum += color[2];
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
