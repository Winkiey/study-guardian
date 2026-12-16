/**
 * 视觉与动效刷新（2026-12）的守卫。
 *
 * 这一轮不是加功能，是**把皮肤换到「苹果官网」那一档的质感**：
 *   · 近白/浅灰底 + 白面板 + 发丝线；阴影只留给真正浮在页面上的东西；
 *   · 全站只有一个强调色（靛蓝），用得更省；状态永远带文字，不只靠颜色；
 *   · 圆角两套：操作件胶囊、输入框 10px、卡片 18px、弹窗 20px；
 *   · 动效只解释状态变化，120–220ms，优先 opacity / transform。
 *
 * 这些都是「改乱了不会报错、只会慢慢变味」的东西，所以钉成断言。
 * 改设计规范时，这里和 app.css 一起改 —— 别只改一边。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const cssRaw = fs.readFileSync(path.join(root, 'src/web/public/app.css'), 'utf8');
const appRaw = fs.readFileSync(path.join(root, 'src/web/public/app.js'), 'utf8');

// 去注释：注释里到处写着「渐变」「阴影」「44px」这些词，不去掉会先命中注释
const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
const appCode = appRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const lightTokens = (() => {
  const at = css.indexOf('\n:root {');
  assert.notEqual(at, -1, 'app.css 里找不到 :root');
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  const out = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
})();

/** 取某条规则的正文；`last` 取最后一次出现（响应式覆盖） */
function ruleOf(selector, { last = false } = {}) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\w-])${escaped}\\s*\\{`, 'g');
  const hits = [...css.matchAll(re)];
  assert.ok(hits.length, `样式里应该有 ${selector}`);
  const hit = last ? hits[hits.length - 1] : hits[0];
  return css.slice(hit.index, css.indexOf('}', hit.index));
}

const ms = (n) => Number.parseInt(n, 10);

// ============================================================
// 1. 色彩与质感
// ============================================================

describe('★ 视觉刷新：近白浅灰底、少量强调色、发丝线', () => {
  test('★★ 底色是近白浅灰、正文是中性深灰（不是纯黑，也不带冷蓝）', () => {
    const rgb = (hex) => [0, 2, 4].map((i) => Number.parseInt(hex.slice(1 + i, 3 + i), 16));
    const bg = rgb(lightTokens['c-bg']);
    const text = rgb(lightTokens['c-text']);
    assert.ok(Math.min(...bg) >= 0xe8, `--c-bg=${lightTokens['c-bg']} 太深了，应该是近白/浅灰`);
    assert.ok(Math.max(...bg) - Math.min(...bg) <= 8, `--c-bg 偏色了（三通道差 ${Math.max(...bg) - Math.min(...bg)}）`);
    assert.ok(Math.max(...text) < 0x60, `--c-text=${lightTokens['c-text']} 不是深色正文`);
    assert.ok(Math.max(...text) - Math.min(...text) <= 8, `--c-text 偏色了`);
    // 浅色下主色和实心底同值：链接蓝 === 按钮蓝
    assert.equal(lightTokens['c-primary'], lightTokens['c-primary-solid'],
      '浅色下 --c-primary 和 --c-primary-solid 应该是同一个颜色（链接和按钮别看起来像两家）');
  });

  test('★★ 不再有装饰性渐变：没有径向光晕，线性渐变只剩进度条里那道「还在走」的高光', () => {
    assert.equal((css.match(/radial-gradient/g) || []).length, 0,
      '又出现了径向渐变（光晕）—— 2026-12 改版明确不加装饰渐变');
    const linears = [...css.matchAll(/([\w.-]+)[^{}]*\{[^}]*linear-gradient/g)].map((m) => m[1]);
    assert.ok(linears.length <= 1, `线性渐变换多了：${linears.join(', ')} —— 只剩「正在上课」进度条的高光是必要的`);
    assert.ok(!/body\s*\{[^}]*background-image/.test(css), 'body 不该再铺背景图/渐变');
    assert.ok(!/\.auth-shell\s*\{[^}]*radial-gradient/.test(css), '登录页不该铺彩色光晕');
  });

  test('★★ 阴影只留给浮层：卡片类组件自己不投影，弹窗/确认条/toast 才用大阴影', () => {
    for (const sel of ['.card', '.stat', '.assignment', '.course-card', '.week-grid-wrap', '.now-class', '.viewer']) {
      assert.ok(!/box-shadow/.test(ruleOf(sel)),
        `${sel} 还带着阴影 —— 卡片层次交给发丝线，投影只留给真正浮在页面上的东西`);
    }
    for (const sel of ['.modal', '.check-confirm', '.toast']) {
      assert.match(ruleOf(sel), /box-shadow:\s*var\(--shadow-lg\)/,
        `${sel} 是浮层，应该用 --shadow-lg 把「浮在页面上」说出来`);
    }
  });

  test('★ 没有大面积的毛玻璃：弹窗遮罩是干净的半透明黑，只有手机底栏保留一点 blur', () => {
    assert.ok(!/\.modal-backdrop\s*\{[^}]*backdrop-filter/.test(css),
      '弹窗遮罩又加回毛玻璃了 —— 整屏模糊又吵又费性能');
    assert.match(ruleOf('.modal-backdrop'), /background:\s*var\(--c-overlay\)/);
    // 手机底栏那条 blur 是 iOS 式的，面积很小，保留
    assert.match(css, /@supports \(backdrop-filter: blur\(1px\)\)[\s\S]*?\.tabbar/);
  });

  test('★ 分隔线是发丝级（1px 浅灰），不是粗边或阴影线', () => {
    assert.equal(lightTokens['c-border'], '#e5e5ea');
    assert.equal(lightTokens['c-border-strong'], '#d2d2d7');
    assert.match(ruleOf('.card'), /border:\s*1px solid var\(--c-border\)/);
    assert.match(ruleOf('.card__head'), /border-bottom:\s*1px solid var\(--c-border\)/);
  });
});

// ============================================================
// 2. 圆角 / 边框 / 焦点：统一
// ============================================================

describe('★ 视觉刷新：按钮、筛选、表单、弹窗的圆角与焦点统一', () => {
  test('★★ 圆角只有两套语言：操作件是胶囊，容器是圆角矩形（10 / 14 / 18 / 20）', () => {
    assert.equal(lightTokens['radius-xs'], '6px');
    assert.equal(lightTokens['radius-sm'], '10px');
    assert.equal(lightTokens['radius'], '14px');
    assert.equal(lightTokens['radius-lg'], '18px');
    assert.equal(lightTokens['radius-xl'], '20px');
    for (const sel of ['.btn', '.btn--sm', '.filter-tab', '.chip', '.badge', '.search__input', '.modal__close']) {
      assert.match(ruleOf(sel), /border-radius:\s*var\(--radius-pill\)/, `${sel} 应该是胶囊圆角`);
    }
    // 表单控件：文本输入/下拉是 10px 圆角（`.input--sm` 继承 `.input`，不单独写）
    assert.match(ruleOf('.input'), /border-radius:\s*var\(--radius-sm\)/, '输入框应该是 10px 圆角');
    assert.match(ruleOf('.input--color'), /border-radius:\s*var\(--radius-sm\)/, '颜色选择器应该跟输入框同圆角');
    for (const sel of ['.card', '.stat', '.assignment', '.course-card']) {
      assert.match(ruleOf(sel), /border-radius:\s*var\(--radius-lg\)/, `${sel} 应该是 18px 圆角`);
    }
    assert.match(ruleOf('.modal'), /border-radius:\s*var\(--radius-xl\)/, '弹窗应该是 20px 圆角');
    assert.match(ruleOf('.modal__head'), /border-radius:\s*var\(--radius-xl\)/, '弹窗头部的圆角要跟弹窗本体一致');
    assert.match(ruleOf('.notice'), /border-radius:\s*var\(--radius\)/);
  });

  test('★ 按钮/筛选/弹窗关闭/链接共用同一套焦点环（2px 实心主色 + 2px 外扩）', () => {
    const global = ruleOf(':focus-visible');
    assert.match(global, /outline:\s*2px solid var\(--c-primary\)/);
    assert.match(global, /outline-offset:\s*2px/);
    for (const sel of ['.btn:focus-visible', '.filter-tab:focus-visible', '.modal__close:focus-visible', '.link:focus-visible']) {
      assert.match(ruleOf(sel), /outline:\s*2px solid var\(--c-primary\)/, `${sel} 的焦点环要和全局一致`);
    }
    // 输入框：边框变主色 + 不透明 1px 环 + 外圈柔光（和以前一样，别被换掉）
    assert.match(ruleOf('.input:focus'), /0 0 0 1px var\(--c-primary\)/);
    assert.match(ruleOf('.search__input:focus'), /0 0 0 1px var\(--c-primary\)/);
  });

  test('★ 按钮的三种状态都是纯色面：没有内高光、没有彩色光晕', () => {
    for (const sel of ['.btn--primary', '.btn--outline', '.btn--ghost', '.btn--danger']) {
      // 允许显式 `box-shadow: none`，不允许任何实际的阴影值
      assert.ok(!/box-shadow:(?!\s*none)/.test(ruleOf(sel)), `${sel} 不该再有内高光/投影`);
    }
    assert.match(ruleOf('.btn--primary'), /background:\s*var\(--c-primary-solid\)/);
    assert.match(ruleOf('.btn--outline'), /border-color:\s*var\(--c-border-strong\)/);
  });
});

// ============================================================
// 3. 状态文字（不只靠颜色）
// ============================================================

describe('★ 状态永远带文字，不只靠颜色', () => {
  test('★ 状态徽标都是「文字 + 极浅同色底」，没有描边/阴影', () => {
    const badge = ruleOf('.badge');
    assert.ok(!/box-shadow/.test(badge), '徽标不该再套一圈描边');
    for (const tone of ['primary', 'success', 'warn', 'danger']) {
      const r = ruleOf(`.badge--${tone}`);
      assert.match(r, new RegExp(`background:\\s*var\\(--c-${tone}-soft\\)`));
      assert.match(r, new RegExp(`color:\\s*var\\(--c-${tone}\\)`));
    }
  });

  test('★ 统计卡的彩色数字旁边一直有文字标签（已过期 / 今天截止…），颜色只是强调', () => {
    // 状态色只给数字上色；「这是什么状态」由标签文字说
    assert.match(ruleOf('.stat--danger .stat__value'), /color:\s*var\(--c-danger\)/);
    assert.match(ruleOf('.stat--warn .stat__value'), /color:\s*var\(--c-warn\)/);
    // 以前那条左侧彩色竖条拿掉了
    assert.ok(!/\.stat::before/.test(css), '.stat::before 的彩色左边条已经拿掉，别再加回来');
  });
});

// ============================================================
// 4. 动效：120–220ms、只解释状态变化、支持减弱动态效果
// ============================================================

describe('★ 动效只解释状态变化（120–220ms，优先 opacity / transform）', () => {
  test('★★ 弹窗：遮罩淡入 + 弹窗淡入并上移 8px；时长都落在 120–220ms', () => {
    const modal = ruleOf('.modal');
    const m = /animation:\s*modal-in\s+(\d+)ms/.exec(modal);
    assert.ok(m, '弹窗没有入场动画');
    assert.ok(ms(m[1]) >= 120 && ms(m[1]) <= 220, `弹窗入场 ${m[1]}ms 不在 120–220ms 这一档`);

    const backdrop = ruleOf('.modal-backdrop');
    const b = /animation:\s*modal-backdrop-in\s+(\d+)ms/.exec(backdrop);
    assert.ok(b, '遮罩没有淡入动画');
    assert.ok(ms(b[1]) >= 120 && ms(b[1]) <= 220, `遮罩淡入 ${b[1]}ms 不在 120–220ms`);

    const kf = ruleOf('@keyframes modal-in');
    assert.match(kf, /from\s*\{[^}]*opacity:\s*0/, '弹窗要从透明淡入');
    assert.match(kf, /from\s*\{[^}]*transform:\s*translateY\(8px\)/, '弹窗要有小幅位移（8px）');
    assert.ok(!/width:|height:|top:|left:|margin:/.test(kf), '入场只许动 opacity / transform，别动布局属性');
  });

  test('★★ 筛选切换：选中态走 180ms 过渡，滑块出现有 160ms 的短动画', () => {
    assert.equal(lightTokens['normal'], '180ms');
    const tab = ruleOf('.filter-tab');
    assert.match(tab, /transition:[\s\S]*background var\(--normal\)/);
    assert.match(tab, /transition:[\s\S]*color var\(--normal\)/);
    const active = ruleOf('.filter-tab.is-active');
    const a = /animation:\s*filter-pill-in\s+(\d+)ms/.exec(active);
    assert.ok(a, '选中态没有短过渡/出现动画');
    assert.ok(ms(a[1]) >= 120 && ms(a[1]) <= 220, `选中态动画 ${a[1]}ms 不在 120–220ms`);
    const kf = ruleOf('@keyframes filter-pill-in');
    assert.match(kf, /opacity:/);
    assert.match(kf, /transform:/);
    assert.ok(!/width:|height:/.test(kf), '滑块动画只许动 opacity / transform');
  });

  test('★★ 标记完成：勾的描边 180ms；勾选框 + 「已完成」文字是同一帧同步切换的（走逻辑，不是 grep）', () => {
    const mark = ruleOf('.sg-check__mark path');
    const dur = /transition:\s*stroke-dashoffset\s+(\d+)ms/.exec(mark);
    assert.ok(dur, '打勾那一笔没有描边过渡');
    assert.ok(ms(dur[1]) >= 120 && ms(dur[1]) <= 220, `打勾 ${dur[1]}ms 不在 120–220ms`);

    // ---- 把 paintCheckBox 抠出来真跑一遍（假 DOM）----
    const src = /function paintCheckBox\([\s\S]*?\n\}/.exec(appCode)?.[0];
    assert.ok(src, 'app.js 里找不到 paintCheckBox()');
    const paintCheckBox = new Function(`${src}\nreturn paintCheckBox;`)();

    const classList = () => {
      const s = new Set();
      return {
        toggle: (n, on) => { if (on === undefined) { if (s.has(n)) s.delete(n); else s.add(n); } else if (on) s.add(n); else s.delete(n); },
        contains: (n) => s.has(n),
      };
    };
    const doneBadge = { hidden: true };
    const urgencyBadge = { hidden: false };
    const taskTitle = { classList: classList() };
    const card = {
      classList: classList(),
      querySelector: (sel) => (sel === '.task__title' ? taskTitle : null),
      querySelectorAll: (sel) => {
        if (sel === '[data-done-badge]') return [doneBadge];
        if (sel === '[data-urgency-badge]') return [urgencyBadge];
        return [];
      },
    };
    const box = {
      dataset: { status: 'todo', checkTitle: '测试作业' },
      classList: classList(),
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      closest: () => card,
    };

    paintCheckBox(box, true); // 勾上
    assert.equal(box.classList.contains('is-done'), true, '勾选框没变成已完成');
    assert.equal(card.classList.contains('is-done'), true, '卡片没变成完成态');
    assert.equal(doneBadge.hidden, false, '★ 勾上之后「已完成」文字没有立刻出现');
    assert.equal(urgencyBadge.hidden, true, '★ 勾上之后紧急度徽标还挂着（完成的事不该标「已过期/紧急」）');
    assert.match(box.getAttribute('aria-label'), /标记为未完成/, '读屏标签没跟着改');

    paintCheckBox(box, false); // 取消
    assert.equal(doneBadge.hidden, true, '取消完成之后「已完成」文字应该收起来');
    assert.equal(urgencyBadge.hidden, false, '取消完成之后紧急度徽标应该回来');
    assert.equal(box.classList.contains('is-done'), false);
  });

  test('★★ 不拦滚动、不逐条飞入：没有滚动驱动的动画，卡片本身没有入场动画', () => {
    assert.ok(!/animation-timeline|scroll-timeline|scroll-driven/.test(css), '不要做滚动驱动的动画');
    assert.ok(!/IntersectionObserver/.test(appCode), '不要用 IntersectionObserver 做逐条入场');
    for (const sel of ['.assignment', '.task', '.card', '.stat', '.timeline__item', '.day-row']) {
      assert.ok(!/animation:/.test(ruleOf(sel)), `${sel} 上不该有入场动画（列表要能立刻看到、立刻点）`);
    }
  });

  test('★ 减弱动态效果：全局兜底之外，完成反馈的几种动画也各自关掉', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('35 · 减弱动态效果')));
    assert.ok(reduced.length > 0, '找不到「减弱动态效果」那一节');
    for (const needle of ['.sg-confetti', '.assignment.is-flashing', '.check-confirm.is-positioned', '.sg-check__mark path']) {
      assert.ok(reduced.includes(needle), `减弱动态效果里漏了 ${needle}`);
    }
  });
});
