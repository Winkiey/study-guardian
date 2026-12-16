/**
 * 布局与通用 UI 组件。
 *
 * 服务端渲染 HTML + 少量原生 JS 渐进增强。
 * 好处是：断网/禁用 JS 也能看课表，首屏快，不需要构建步骤。
 */

import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import { escapeHtml } from '../lib/http.js';
import { bannedWordIn, isNicknameBanned } from '../lib/nickname.js';

// ============================================================
// 静态资源版本号
// ============================================================

const PUBLIC_DIR = path.join(config.root, 'src', 'web', 'public');

/**
 * 静态资源的版本号，拼在 CSS / JS 的 URL 后面。
 *
 * 为什么需要这个：本项目没有构建步骤，`app.js` / `app.css` 的文件名里
 * 没有内容哈希，浏览器很容易一直用缓存的旧版本。
 * 表现就是——页面上明明有某个按钮，点了却毫无反应，
 * 因为加载的还是上一版 JS，里面根本没有对应的点击处理。
 * （真实反复踩过这个坑，所以这里强制加版本号。）
 *
 * 用「文件大小 + 修改时间」生成，文件一变 URL 就变，
 * 浏览器必然会重新拉取，不依赖用户手动强刷。
 *
 * ⚠ 这里**故意不做缓存**，别「优化」成模块级变量。
 * 之前就是缓存成进程级变量的，结果：
 * 服务器一直开着 → 改了 app.css → 版本号还是旧的 →
 * 而 CSS 的响应头是 immutable（一年）→ 浏览器压根不重新下载。
 * 表现是「改了样式，用户刷新多少次都没变化」，而且完全不报错，极难查。
 * 代价只是每次渲染多做两次 stat（几十微秒），换这个确定性很值。
 */
export function assetVersion() {
  const parts = [];
  for (const file of ['app.js', 'app.css']) {
    try {
      const stat = fs.statSync(path.join(PUBLIC_DIR, file));
      parts.push(`${stat.size.toString(36)}${Math.floor(stat.mtimeMs).toString(36)}`);
    } catch {
      parts.push('0');
    }
  }
  return parts.join('-');
}

/** 带版本号的静态资源地址 */
export function assetUrl(file) {
  return `/static/${file}?v=${assetVersion()}`;
}

/**
 * 把图标路径表嵌进页面，供前端 JS 使用。
 *
 * 为什么要有这个：客户端渲染弹窗时也要画图标，但 `icon()` 只在服务端有。
 * 之前客户端模板里写了 `${icon(...)}` 却没定义，结果一点按钮就抛
 * ReferenceError、弹窗根本打不开——表现就是「点了没反应」。
 * 语法检查查不出来，只有真正点下去才会暴露。
 *
 * 现在改成：服务端把这份数据注入页面，客户端只读它，
 * 两边共用同一个数据源，不会画得不一样。
 *
 * 转义 `<` 是为了防止字符串里出现 `</script>` 序列把标签提前闭合。
 */
export function iconPathsJson() {
  return JSON.stringify(ICON_PATHS).replace(/</g, '\\u003c');
}

// ============================================================
// 图标（内联 SVG，避免额外请求，也不需要字体图标库）
// ============================================================

const ICON_PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
  book: '<path d="M4 4h7a3 3 0 0 1 3 3v13a2.5 2.5 0 0 0-2.5-2.5H4z"/><path d="M20 4h-6a3 3 0 0 0-3 3v13a2.5 2.5 0 0 1 2.5-2.5H20z"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  check: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  bell: '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 7 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H1a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 2.6 7a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H7a1.7 1.7 0 0 0 1-1.5V1a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V7a1.7 1.7 0 0 0 1.5 1H23a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5M12 3v12"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5M12 15V3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  trash: '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z"/>',
  chevronLeft: '<path d="M15 18l-6-6 6-6"/>',
  chevronRight: '<path d="M9 18l6-6-6-6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6M10 14L21 3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><circle cx="12" cy="12" r="9"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  compress: '<path d="M3 8h3a2 2 0 0 0 2-2V3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  // 考试：一张带勾的卷子。导航里和作业并排，图标得一眼能分开。
  exam: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M9 14l2 2 4-4"/>',
  // 社区（ENABLE_COMMUNITY 打开时导航会用到它）
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 21a6.5 6.5 0 0 1 13 0"/><path d="M16.5 5.2a3.5 3.5 0 0 1 0 6.6"/><path d="M18 14.5a6.5 6.5 0 0 1 3.5 6.5"/>',
  // 考场：一个地图定位针
  pin: '<path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  // 高优先级：一面小旗
  flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
};

/**
 * 品牌印记：纸底圆印 —— 暖纸色圆角方块上盖一枚墨色圆印，印里是纸色的衬线「守」。
 *
 * 这个造型是第二版（2026-12，图标第二次改），前面踩过的两个坑：
 *   · 第一版是紫底渐变 + 白书本：像从别家产品贴过来的，书本也是学习类 App 最通用的答案；
 *   · 第二版换成「墨底 + 象牙白『守』」：方向对了，但字形取成了可变字体的默认字重
 *     **wght 200（最细那档）** —— 34px 的侧栏里只剩几根发丝，16px 直接糊掉。
 * 这一版：
 *   · 「守」用同一套 Noto Serif SC 的 **wght 800**，笔画厚实、16px 也立得住；
 *   · 底从整块墨改成纸色，印是墨色圆印、字是纸色（白文印）—— 浅色下不再是一块黑，
 *     深色下像贴在深色封面上的一枚纸签，两种主题都成立，也和纸感 + 衬线标题最搭；
 *   · 字形轮廓提前转成 path（见 BRAND_MARK_PATH），SVG 不依赖查看者电脑的字体；
 *   · 同一个造型贯穿五处：侧栏（34px）、登录页（46px）、favicon.svg、手机主屏图标
 *     与安卓遮罩图标（scripts/make-icons.js）。
 * ⚠️ 改造型时 layout.js / favicon.svg / make-icons.js 三处要一起改 ——
 *    测试会比对三处的字形轮廓是不是同一份、字重是不是粗体那份（wght 800）。
 */
const BRAND_MARK_PATH = 'M789 680L857 747L973 637Q967 631 958.5 628.5Q950 626 934 625Q906 600 862 569.5Q818 539 780 519L772 526Q778 548 783.5 576.5Q789 605 794 632.5Q799 660 800 680ZM171 741Q197 679 199 630Q201 581 185.5 547Q170 513 144 497Q126 485 103 485.5Q80 486 60 499Q40 512 32 536Q23 570 39 595Q55 620 84 634Q101 642 118.5 658.5Q136 675 148 696.5Q160 718 159 741ZM847 680L847 652L161 652L161 680ZM404 850Q484 852 528 835.5Q572 819 589 793.5Q606 768 601 742Q596 716 575.5 698Q555 680 525 678Q495 676 463 700Q463 741 445 780.5Q427 820 398 844ZM818 524Q818 524 831 514Q844 504 863.5 488.5Q883 473 904.5 455.5Q926 438 944 422Q943 414 934.5 410Q926 406 915 406L80 406L72 434L748 434ZM204 375Q289 357 339 326Q389 295 410 260.5Q431 226 428.5 194Q426 162 407.5 141.5Q389 121 360 119Q331 117 297 142Q291 183 275.5 223.5Q260 264 239 301.5Q218 339 196 369ZM730 603Q729 592 721 585.5Q713 579 696 577L696 60Q696 15 683.5 -18Q671 -51 632 -70Q593 -89 514 -97Q511 -63 504.5 -40Q498 -17 482 -1Q466 14 442 26Q418 38 370 46L370 59Q370 59 392 58Q414 57 444 55Q474 53 500.5 52Q527 51 537 51Q550 51 555 55.5Q560 60 560 69L560 618Z';
const BRAND_MARK_TRANSFORM = 'translate(16.401 43.329) scale(0.031144 -0.031144)';

/** 生成品牌印记 SVG（size 为边长，单位 px） */
export function brandMark(size = 34) {
  return `<svg class="brand-mark" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" focusable="false">`
    + '<rect width="64" height="64" rx="14" fill="#f5f3ef"/>'
    + '<rect x="0.55" y="0.55" width="62.9" height="62.9" rx="13.45" fill="none" stroke="#161513" stroke-opacity="0.16" stroke-width="1.1"/>'
    + '<circle cx="32" cy="31.6" r="24.2" fill="#161513"/>'
    + `<path d="${BRAND_MARK_PATH}" transform="${BRAND_MARK_TRANSFORM}" fill="#f6f4f0"/>`
    + '</svg>';
}

/**
 * 生成内联 SVG 图标。
 * @param {string} name 图标名
 * @param {number} size 尺寸（px）
 */
export function icon(name, size = 18) {
  const path = ICON_PATHS[name] || ICON_PATHS.alert;
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" `
    + `stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" `
    + `aria-hidden="true">${path}</svg>`;
}

// ============================================================
// 导航配置
// ============================================================

// 全部入口。作业和考试是**两个独立页面**（/assignments 只有作业、/exams 只有考试）——
// 两件事的紧迫感不一样：作业晚交还有商量的余地，考试到点就进考场，
// 混在一页里的时候一条考试会被三份作业淹没。
const ALL_NAV_ITEMS = [
  { href: '/', label: '总览', icon: 'home', key: 'dashboard' },
  { href: '/timetable', label: '课程表', icon: 'calendar', key: 'timetable' },
  { href: '/courses', label: '课程', icon: 'book', key: 'courses' },
  { href: '/assignments', label: '作业', icon: 'check', key: 'assignments' },
  { href: '/exams', label: '考试', icon: 'exam', key: 'exams' },
  { href: '/materials', label: '资料', icon: 'folder', key: 'materials' },
  // 校友社区。放在「资料」后面：社区里就是同校同学公开出来的资料，
  // 两个入口挨着，用户容易理解它们的关系。
  // ⚠️ 社区可以下线（config.enableCommunity = false，默认就是关的）。
  //    关着的时候这一项**整条不渲染** —— 入口留着但点进去 404 比没有入口更糟。
  { href: '/community', label: '社区', icon: 'users', key: 'community' },
  { href: '/settings', label: '设置', icon: 'settings', key: 'settings' },
];

export const NAV_ITEMS = ALL_NAV_ITEMS.filter(
  (item) => item.key !== 'community' || config.enableCommunity,
);

// ============================================================
// 页面骨架
// ============================================================

/**
 * 渲染整页 HTML。
 *
 * @param {object} opts
 * @param {string} opts.title 页面标题
 * @param {string} opts.active 当前高亮的导航项 key
 * @param {string} opts.body 主体 HTML
 * @param {object} [opts.user] 当前用户
 * @param {string} [opts.scripts] 页面级脚本
 * @param {object} [opts.stats] 导航栏上的角标数据
 * @param {boolean} [opts.wide] 放宽主体最大宽度
 * @param {boolean} [opts.bare] 不套侧边栏和底部导航（登录/注册这类「还没进站」的页面用）
 */
export function renderPage({ title, active, body, user, scripts = '', stats = {}, wide = false, bare = false }) {
  const fullTitle = title ? `${title} · ${config.appName}` : config.appName;
  /**
   * 为什么登录页要 bare：
   * 未登录时侧边栏那 6 个入口和手机底部导航照常渲染，**点哪一个都会被弹回登录页** ——
   * 看起来像坏了，实际是自己跟自己绕圈。而且底部导航固定在屏幕底部，
   * 会挡住登录表单那一块。登录页本来也不需要站内导航。
   *
   * 另外它还顺手解决了另一个问题：`.main` 有 40/96px 的上下内边距，
   * 而 `.auth-shell` 自己又写 `min-height:100vh`，两个叠起来
   * **内容很短也必然多出一条 136px 的滚动条**。bare 模式下把 .main 的内边距去掉，
   * 高度整个交给 .auth-shell（见 app.css 的 .app-shell--bare 那一条）。
   */
  const shellClass = [
    'app-shell',
    wide ? 'app-shell--wide' : '',
    bare ? 'app-shell--bare' : '',
  ].filter(Boolean).join(' ');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f1f0ec">
<meta name="description" content="课程表、课件在线预览与作业 DDL 提醒，自托管的学习助手">
<title>${escapeHtml(fullTitle)}</title>
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/static/manifest.webmanifest">
<link rel="apple-touch-icon" href="/static/icon-192.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="${escapeHtml(config.appName)}">
<link rel="stylesheet" href="${assetUrl('app.css')}">
<script>
// 在渲染前套用主题，避免刷新时闪白。
// 顺手把浏览器/状态栏的配色也定下来 —— 手机上（iPhone Safari 的标签栏、
// 从主屏打开时的状态栏）这一块很显眼，不跟着主题走就会和新主色对不上。
// 放在这里而不是 app.js 里，是因为它必须赶在第一帧之前执行完。
(function(){
  try {
    var t = localStorage.getItem('sg-theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
    var dark = t === 'dark' || (t !== 'light' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (dark) {
      var m = document.querySelector('meta[name="theme-color"]');
      if (m) m.setAttribute('content', '#0b0b0c');
    }
  } catch (e) {}
})();
</script>
<script type="application/json" id="sg-icon-paths">${iconPathsJson()}</script>
</head>
<body data-asset-version="${escapeHtml(assetVersion())}">
<a class="skip-link" href="#main">跳到主要内容</a>

<div class="${shellClass}">
  ${bare ? '' : `<aside class="sidebar">
    <div class="brand">
      <span class="brand__mark">${brandMark(34)}</span>
      <span class="brand__text">${escapeHtml(config.appName)}</span>
    </div>
    <nav class="nav" aria-label="主导航">
      ${NAV_ITEMS.map((item) => navLink(item, active, stats)).join('')}
    </nav>
    <div class="sidebar__footer">
      ${user ? `
      <div class="user-chip">
        <span class="user-chip__avatar">${user.avatar_ext
        ? `<img src="/avatar/${escapeHtml(String(user.id))}" alt="">`
        : escapeHtml((user.display_name || user.username || '?').slice(0, 1))}</span>
        <span class="user-chip__name">${escapeHtml(user.display_name || user.username)}</span>
      </div>
      <form method="post" action="/logout" class="logout-form">
        <button type="submit" class="btn btn--ghost btn--sm btn--block">${icon('logout', 16)} 退出登录</button>
      </form>` : ''}
      <button type="button" class="theme-toggle" data-theme-toggle title="切换深色模式">
        ${icon('sun', 16)}<span class="theme-toggle__label">深色模式</span>
      </button>
    </div>
  </aside>`}

  <main class="main" id="main">
    ${nicknameBannedNotice(user)}
    ${body}
  </main>

  ${bare ? `
  ${/* bare 页面没有侧边栏，深色模式开关得单独给一个。
       用图标 + 静态 aria-label：initTheme 找的是「第一个 [data-theme-toggle]」，
       而这个按钮的标签是**动作**（切换深浅色）而不是状态，所以不需要跟着变。 */ ''}
  <button type="button" class="theme-toggle theme-toggle--float" data-theme-toggle
          title="切换深色模式" aria-label="切换深浅色模式">${icon('moon', 18)}</button>`
    : `<nav class="tabbar" aria-label="底部导航" style="--tabbar-cols:${NAV_ITEMS.length}">
    ${/*
      之前这里是 NAV_ITEMS.slice(0, 5)，只放前五项。
      但手机端侧边栏是 display:none 的，而「设置」只存在于侧边栏里 ——
      结果是手机上根本进不去设置页，而 Bark 推送、作息表、学期全在那里。
      所以全部放进来，**列数跟着导航项数走**（--tabbar-cols 内联在标签上，
      CSS 用 repeat(var(--tabbar-cols), 1fr)）—— 不能再写死 7 或 8：
      社区下线时会少一项，写死的列数会让最后一项换行，被固定高度的底栏裁掉。
    */ ''}
    ${NAV_ITEMS.map((item) => navLink(item, active, stats, true)).join('')}
  </nav>`}
</div>

<div class="toast-stack" id="toast-stack" aria-live="polite"></div>
<div class="modal-root" id="modal-root"></div>

<script type="module" src="${assetUrl('app.js')}"></script>
${scripts}
</body>
</html>`;
}

function navLink(item, active, stats, compact = false) {
  const isActive = item.key === active;
  const badge = navBadge(item.key, stats);
  // ⚠️ 这里必须是 item.key —— 参数叫 item 不叫 key。
  //    写成 key 的话它是 undefined，于是**每一个带侧栏的页面**都
  //    ReferenceError → 500（登录页用的是 bare 骨架、没有侧栏，所以它没事，
  //    这正是定位这个 bug 的线索）。node --check 查不出未定义的变量，
  //    是端到端自测当场抓出来的。
  const badgeTitle_ = badgeTitle(item.key, stats);
  return `<a class="nav__item${isActive ? ' is-active' : ''}" href="${item.href}"`
    + `${isActive ? ' aria-current="page"' : ''}>`
    + `<span class="nav__icon">${icon(item.icon, compact ? 20 : 18)}</span>`
    + `<span class="nav__label">${escapeHtml(item.label)}</span>`
    + (badge ? `<span class="nav__badge"${badgeTitle_ ? ` title="${escapeHtml(badgeTitle_)}"` : ''}>${badge}</span>` : '')
    + '</a>';
}

/**
 * 角标的悬停说明。
 *
 * 作业和考试现在各有各的角标：作业那一项数的是**作业**的待办，
 * 考试那一项数的是**考试**的待考 —— 不需要再挤在一个角标里靠 title 解释。
 */
function badgeTitle(key, stats) {
  const h = Number(stats.pendingHomework || 0);
  const e = Number(stats.pendingExams || 0);
  if (key === 'assignments' && h > 0) return `待办 ${h} 项作业`;
  if (key === 'exams' && e > 0) return `待考 ${e} 场考试`;
  return '';
}

function navBadge(key, stats) {
  // 作业、考试、资料、社区各自一个数字。两个都数成合计的话，
  // 作业角标里混着考试、考试角标里混着作业 —— 两个数字就都没意义了。
  if (key === 'assignments' && stats.pendingHomework > 0) return String(stats.pendingHomework);
  if (key === 'exams' && stats.pendingExams > 0) return String(stats.pendingExams);
  if (key === 'materials' && stats.materialCount > 0) return String(stats.materialCount);
  // 社区：同校同学**上次我看过之后**又公开/更新了几份。
  // 看过就清零（进社区页时记一次时间），所以它不是个永远挂着的数字 ——
  // 永远挂着的角标等于没有角标，用户两天就学会无视它。
  if (key === 'community' && stats.communityNew > 0) return String(stats.communityNew);
  return '';
}

/**
 * 昵称被禁时的全站提示。
 *
 * 为什么必须放在 layout（每一页都渲染）而不是各页面自己加：
 * **被禁的人自己看不出来**。他打开设置，昵称还好好地写在那里；
 * 只有**别人**那边看到的才是「（没填昵称）」。所以必须有一个他一定会
 * 撞见的地方 —— 而且手机上也要看得见，layout 正好同时满足这两点。
 *
 * 文案里刻意说清三件事：为什么（会读到别人身上）、现在什么后果
 * （同学看不到、不能公开）、怎么恢复（改一个词，立刻生效，数据没删）。
 */
function nicknameBannedNotice(user) {
  const raw = String(user?.display_name || '');
  if (!isNicknameBanned(raw)) return '';
  const hit = escapeHtml(bannedWordIn(raw));
  return `
  <div class="notice notice--warn" data-nickname-banned>
    <div class="notice__icon">${icon('alert', 18)}</div>
    <div class="notice__body">
      <strong>你的昵称里有不允许出现的称呼</strong>
      <p>
        「${hit}」这类称呼（亲属、主仆那种）会让别人不舒服 —— 社区里的资料卡会写成
        「<em>昵称</em> 公开了这份资料」，读起来是把同学当下辈。
        所以你的昵称现在<strong>同学看不到</strong>，在社区里显示成「（没填昵称）」，
        这期间也<strong>不能公开</strong>新资料。
      </p>
      <p class="small">
        去<a href="/settings#system">设置 → 账号 → 个人资料</a>改一个就好 ——
        <strong>改完立刻恢复</strong>，不用做别的。你原来填的那几个字不会被自动删掉。
      </p>
    </div>
  </div>`;
}

/**
 * 页面头部（标题 + 描述 + 操作区）。
 *
 * `back` 是「返回上一步」那个按钮：`{ href, label }`。
 * ⚠️ 它和面包屑不一样，是**动作**而不是层级说明，所以刻意单独占一行
 *    放在最上面 —— 塞进右侧操作区的话，手机上那一片会挤成一团，
 *    用户反馈的正是「手机上找不到返回」。
 * ⚠️ href 必须是服务端算好的**站内**路径：经过 http.js 的 safeBackPath()
 *    过滤，别把请求里的原值直接拼进来（那是开放重定向）。
 */
export function pageHeader({
  title, subtitle = '', actions = '', breadcrumb = null, back = null,
}) {
  return `<header class="page-head${back ? ' page-head--has-back' : ''}">
  ${back ? `<a class="back-link" href="${escapeHtml(back.href)}">
    ${icon('chevronLeft', 16)}<span>${escapeHtml(back.label || '返回')}</span>
  </a>` : ''}
  ${breadcrumb ? `<nav class="breadcrumb">${breadcrumb}</nav>` : ''}
  <div class="page-head__row">
    <div class="page-head__text">
      <h1 class="page-title">${escapeHtml(title)}</h1>
      ${subtitle ? `<p class="page-subtitle">${subtitle}</p>` : ''}
    </div>
    ${actions ? `<div class="page-head__actions">${actions}</div>` : ''}
  </div>
</header>`;
}

// ============================================================
// 通用组件
// ============================================================

/**
 * 空状态。
 *
 * `level` 是标题的层级，默认 3（大多数时候它出现在卡片里，而卡片标题是 h2）。
 * ⚠️ 直接挂在页面 h1 下面的那几处要传 2：
 *    模板里写死 h3 的话，标题层级会从 h1 直接跳到 h3，
 *    读屏用户按标题跳转时会缺一级 —— 和「字号看起来对不对」无关，
 *    是给导航结构用的。
 */
export function emptyState({ icon: iconName = 'folder', title, description = '', action = '', level = 3 }) {
  const tag = `h${[2, 3, 4].includes(Number(level)) ? Number(level) : 3}`;
  return `<div class="empty">
  <div class="empty__icon">${icon(iconName, 32)}</div>
  <${tag} class="empty__title">${escapeHtml(title)}</${tag}>
  ${description ? `<p class="empty__desc">${description}</p>` : ''}
  ${action ? `<div class="empty__action">${action}</div>` : ''}
</div>`;
}

/** 徽章 */
export function badge(text, tone = 'neutral') {
  return `<span class="badge badge--${tone}">${escapeHtml(text)}</span>`;
}

/**
 * 作业的「完成」勾选框。
 *
 * 作业页和课程详情页都用它。以前这两处各写了一套标记
 * （一个是 `<button>`，一个是 `<span role="button">`），
 * 结果课程页那个能获得焦点、按回车却没有任何反应——典型的
 * 两套写法各自跑偏。统一成一个真按钮后，键盘和触摸行为自然一致。
 *
 * 交互逻辑全在 app.js 的 initAssignmentChecks() 里：
 * 点一下先问「确认」，确认后才打勾 + 放动画。
 *
 * 打勾标记用 pathLength="1" 把路径长度归一化，
 * 这样 CSS 只要推 stroke-dashoffset 就能把这一笔「画」出来，
 * 不必去算真实路径长度（换路径也不用改样式）。
 */
export function assignmentCheck({ id, status, title = '' }) {
  const isDone = status === 'done';
  const action = isDone ? '标记为未完成' : '标记为已完成';
  const label = title ? `${action}：${title}` : action;

  return `<span class="sg-check" data-check-anchor>
  <button type="button" class="sg-check__box${isDone ? ' is-done' : ''}"
          data-toggle-assignment="${escapeHtml(String(id))}"
          data-status="${escapeHtml(String(status))}"
          data-check-title="${escapeHtml(title)}"
          aria-label="${escapeHtml(label)}"
          title="${escapeHtml(action)}">
    <svg class="sg-check__mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M5 12.8 9.8 17.6 19 7" pathLength="1"
            fill="none" stroke="currentColor" stroke-width="2.6"
            stroke-linecap="round" stroke-linejoin="round"></path>
    </svg>
  </button>
</span>`;
}

/** 卡片 */
export function card({ title, actions = '', body, className = '', flush = false }) {
  return `<section class="card ${className}">
  ${title || actions ? `<header class="card__head">
    <h2 class="card__title">${escapeHtml(title || '')}</h2>
    ${actions ? `<div class="card__actions">${actions}</div>` : ''}
  </header>` : ''}
  <div class="card__body${flush ? ' card__body--flush' : ''}">${body}</div>
</section>`;
}

/**
 * 统计条：一组数字共用**一个表面**，中间用发丝线分隔。
 *
 * 为什么不再是一排各自带边框的统计卡：四张一样大的卡并排放着时，
 * 「待考 7」和两个「0」几乎同权 —— 眼睛不知道该看哪个。
 * 现在：
 *   · 合成一条连续的条（一个白面 + 三条发丝线），整体是个"读数区"；
 *   · 主数字（待考 / 待办）用 lead：字号明显大一号、字重 700，是这组里唯一的主角；
 *   · 值为 0 的自动加 is-zero：数字退成三级灰、字重降下来（零就是没情况，不该抢戏）；
 *   · 有数值的「已过期 / 今天截止 / 今天开考」才给数字上状态色，零值一律不染色。
 *
 * @param {Array<{label:string,value:number|string,hint?:string,tone?:string,lead?:boolean,href?:string,text?:boolean,zero?:boolean}>} items
 * @param {{label?:string}} [opts] aria-label
 */
export function statsBar(items, { label = '统计' } = {}) {
  const cells = items.map((it) => {
    const value = String(it.value ?? '');
    const zero = it.zero ?? (Number(it.value) === 0);
    const cls = ['stat'];
    if (it.lead) cls.push('stat--lead');
    if (it.tone && it.tone !== 'default') cls.push(`stat--${it.tone}`);
    if (zero) cls.push('is-zero');
    // ⚠️ label 和 value 两个 span 必须**紧挨着**：端到端用
    //    /待考合计<\/span><span class="stat__value">(\d+)</ 定位主数字，中间多一个换行就匹配不到了。
    const inner = `<span class="stat__label">${escapeHtml(it.label)}</span>`
      + `<span class="stat__value${it.text ? ' stat__value--text' : ''}">${escapeHtml(value)}</span>`
      + (it.hint ? `<span class="stat__hint">${escapeHtml(it.hint)}</span>` : '');
    return it.href
      ? `<a class="${cls.join(' ')}" href="${escapeHtml(it.href)}">${inner}</a>`
      : `<div class="${cls.join(' ')}">${inner}</div>`;
  }).join('');
  return `<section class="stats-bar${items.length === 3 ? ' stats-bar--3' : ''}" aria-label="${escapeHtml(label)}">${cells}</section>`;
}

/** 表单字段 */
export function field({ label, name, type = 'text', value = '', placeholder = '', help = '', required = false, options = null, attrs = '' }) {
  const id = `f_${name}_${Math.random().toString(36).slice(2, 7)}`;
  let control;

  if (type === 'select' && options) {
    control = `<select id="${id}" name="${name}" class="input" ${attrs}>`
      + options.map((o) => `<option value="${escapeHtml(o.value)}"${String(o.value) === String(value) ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')
      + '</select>';
  } else if (type === 'textarea') {
    control = `<textarea id="${id}" name="${name}" class="input input--area" placeholder="${escapeHtml(placeholder)}" ${attrs}>${escapeHtml(value)}</textarea>`;
  } else {
    control = `<input id="${id}" name="${name}" type="${type}" class="input" value="${escapeHtml(value)}" `
      + `placeholder="${escapeHtml(placeholder)}" ${required ? 'required' : ''} ${attrs}>`;
  }

  return `<div class="field">
  <label class="field__label" for="${id}">${escapeHtml(label)}${required ? '<span class="field__req">*</span>' : ''}</label>
  ${control}
  ${help ? `<p class="field__help">${help}</p>` : ''}
</div>`;
}

/** 按钮 */
export function button(text, { variant = 'primary', size = '', type = 'button', attrs = '', iconName = '' } = {}) {
  return `<button type="${type}" class="btn btn--${variant}${size ? ` btn--${size}` : ''}" ${attrs}>`
    + (iconName ? icon(iconName, size === 'sm' ? 15 : 17) : '')
    + `<span>${escapeHtml(text)}</span></button>`;
}

/**
 * 把一段文本渲染成带换行的 HTML（自动转义）。
 */
export function nl2br(text) {
  return escapeHtml(text || '').replace(/\n/g, '<br>');
}

/**
 * 相对时间 + 绝对时间的组合显示，鼠标悬停看详情。
 */
export function timeTag(value, label = '') {
  return `<time class="time-tag" datetime="${escapeHtml(value || '')}" title="${escapeHtml(value || '')}">${escapeHtml(label || value || '')}</time>`;
}
