/**
 * 设计令牌的守卫测试。
 *
 * 为什么需要它：颜色是**唯一一种改错了不会报错**的东西。
 * 把 --c-text-3 改浅一点，页面照样渲染、功能测试照样全绿，
 * 只是日期和教室那些小字变得看不清了 —— 而且只在某些底色上才看不清。
 * 所以这里把三件事钉成断言：
 *
 *   1. 对比度必须达标（按「它能落到的最差底色」算，不是按白底算）。
 *   2. 2026-12 第三轮起全站是**黑白**的：所有颜色令牌都必须是中性灰
 *      （三通道差 ≤ 12），不许再冒出彩色强调色 / 彩色状态色。
 *   3. 玻璃与反色面：面板是半透明 + 模糊；浅色模式下大块（玻璃）必须是浅色，
 *      深色的反色面只留给主按钮这类小块。
 *
 * 这个文件里的色值是从 app.css 里**解析出来的真实值**，不是抄一遍常量 ——
 * 抄常量的话，改了 CSS 而忘了改测试，两边就永远对不上了。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const CSS = fs.readFileSync(path.join(root, 'src/web/public/app.css'), 'utf8');
// 拆规则用：先去掉注释，否则注释里的逗号和文字会粘到选择器上
const PLAIN = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

// ============================================================
// 从 CSS 里把令牌抠出来
// ============================================================

/** 从 start 处的 `{` 开始，返回配对的花括号内部内容 */
function blockAt(src, braceIndex) {
  let depth = 0;
  for (let i = braceIndex; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(braceIndex + 1, i);
    }
  }
  throw new Error('花括号没配平');
}

function tokensIn(selector) {
  const at = CSS.indexOf(selector);
  assert.notEqual(at, -1, `app.css 里找不到选择器 ${selector}`);
  const brace = CSS.indexOf('{', at);
  const body = blockAt(CSS, brace);
  const out = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const light = tokensIn('\n:root {');
const darkByAttr = tokensIn(":root[data-theme='dark'] {");
const darkByMedia = tokensIn(":root:not([data-theme='light']) {");

// ============================================================
// 色值工具（真实 WCAG 公式）
// ============================================================

function parseColor(input) {
  const s = String(input).trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (hexMatch) {
    const h = hexMatch[1].length === 3
      ? hexMatch[1].split('').map((c) => c + c).join('')
      : hexMatch[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const fn = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (fn) {
    const parts = fn[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }
  throw new Error(`看不懂的颜色写法：${s}`);
}

function toRgba(x) {
  return typeof x === 'string' ? parseColor(x) : x;
}

/** 把半透明色叠到某个底色上，得到实际渲染出来的颜色 */
function over(color, base) {
  const c = toRgba(color);
  const b = toRgba(base);
  const mix = (x, y) => x * c.a + y * (1 - c.a);
  return { r: mix(c.r, b.r), g: mix(c.g, b.g), b: mix(c.b, b.b), a: 1 };
}

function luminance({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function ratio(fg, bg) {
  const [x, y] = [luminance(fg), luminance(bg)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** 文字色压在（可能半透明的）底色上时的对比度 */
function textOn(T, textToken, bgToken) {
  const base = parseColor(T[bgToken]).a < 1 ? over(T[bgToken], '#ffffff') : parseColor(T[bgToken]);
  const fg = over(T[textToken], base);
  return ratio(fg, base);
}

/** 文字压在「玻璃面」上的对比度：玻璃先叠到页面底上 */
function textOnGlass(T, textToken, glassToken = 'c-glass-bg', underToken = 'c-bg') {
  const glass = parseColor(T[glassToken]);
  const under = parseColor(T[underToken]);
  const bg = over(glass, under);
  return ratio(over(T[textToken], bg), bg);
}

/** 半透明底色叠在另一个底色上，再压文字 */
function textOnSoft(T, textToken, softToken, underToken) {
  const under = parseColor(T[underToken]);
  const bg = over(T[softToken], under);
  return ratio(over(T[textToken], bg), bg);
}

const SURFACES = ['bg', 'surface', 'surface-2', 'surface-3'];
const TEXTISH = ['text', 'text-2', 'text-3', 'primary', 'success', 'warn', 'danger'];
const normalize = (n) => `c-${n}`;

// ============================================================
// 1. 两套深色必须一致
// ============================================================

describe('深色模式的两份定义不许各写各的', () => {
  test('★ 跟随系统 与 手动切深色 用的是同一套色值', () => {
    const keys = new Set([...Object.keys(darkByAttr), ...Object.keys(darkByMedia)]);
    const diff = [];
    for (const k of keys) {
      if (darkByAttr[k] !== darkByMedia[k]) {
        diff.push(`${k}：手动=${darkByAttr[k]} / 跟随系统=${darkByMedia[k]}`);
      }
    }
    assert.deepEqual(diff, [], `这两块深色定义不一致：\n${diff.join('\n')}`);
  });
});

// ============================================================
// 2. 每个用到的令牌都得有定义
// ============================================================

describe('令牌引用不许写错名字', () => {
  test('★ var(--c-xxx) 引用的令牌都定义过', () => {
    const defined = new Set();
    for (const m of CSS.matchAll(/(^|[\s{;])(--[\w-]+)\s*:/g)) defined.add(m[2].slice(2));

    // 这些不在 CSS 里定义，而是由模板/JS 用内联 style 传进来的。
    // 课程颜色已经不上界面了（--dot-color / --block-color 这些已删掉）。
    const FROM_TEMPLATE = new Set([
      'color',        // 完成时粒子（app.js 的 burstConfetti 用 --color 传黑白灰）
      'size', 'delay', 'tx', 'ty', 'rot', // 动画参数（入场位移、旋转、错峰延迟）
      'now-offset',   // 课表「当前时间线」的纵向位置
      'pct',          // 课表「正在上课」进度条的宽度百分比
      'tabbar-cols',  // 底部导航的列数
    ]);

    const missing = new Set();
    for (const m of CSS.matchAll(/var\((--[\w-]+)/g)) {
      const name = m[1].slice(2);
      if (defined.has(name) || FROM_TEMPLATE.has(name)) continue;
      missing.add(m[1]);
    }
    assert.deepEqual([...missing], [], `这些令牌被引用但没有定义：${[...missing].join('、')}`);

    // 课程颜色的内联变量已经全部清掉 —— 谁再写回来，这条会提醒他去更新白名单
    for (const gone of ['dot-color', 'chip-color', 'block-color', 'card-color', 'next-up-color']) {
      assert.ok(!CSS.includes(`var(--${gone}`), `CSS 里又出现了课程颜色变量 --${gone} —— 这一版是黑白的`);
    }
  });
});

// ============================================================
// 3. 对比度
// ============================================================

for (const [themeName, T] of [['浅色', light], ['深色', darkByAttr]]) {
  describe(`${themeName}模式的对比度`, () => {
    test('★ 正文/说明/三级文字/主色/状态色，压在任何一层底色上都 ≥4.5:1', () => {
      const bad = [];
      for (const t of TEXTISH) {
        for (const s of SURFACES) {
          const r = textOn(T, normalize(t), normalize(s));
          if (r < 4.5) bad.push(`${t} on ${s} = ${r.toFixed(2)}`);
        }
      }
      assert.deepEqual(bad, [], `对比度不足：\n${bad.join('\n')}`);
    });

    test('★ 状态色压在自己的浅色底上（那层底又叠在最深面板上）也 ≥4.5:1', () => {
      const bad = [];
      for (const name of ['success', 'warn', 'danger']) {
        const r = textOnSoft(T, normalize(name), normalize(`${name}-soft`), 'c-surface-3');
        if (r < 4.5) bad.push(`${name} on ${name}-soft/surface-3 = ${r.toFixed(2)}`);
      }
      assert.deepEqual(bad, [], `状态色压自己浅底时对比度不足：\n${bad.join('\n')}`);
    });

    test('★ 玻璃面上的文字也要 ≥4.5:1（玻璃先叠在页面底上再算）', () => {
      const bad = [];
      for (const t of TEXTISH) {
        for (const glass of ['c-glass-bg', 'c-glass-bg-strong']) {
          const r = textOnGlass(T, normalize(t), glass);
          if (r < 4.5) bad.push(`${t} on ${glass}/bg = ${r.toFixed(2)}`);
        }
      }
      assert.deepEqual(bad, [], `玻璃上的文字对比度不足：\n${bad.join('\n')}`);
    });

    test('★ 反色面上的字要够清楚（主按钮 / 徽标那块墨）', () => {
      // 反色面：浅色=墨底纸字，深色=纸底墨字。主按钮、已过期徽标都靠它。
      const fg = ratio(parseColor(T['c-inverse-fg']), parseColor(T['c-inverse-bg']));
      const muted = ratio(parseColor(T['c-inverse-muted']), parseColor(T['c-inverse-bg']));
      assert.ok(fg >= 7, `反色面主文字只有 ${fg.toFixed(2)}:1`);
      assert.ok(muted >= 4.5, `反色面次要文字只有 ${muted.toFixed(2)}:1`);
    });

    test('★ 实心语义底（success/warn/danger-solid）压白字 ≥4.5:1', () => {
      const white = { r: 255, g: 255, b: 255, a: 1 };
      const bad = [];
      for (const name of ['success-solid', 'warn-solid', 'danger-solid']) {
        const r = ratio(white, parseColor(T[`c-${name}`]));
        if (r < 4.5) bad.push(`${name} ${T[`c-${name}`]} + 白字 = ${r.toFixed(2)}`);
      }
      assert.deepEqual(bad, [], `白字压不住这些实心底：\n${bad.join('\n')}`);
    });

    test('主色当文字色够清楚', () => {
      const worst = SURFACES
        .map((s) => textOn(T, 'c-primary', normalize(s)))
        .reduce((a, b) => Math.min(a, b));
      assert.ok(worst >= 4.5, `主色当文字时最差只有 ${worst.toFixed(2)}:1`);
    });
  });
}

// ============================================================
// 4. 全站黑白：所有颜色令牌必须是中性灰
// ============================================================

/** 令牌值是不是颜色（hex / rgb / rgba）；shadow / ambient / grain 那些不算 */
function colorOf(token) {
  const v = light[token] ?? darkByAttr[token] ?? '';
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v) || /^rgba?\(/.test(v)) return parseColor(v);
  return null;
}

describe('全站是黑白的（第三轮）', () => {
  test('★★ 所有 --c-* 颜色令牌都接近中性灰（三通道最大差 ≤ 12）', () => {
    const bad = [];
    for (const [themeName, T] of [['浅色', light], ['深色', darkByAttr]]) {
      for (const key of Object.keys(T)) {
        if (!key.startsWith('c-')) continue;
        // 阴影 / 环境光 / 纸纹不是「颜色」；但浅色玻璃是白色、玻璃边是白/黑，都算
        if (/shadow|ambient|grain/.test(key)) continue;
        const v = T[key];
        if (!(/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v) || /^rgba?\(/.test(v))) continue;
        const c = parseColor(v);
        const spread = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
        if (spread > 12) bad.push(`${themeName} --${key}=${v}（三通道差 ${spread}）`);
      }
    }
    assert.deepEqual(bad, [], `又出现彩色令牌了（这一版是黑白）：\n${bad.join('\n')}`);
  });

  test('★ 没有彩色渐变：渐变里不出现语义色，环境光也是中性灰', () => {
    const HUES = ['c-primary', 'c-primary-solid', 'c-success', 'c-warn', 'c-danger'];
    const bad = [];
    for (const m of CSS.matchAll(/(linear|radial|conic)-gradient\(([^;]*?)\)\s*[;,]/g)) {
      const body = m[2];
      const used = new Set();
      for (const v of body.matchAll(/var\((--[\w-]+)\)/g)) if (HUES.includes(v[1].slice(2))) used.add(v[1].slice(2));
      for (const v of body.matchAll(/color-mix\([^)]*?var\((--[\w-]+)\)/g)) {
        if (HUES.includes(v[1].slice(2))) used.add(v[1].slice(2));
      }
      if (used.size > 1) bad.push(`${m[1]}-gradient 里混了 ${[...used].join(' + ')}`);
    }
    assert.deepEqual(bad, [], `又出现了多色相渐变：\n${bad.join('\n')}`);

    // 环境光（--c-ambient）里的颜色要中性：把其中的 #hex / rgb() 抠出来看通道差
    for (const [themeName, T] of [['浅色', light], ['深色', darkByAttr]]) {
      const amb = T['c-ambient'] || '';
      const colors = [...amb.matchAll(/#[0-9a-f]{6}|rgba?\([^)]+\)/gi)].map((m) => m[0]);
      assert.ok(colors.length >= 2, `${themeName}模式应该定义了 --c-ambient 环境光`);
      for (const c of colors) {
        const parsed = parseColor(c);
        const spread = Math.max(parsed.r, parsed.g, parsed.b) - Math.min(parsed.r, parsed.g, parsed.b);
        assert.ok(spread <= 12, `${themeName} --c-ambient 里混了彩色 ${c}`);
      }
    }
  });

  test('★ 没有第二个品牌色令牌（只有墨与纸）', () => {
    const banned = Object.keys(light).filter((k) => /accent|brand-2|secondary-color|hue/.test(k));
    assert.deepEqual(banned, [], `又冒出来一个彩色品牌令牌：${banned.join('、')}`);
  });
});

// ============================================================
// 5. 玻璃 / 反色面 / 字体
// ============================================================

describe('玻璃材质与反色面', () => {
  test('★★ 玻璃是半透明 + 模糊；浅色模式的大块面板是浅色，不是深色块', () => {
    for (const [name, T] of [['浅色', light], ['深色', darkByAttr]]) {
      const g = parseColor(T['c-glass-bg']);
      const gs = parseColor(T['c-glass-bg-strong']);
      assert.ok(g.a < 1 && g.a > 0.3, `${name} --c-glass-bg 应该是半透明（现在 a=${g.a}）`);
      assert.ok(gs.a < 1 && gs.a > g.a, `${name} --c-glass-bg-strong 应该更实一点`);
      assert.match(T['glass-blur'] || '', /blur\(\d+px\)/, `${name} --glass-blur 应该有模糊半径`);
    }
    // 浅色：玻璃叠在纸底上仍然是亮的；深色：玻璃叠在墨底上仍然是暗的
    const lightGlass = over(light['c-glass-bg'], light['c-bg']);
    const darkGlass = over(darkByAttr['c-glass-bg'], darkByAttr['c-bg']);
    assert.ok(luminance(lightGlass) > 0.7, '浅色模式的玻璃面板不够亮 —— 浅色下不该出现大块深色');
    assert.ok(luminance(darkGlass) < 0.2, '深色模式的玻璃面板不够暗');
    // 浅色反色面（主按钮 / 徽标）是深底：只允许用在**小块**上
    assert.ok(luminance(parseColor(light['c-inverse-bg'])) < 0.05, '浅色反色面应该是墨色');
    assert.ok(luminance(parseColor(darkByAttr['c-inverse-bg'])) > 0.7, '深色反色面应该反过来（纸白）');
  });

  test('★★ 反色面只给小块用：大块面板（卡片 / 列表 / hero / 弹窗 / 登录卡）不用深色底', () => {
    // 把整份 CSS 拆成「选择器列表 { 声明 }」的小块（按源码顺序；媒体查询里的也算），
    // 取某个选择器**最后一条**生效的规则（级联里后来的赢）——
    // 这是「浅色模式不要大块黑色」的守卫：大块必须是玻璃/浅面，不许是 --c-inverse-bg。
    const rules = [...PLAIN.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
      body: m[2],
    }));
    const lastBody = (sel) => {
      const hits = rules.filter((r) => r.selectors.includes(sel));
      assert.ok(hits.length, `找不到 ${sel}`);
      return hits[hits.length - 1].body;
    };
    const big = ['.card', '.assignment-list', '.stats-bar', '.next-up', '.week-grid-wrap', '.modal', '.auth-card'];
    for (const sel of big) {
      const body = lastBody(sel);
      assert.ok(!/var\(--c-inverse-bg\)/.test(body), `${sel} 用了深色反色面当底 —— 浅色模式下会出现大块黑色`);
      assert.match(body, /background:\s*(var\(--c-glass-bg|var\(--c-glass-bg-strong\)|var\(--c-surface\)|#fff)/,
        `${sel} 应该是玻璃/浅色面板`);
    }
    // 主按钮才用反色面；玻璃面板有 backdrop-filter
    const primary = [...CSS.matchAll(/\.btn--primary\s*\{([^}]*)\}/g)].map((m) => m[1]).join('\n');
    assert.match(primary, /background:\s*var\(--c-inverse-bg\)/, '主按钮应该用反色面（墨色胶囊）');
    const glassBlocks = [
      '.sidebar', '.card', '.stats-bar', '.assignment-list', '.week-grid-wrap', '.next-up',
      '.modal', '.auth-card', '.toast', '.check-confirm', '.filter-tabs',
    ];
    for (const sel of glassBlocks) {
      const bodies = rules.filter((r) => r.selectors.includes(sel)).map((r) => r.body).join('\n');
      assert.match(bodies, /backdrop-filter:\s*(var\(--glass-blur\)|blur\()/, `${sel} 应该是玻璃面（缺 backdrop-filter）`);
    }
    // 降级：不支持 backdrop-filter / 开了减弱透明时退回不透明底
    assert.match(CSS, /@supports not \(\(backdrop-filter:\s*blur\(1px\)\)/, '缺少 backdrop-filter 的降级');
    assert.match(CSS, /prefers-reduced-transparency:\s*reduce/, '缺少「减弱透明」的降级');
  });

  test('★★ 大块方、小块圆：大面板 2–4px，小控件保留圆弧', () => {
    assert.ok(parseInt(light['radius-lg'], 10) <= 4, `--radius-lg=${light['radius-lg']}：大块应该几乎直角`);
    assert.ok(parseInt(light['radius-xl'], 10) <= 4, `--radius-xl=${light['radius-xl']}：大块应该几乎直角`);
    assert.equal(light['radius-pill'], '999px');
    for (const sel of ['.btn', '.filter-tab', '.chip', '.badge']) {
      const body = [...CSS.matchAll(new RegExp(`(?<![\\w-])${sel.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'g'))]
        .map((m) => m[1]).join('\n');
      assert.match(body, /border-radius:\s*var\(--radius-pill\)/, `${sel} 应该保留胶囊圆角（小块）`);
    }
    for (const sel of ['.card', '.assignment-list', '.stats-bar', '.next-up']) {
      const body = [...CSS.matchAll(new RegExp(`(?<![\\w-])${sel.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'g'))]
        .map((m) => m[1]).join('\n');
      assert.match(body, /border-radius:\s*(2px|var\(--radius-lg\))/, `${sel} 应该几乎直角（大块）`);
    }
    const modal = [...CSS.matchAll(/\.modal\s*\{([^}]*)\}/g)].map((m) => m[1]).join('\n');
    assert.match(modal, /border-radius:\s*4px/, '弹窗是大块，圆角收到 4px');
  });

  test('★★ 衬线显示层：自托管 Noto Serif SC，字体文件都在、有许可', () => {
    assert.match(light['font-display'] || '', /'Noto Serif SC'/, '--font-display 里应该有 Noto Serif SC');
    assert.ok(!/'Noto Serif SC'/.test(light['font'] || ''), '正文 --font 不该用衬线（小字要清楚）');
    // 每个 @font-face 的 url 都要对得上磁盘上的文件；且只引用本地的 /static/fonts
    const faces = [...CSS.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]);
    assert.ok(faces.length >= 60, `@font-face 只有 ${faces.length} 个 —— 中文子集是不是没带全？`);
    for (const f of faces) {
      assert.match(f, /font-family:\s*'Noto Serif SC'/, '@font-face 里出现了别的字体');
      assert.match(f, /font-weight:\s*200 900/, '可变字体应该覆盖 200–900（标题用 600 / 700）');
      assert.match(f, /font-display:\s*swap/, '要 font-display: swap，避免字没下完时标题空白');
      const url = /url\('([^']+)'\)/.exec(f)?.[1];
      assert.ok(url && url.startsWith('/static/fonts/noto-serif-sc/'), `@font-face 引用了站外字体：${url}`);
      const file = path.join(root, 'src', 'web', 'public', url.replace('/static/', '').split('?')[0]);
      assert.ok(fs.existsSync(file), `字体文件不存在：${url}`);
      assert.match(f, /unicode-range:/, '每个子集都要有 unicode-range，浏览器才会按需加载');
    }
    const license = path.join(root, 'src', 'web', 'public', 'fonts', 'noto-serif-sc', 'OFL.txt');
    assert.ok(fs.existsSync(license), '缺少 OFL 许可文件（Noto Serif SC 是 OFL 1.1）');
    // 显示层真的用上了它：标题/行标题/大数字。
    // 注意：这些选择器可能是「成组声明」里的一项（.page-title, .card__title, … { font-family: … }），
    // 所以要把选择器列表拆开、按「包含它」来找，而不是只找独占一行的 `.page-title {`。
    const rules = [...PLAIN.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
      body: m[2],
    }));
    for (const sel of ['.page-title', '.assignment__title', '.next-up__name', '.stat__value', '.card__title', '.modal__title', '.auth-title']) {
      const body = rules.filter((r) => r.selectors.includes(sel)).map((r) => r.body).join('\n');
      assert.match(body, /font-family:\s*var\(--font-display\)/, `${sel} 应该用衬线显示字体`);
    }
  });
});

// ============================================================
// 6. 动效与焦点
// ============================================================

describe('减少动态效果与焦点可见性', () => {
  test('★ 有一条全局的 prefers-reduced-motion 兜底（不是只管滚动）', () => {
    const at = CSS.indexOf('@media (prefers-reduced-motion: reduce)');
    assert.notEqual(at, -1, '整份样式表里没有 prefers-reduced-motion');
    const global = [...CSS.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .find((body) => /animation-duration/.test(body) && /transition-duration/.test(body)
        && /\*,\s*\*::before/.test(body));
    assert.ok(global, 'prefers-reduced-motion 只覆盖了个别组件，缺一条全局兜底');
    assert.match(global, /animation-iteration-count:\s*1/, '动画要限制成只播一次');
    assert.match(global, /scroll-behavior:\s*auto/, '平滑滚动也要关掉');
  });

  test('★ 去掉 outline 的地方都补了一个不透明的主色环', () => {
    const stripped = [...CSS.matchAll(/outline:\s*none;([^}]*)\}/g)].map((m) => m[1]);
    assert.ok(stripped.length > 0, '没有任何地方去掉 outline？那这条断言已经失效了');
    for (const body of stripped) {
      if (!/border-color:\s*var\(--c-primary\)/.test(body) && !/--c-primary\)/.test(body)) continue;
      assert.match(body, /0 0 0 1px var\(--c-primary\)/,
        '这里 outline: none 之后只给了半透明柔光，没有不透明的 1px 主色环');
    }
  });

  test('大括号配平（一段没闭合会静默吞掉后面所有规则）', () => {
    let depth = 0;
    for (const ch of CSS) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, '出现了多余的 }');
    }
    assert.equal(depth, 0, '花括号没配平');
  });
});
