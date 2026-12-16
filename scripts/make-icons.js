/**
 * 生成 PWA 图标（PNG）。
 *
 * 为什么要有这个脚本：PWA 的 manifest 需要 PNG 图标，
 * 但我们不想在仓库里塞二进制源文件、也不想引入 canvas / sharp 之类的库。
 * 所以这里用纯 Node（zlib + CRC32 + 自己光栅化一条字形轮廓）把图标画出来。
 *
 * 造型（2026-12 第三轮）：墨色圆角方块 + 象牙白衬线「守」。
 *   · 字形取自 Noto Serif SC（OFL，见 src/web/public/fonts/noto-serif-sc/OFL.txt），
 *     轮廓已经转成 path，存在 GLYPH_PATH 里 —— 不依赖系统里装了什么字体；
 *   · 同一个造型贯穿：侧栏品牌印记（layout.js 的 brandMark）、登录页、favicon.svg、
 *     手机主屏图标（本脚本产出）。改造型时三处要一起改（favicon.svg 里有提示）。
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

/**
 * 把 RGBA 像素数组编码成 PNG。
 * @param {number} width
 * @param {number} height
 * @param {Buffer} rgba 长度 = width * height * 4
 */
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
// 图标造型：墨底 + 象牙白「守」
// ------------------------------------------------------------

// 与 layout.js 的 BRAND_MARK_PATH / favicon.svg 是同一份轮廓（Noto Serif SC，U+5B88）
const GLYPH_PATH = 'M850 680L887 717L955 651Q950 647 940.5 645.5Q931 644 916 643Q897 616 865 583.5Q833 551 806 528L791 536Q803 556 816.5 582Q830 608 842 634.5Q854 661 861 680ZM169 730Q183 676 177.5 636Q172 596 156 570.5Q140 545 121 532Q110 524 97 520Q84 516 73.5 518Q63 520 57 529Q52 541 58 553Q64 565 77 573Q98 585 116 608Q134 631 143.5 662.5Q153 694 150 729ZM873 680L873 650L156 650L156 680ZM448 836Q488 821 512.5 802.5Q537 784 548.5 765.5Q560 747 561.5 731.5Q563 716 557 706Q551 696 540.5 694Q530 692 517 701Q511 733 486.5 769.5Q462 806 436 828ZM850 479Q850 479 858 472.5Q866 466 878.5 456Q891 446 904.5 434.5Q918 423 929 412Q928 404 921.5 400Q915 396 904 396L104 396L95 426L807 426ZM241 343Q299 317 336 288Q373 259 392 231.5Q411 204 416.5 181Q422 158 417 143Q412 128 399.5 124Q387 120 371 131Q364 165 341 203Q318 241 288 275.5Q258 310 229 334ZM701 586Q699 576 691 569.5Q683 563 665 561L665 9Q665 -13 658.5 -30.5Q652 -48 630.5 -59.5Q609 -71 563 -76Q560 -65 554 -55.5Q548 -46 536 -40Q523 -34 495.5 -28.5Q468 -23 426 -19L426 -2Q426 -2 447.5 -3.5Q469 -5 498.5 -7Q528 -9 554 -10.5Q580 -12 590 -12Q608 -12 614.5 -6.5Q621 -1 621 13L621 596Z';

const BG = [0x16, 0x15, 0x13];   // 墨
const FG = [0xf6, 0xf4, 0xf0];   // 象牙白（与 favicon / 品牌印记一致）
const CX = (54.727 + 955) / 2;
const CY = (836 + -76) / 2;
const GLYPH_H = 836 - -76;
const GLYPH_W = 955 - 54.727;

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
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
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

/** 把一个点（字体单位）映射到像素坐标 */
function mapPoint(gx, gy, size, glyphH) {
  const s = glyphH / GLYPH_H;
  return [(gx - CX) * s + size / 2, size / 2 - (gy - CY) * s];
}

// 把字形预先映射到 0..glyphH 的归一化坐标里，之后按图标尺寸缩放即可
const NORM_CONTOURS = CONTOURS.map((c) => c.map(([gx, gy]) => {
  const s = 1 / GLYPH_H;
  return [(gx - CX) * s, -(gy - CY) * s]; // y 翻转成向下，中心在原点
}));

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

/** 点是否在圆角矩形内（0..size 坐标系） */
function inRoundedRect(x, y, size, r) {
  if (r <= 0) return x >= 0 && x <= size && y >= 0 && y <= size;
  const cx = Math.min(Math.max(x, r), size - r);
  const cy = Math.min(Math.max(y, r), size - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/**
 * 渲染图标（4×4 超采样抗锯齿）。
 * @param {number} size 边长
 * @param {boolean} maskable 可遮罩版本：满铺墨底、字形缩到安全区
 */
function renderIcon(size, maskable = false) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = maskable ? 0 : size * 0.219; // 与大图标 rx=14/64 同比例
  const glyphH = size * (maskable ? 0.40 : 0.54); // 掩码版留出安全区内边距
  const SS = 4;
  const samples = SS * SS;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let rectHits = 0;
      let glyphHits = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const x = px + (sx + 0.5) / SS;
          const y = py + (sy + 0.5) / SS;
          if (!inRoundedRect(x, y, size, radius)) continue;
          rectHits += 1;
          // 归一化到「字形高 = 1」的坐标再查
          const nx = (x - size / 2) / glyphH;
          const ny = (y - size / 2) / glyphH;
          if (Math.abs(nx) <= 0.55 && Math.abs(ny) <= 0.55 && inGlyph(nx, ny)) glyphHits += 1;
        }
      }
      const idx = (py * size + px) * 4;
      if (rectHits === 0) {
        rgba[idx + 3] = 0;
        continue;
      }
      const fg = glyphHits / rectHits;
      rgba[idx] = Math.round(BG[0] * (1 - fg) + FG[0] * fg);
      rgba[idx + 1] = Math.round(BG[1] * (1 - fg) + FG[1] * fg);
      rgba[idx + 2] = Math.round(BG[2] * (1 - fg) + FG[2] * fg);
      rgba[idx + 3] = Math.round((rectHits / samples) * 255);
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
    { file: 'icon-192.png', size: 192, maskable: false },
    { file: 'icon-512.png', size: 512, maskable: false },
    { file: 'icon-maskable.png', size: 512, maskable: true },
    { file: 'apple-touch-icon.png', size: 180, maskable: false },
  ];

  for (const target of targets) {
    const png = renderIcon(target.size, target.maskable);
    const outPath = path.join(PUBLIC_DIR, target.file);
    fs.writeFileSync(outPath, png);
    console.log(`✓ ${target.file}  ${target.size}×${target.size}  ${(png.length / 1024).toFixed(1)} KB`);
  }

  console.log(`\n图标已生成到 ${PUBLIC_DIR}`);
}

main();
