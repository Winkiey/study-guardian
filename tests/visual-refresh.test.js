/**
 * 视觉重做（2026-12 第三轮：墨与玻璃）的守卫。
 *
 * 用户这一轮指出的问题：
 *   1. 品牌图标和站内风格格格不入 → 换成「墨色圆角方块 + 象牙白衬线『守』」的印章；
 *      侧栏 / 登录页 / favicon / 手机主屏图标用同一个造型。
 *   2. 原来那些颜色不和谐、黑白更好 → 全站去色：强调色、状态色、课程色全收成墨/纸/灰；
 *      状态的轻重改用形状表达（实心墨 = 已过期，墨线描边 = 紧急，浅墨底 = 临近）。
 *   3. 字体要有高级感 → 显示层换成自托管的 Noto Serif SC（OFL）：标题、行标题、
 *      日期/大数字用衬线；正文与控件仍是系统无衬线，小字要清楚。
 *   4. 浅色模式不要大块黑色 → 「下一节课」从近黑 hero 改成浅色玻璃；
 *      实心墨只留给主按钮、徽标、复选框这些**小块**。
 *   5. 学苹果的透明玻璃质感 → 卡片/列表/hero/课表/弹窗/侧栏/底栏都是半透明 + 模糊 +
 *      亮边高光 + 柔和投影；外面铺一层暖灰环境光与纸纹。
 *   6. 小方块按钮圆角没问题，大块四角最好不要圆弧 → 面板 2–4px（几乎直角），
 *      按钮/输入框/标签保留圆弧或胶囊。
 *
 * 这些都是「改乱了不会报错、只会慢慢变味」的东西，所以钉成断言。
 * 改设计规范时，这里和 app.css 一起改 —— 别只改一边。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-visual3-'));
process.env.DATA_DIR = DATA_DIR;
delete process.env.ENABLE_COMMUNITY;

const cssRaw = fs.readFileSync(path.join(root, 'src/web/public/app.css'), 'utf8');
const appRaw = fs.readFileSync(path.join(root, 'src/web/public/app.js'), 'utf8');
const layoutRaw = fs.readFileSync(path.join(root, 'src/web/layout.js'), 'utf8');
const favicon = fs.readFileSync(path.join(root, 'src/web/public/favicon.svg'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/web/public/manifest.webmanifest'), 'utf8'));
const makeIcons = fs.readFileSync(path.join(root, 'scripts/make-icons.js'), 'utf8');

const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
const appCode = appRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const PLAIN = css;

const lightTokens = (() => {
  const at = css.indexOf('\n:root {');
  assert.notEqual(at, -1, 'app.css 里找不到 :root');
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  const out = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
})();

/** 取某条规则的正文；`last` 取最后一次出现（响应式 / 覆盖层） */
function ruleOf(selector, { last = false } = {}) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\w-])${escaped}\\s*\\{`, 'g');
  const hits = [...css.matchAll(re)];
  assert.ok(hits.length, `样式里应该有 ${selector}`);
  const hit = last ? hits[hits.length - 1] : hits[0];
  return css.slice(hit.index, css.indexOf('}', hit.index));
}

/**
 * 把 CSS 拆成**顶层规则**（跳过 @media / @supports / @keyframes / @font-face 这些块）。
 *
 * 为什么不用「最后一条匹配的规则」：响应式（@media max-width:768px）、
 * 打印（@media print）、降级（@supports not …）里也会出现同一个选择器，
 * 它们不是桌面端的常规值。这里只取顶层规则，按源码顺序合并，
 * 再问「某个属性最后被设成了什么」—— 这才是桌面端真正生效的那一版。
 */
function parseToplevel(src) {
  const rules = [];
  const blocks = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (i >= src.length) break;
    if (src[i] === '@') {
      const brace = src.indexOf('{', i);
      const semi = src.indexOf(';', i);
      if (semi !== -1 && (brace === -1 || semi < brace)) { i = semi + 1; continue; }
      if (brace === -1) break;
      let depth = 0;
      let j = brace;
      for (; j < src.length; j += 1) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') { depth -= 1; if (depth === 0) break; }
      }
      blocks.push({ header: src.slice(i, brace).trim(), body: src.slice(brace + 1, j) });
      i = j + 1;
      continue;
    }
    const brace = src.indexOf('{', i);
    if (brace === -1) break;
    let depth = 0;
    let j = brace;
    for (; j < src.length; j += 1) {
      if (src[j] === '{') depth += 1;
      else if (src[j] === '}') { depth -= 1; if (depth === 0) break; }
    }
    const selector = src.slice(i, brace).trim();
    rules.push({
      selector,
      selectors: selector.split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
      body: src.slice(brace + 1, j),
    });
    i = j + 1;
  }
  return { rules, blocks };
}

const TOP = parseToplevel(PLAIN);
const RULES = TOP.rules;
const AT_BLOCKS = TOP.blocks;

/** 某选择器在所有顶层规则里的正文（按源码顺序） */
function bodiesFor(sel) {
  return RULES.filter((r) => r.selectors.includes(sel)).map((r) => r.body);
}
/** 某选择器所有顶层规则的正文拼在一起（用来查「有没有出现过某声明」） */
function mergedBody(sel) {
  const hits = bodiesFor(sel);
  assert.ok(hits.length, `找不到 ${sel}`);
  return hits.join('\n');
}
/** 兼容旧写法：把某选择器所有顶层规则的正文拼起来（查「有没有出现过」用；「最后生效值」用 decl） */
const lastBodyFor = mergedBody;

/** 某选择器最后生效的某个属性值（顶层规则里最后一次声明） */
function decl(sel, prop) {
  let value;
  const re = new RegExp(`(?:^|[;\\s])${prop.replace(/[-]/g, '\\-')}\\s*:\\s*([^;]+)`, 'g');
  for (const body of bodiesFor(sel)) {
    for (const m of body.matchAll(re)) value = m[1].trim();
  }
  return value;
}
/** 断言某属性最后生效值匹配（并返回该值） */
function expectDecl(sel, prop, re, msg = '') {
  const v = decl(sel, prop);
  assert.match(String(v ?? ''), re, `${msg || sel + ' 的 ' + prop}：实际=${JSON.stringify(v)}`);
  return v;
}
/** 媒体查询块（例如手机端）里的规则 */
function mediaRules(fragment) {
  const block = AT_BLOCKS.find((b) => b.header.startsWith('@media') && b.header.includes(fragment));
  assert.ok(block, `找不到 @media ${fragment}`);
  return parseToplevel(block.body).rules;
}

// ---- 对比度 / 灰度工具 ----
function rgbOf(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
}
function luminance(hex) {
  const [r, g, b] = rgbOf(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
const isGray = (hex) => {
  const [r, g, b] = rgbOf(hex);
  return Math.max(r, g, b) - Math.min(r, g, b) <= 12;
};

/** 相对「现在」的 'YYYY-MM-DD HH:MM' */
function stamp(daysOffset, hm = '23:59') {
  const d = new Date(Date.now() + daysOffset * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

let mods;
let userId;
let termId;
let courseId;
let otherCourseId;

before(async () => {
  const db = await import('../src/db/index.js');
  const auth = await import('../src/lib/auth.js');
  const courses = await import('../src/lib/courses.js');
  const assignmentsLib = await import('../src/lib/assignments.js');
  const assignmentsPages = await import('../src/web/pages/assignments.js');
  const dashboardPage = (await import('../src/web/pages/dashboard.js')).dashboardPage;
  const timetablePage = (await import('../src/web/pages/timetable.js')).timetablePage;
  const { DEFAULT_PERIOD_SCHEDULE } = await import('../src/lib/periods.js');
  db.getDb();

  const u = auth.createUser({ username: `vis${Date.now().toString(36)}`, password: 'test123456', displayName: '小满' });
  userId = u.id;
  termId = courses.createTerm(u.id, { name: '视觉测试学期', startDate: '2026-09-07', weekCount: 18, isActive: true });
  courseId = courses.createCourse(u.id, { name: '高等数学（上）', termId, teacher: '张明远', credits: 5, color: '#3a63e8' });
  otherCourseId = courses.createCourse(u.id, { name: '微观经济学', termId, teacher: '李思齐', credits: 3, color: '#1f8a70' });

  // 作业：逾期 1（高优先级）、紧急 1、正常 1
  assignmentsLib.createAssignment(u.id, {
    title: '课程论文提纲（300 字）', dueAt: stamp(-0.3), courseId, priority: 2,
    description: '含选题、核心观点与两条参考文献，发到课程邮箱。',
  });
  assignmentsLib.createAssignment(u.id, {
    title: '第三章课后习题 1-15 题', dueAt: stamp(0, '23:59'), courseId, priority: 2,
    description: '教材 P88 习题 3.1–3.5。',
  });
  assignmentsLib.createAssignment(u.id, {
    title: '读书报告：近代中国的社会变迁（1500 字）', dueAt: stamp(6), courseId: otherCourseId,
  });
  // 考试：2 天后（临近）、12 天后（正常）、3 天前（已过期、不关联课程）
  assignmentsLib.createAssignment(u.id, {
    title: '高等数学（上）期末考试', kind: 'exam', dueAt: stamp(2, '09:00'), courseId,
    location: '之远楼 301', examFormat: '闭卷', examScope: '第 1–8 章（含定积分应用）',
    description: '带学生证和黑色签字笔，提前 20 分钟入场。', priority: 2,
  });
  assignmentsLib.createAssignment(u.id, {
    title: '微观经济学期末考试', kind: 'exam', dueAt: stamp(12, '14:00'), courseId: otherCourseId,
    location: '博学楼 205', examFormat: '闭卷', examScope: '第 1–10 章 + 课堂补充',
  });
  assignmentsLib.createAssignment(u.id, {
    title: '大学英语（三）期末口试', kind: 'exam', dueAt: stamp(-3, '10:00'),
    location: '笃行楼 108', examFormat: '口试', examScope: 'Unit 4–6 话题陈述',
  });

  mods = { auth, courses, assignmentsLib, assignmentsPages, dashboardPage, timetablePage, DEFAULT_PERIOD_SCHEDULE };
});

after(async () => {
  const db = await import('../src/db/index.js');
  db?.closeDb?.();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

function pageArgs(kind, { status = '', includeDone = false } = {}) {
  const list = mods.assignmentsLib.listAssignments(userId, {
    kind,
    status: status === 'done' ? 'done' : undefined,
    includeDone,
  });
  return {
    user: { id: userId, username: 'u', display_name: '小满' },
    assignments: list,
    grouped: mods.assignmentsLib.groupByUrgency(list),
    courses: mods.courses.listCourses(userId),
    stats: mods.assignmentsLib.assignmentStats(userId, kind),
    filters: { status, courseId: '', highlightId: '' },
    channels: [],
    defaultOffsets: '1440,120',
    highlightId: '',
  };
}

function rowOf(html, id) {
  const m = html.match(new RegExp(`<article[^>]*data-assignment="${id}"[\\s\\S]*?</article>`));
  assert.ok(m, `找不到 data-assignment=${id} 的列表行`);
  return m[0];
}

/** 页面里的主按钮（btn--primary）数量；隐藏模板（弹窗里的保存）不算 */
function countPrimary(html) {
  const visible = html.replace(/<template[\s\S]*?<\/template>/g, '');
  return (visible.match(/btn--primary/g) || []).length;
}

/** 从统计条里取某一格的 class 与值：{ cls, value } */
function statCell(bar, label) {
  const m = new RegExp(`<(?:div|a) class="([^"]*)"[^>]*><span class="stat__label">${label}</span><span class="stat__value">([^<]*)</span>`).exec(bar);
  assert.ok(m, `统计条里找不到「${label}」这一格`);
  return { cls: m[1], value: m[2] };
}

// ============================================================
// 1. 考试页：黑白 + 形状层级 + 衬线标题
// ============================================================

describe('★ 考试页（墨与玻璃）', () => {
  test('★★ 统计条：四格一个玻璃面 + 发丝线；待考是唯一的大数字（衬线）；零值退后', () => {
    const body = mods.assignmentsPages.examsPage(pageArgs('exam')).body;
    const bar = /<section class="stats-bar"[\s\S]*?<\/section>/.exec(body)?.[0] || '';
    assert.ok(bar, '考试页没有渲染统计条 .stats-bar');
    const pending = statCell(bar, '待考合计');
    assert.equal(pending.value, '3');
    assert.ok(/\bstat--lead\b/.test(pending.cls), '「待考合计」不是 lead');
    assert.ok(!/\bis-zero\b/.test(pending.cls));
    for (const label of ['今天开考', '已完成']) {
      const cell = statCell(bar, label);
      assert.equal(cell.value, '0');
      assert.ok(/\bis-zero\b/.test(cell.cls), `「${label} 0」没有退后`);
    }
    const overdue = statCell(bar, '已过期');
    assert.equal(overdue.value, '1');
    assert.ok(!/\bis-zero\b/.test(overdue.cls));

    // 玻璃 + 发丝线；单格不是独立卡片
    assert.match(lastBodyFor('.stats-bar') + bodiesFor('.stats-bar').join(''), /backdrop-filter/);
    assert.match(lastBodyFor('.stat + .stat'), /border-left:\s*1px solid var\(--c-line\)/);
    assert.ok(!/box-shadow/.test(lastBodyFor('.stat')), '单格不该有阴影');
    // 数字是衬线、待考 42px、普通 27px；零值三级灰
    assert.match(lastBodyFor('.stat__value'), /font-family:\s*var\(--font-display\)/);
    assert.match(lastBodyFor('.stat--lead .stat__value'), /font-size:\s*42px/);
    assert.match(lastBodyFor('.stat__value'), /font-size:\s*27px/);
    assert.match(lastBodyFor('.stat.is-zero .stat__value'), /color:\s*var\(--c-text-3\)/);
    // 单色：已过期/今天开考的数字不再有红/橙，只有字重区分
    expectDecl('.stat--danger:not(.is-zero) .stat__value', 'color', /var\(--c-text\)/);
    assert.ok(!/var\(--c-(danger|warn)\)/.test(decl('.stat--danger:not(.is-zero) .stat__value', 'color') || ''),
      '已过期数字还在用彩色状态令牌');
  });

  test('★★ 考试行：课程名是衬线标题；「几点开考 · 在哪考」是第一眼主信息（分隔点是 CSS 伪元素）', () => {
    const args = pageArgs('exam');
    const body = mods.assignmentsPages.examsPage(args).body;
    const mathExam = args.assignments.find((a) => a.title === '高等数学（上）期末考试');
    const row = rowOf(body, mathExam.id);

    assert.match(row, /<h3 class="assignment__title">高等数学（上）<span class="assignment__title-sub">期末考试<\/span><\/h3>/);
    assert.match(lastBodyFor('.assignment__title'), /font-family:\s*var\(--font-display\)/);
    assert.match(lastBodyFor('.assignment__title'), /font-size:\s*18px/);

    const primary = /<p class="assignment__primary">([\s\S]*?)<\/p>/.exec(row)?.[1] || '';
    assert.ok(primary, '考试行里没有 .assignment__primary');
    assert.match(primary, /<span class="assignment__when">(?:\d{4} 年 )?\d{1,2} 月 \d{1,2} 日 09:00<\/span>/);
    assert.match(primary, /<span class="assignment__place">[\s\S]*?之远楼 301[\s\S]*?<\/span>/);
    assert.ok(primary.indexOf('之远楼 301') > primary.indexOf('09:00'));
    assert.ok(!/assignment__sep/.test(row), '分隔点不该再是独立元素（换行会留在行尾）');
    assert.match(lastBodyFor('.assignment__primary .assignment__place::before'), /content:\s*'·'/,
      '主信息的分隔点应该挂在「考场」前面（CSS ::before）');
    assert.match(lastBodyFor('.assignment__primary'), /font-family:\s*var\(--font-display\)/);
    assert.match(lastBodyFor('.assignment__when'), /font-size:\s*18px/);
    assert.match(lastBodyFor('.assignment__place'), /font-size:\s*16px/);

    // 次要信息：倒计时 / 形式 / 范围（sans，不再用圆点串，靠间距）
    const meta = /<p class="assignment__meta">([\s\S]*?)<\/p>/.exec(row)?.[1] || '';
    assert.ok(meta);
    assert.match(meta, /后<\/span>/);
    assert.match(meta, /闭卷/);
    assert.match(meta, /范围：第 1–8 章/);
    assert.ok(!/之远楼 301/.test(meta));
    assert.match(lastBodyFor('.assignment__meta'), /gap:\s*2px 16px/);
    assert.match(lastBodyFor('.assignment__meta > span + span::before'), /content:\s*none/);

    // 提醒一行小灰字；高优先级是小旗
    assert.match(row, /<span class="reminder-tags"[^>]*>[\s\S]*?提前 7 天 · 提前 1 天 · 当天早上 7 点/);
    assert.ok(!/reminder-tag"/.test(row));
    assert.match(row, /<span class="assignment__flag">[\s\S]*?高优先级<\/span>/);
    assert.ok(!/badge--[a-z]+[^"]*">高优先级/.test(row));
  });

  test('★★ 单色状态层级：已过期=实心墨底；紧急=墨线描边；临近=浅墨底；正常不挂徽标', () => {
    const args = pageArgs('exam');
    const body = mods.assignmentsPages.examsPage(args).body;
    const soon = rowOf(body, args.assignments.find((a) => a.title.includes('高等数学')).id);
    const normal = rowOf(body, args.assignments.find((a) => a.title.includes('微观经济学')).id);
    const overdue = rowOf(body, args.assignments.find((a) => a.title.includes('大学英语')).id);

    assert.match(soon, /badge--primary assignment__state" data-urgency-badge>临近</);
    assert.match(overdue, /badge--danger assignment__state" data-urgency-badge>已过期</);
    assert.ok(!/data-urgency-badge/.test(normal), '「正常」不挂徽标');
    assert.ok(!/正常/.test(normal));

    // 形状层级（黑白里靠填充而不是色相）
    expectDecl('.badge--danger', 'background', /var\(--c-text\)/);
    expectDecl('.badge--danger', 'color', /var\(--c-bg\)/);
    expectDecl('.badge--warn', 'border-color', /var\(--c-text\)/);
    assert.notEqual(decl('.badge--warn', 'background'), 'var(--c-text)', '紧急是描边，不是实心');
    expectDecl('.badge--primary', 'background', /var\(--c-primary-soft\)/);
    for (const tone of ['primary', 'success', 'warn', 'danger']) {
      const paint = `${decl(`.badge--${tone}`, 'background') || ''} ${decl(`.badge--${tone}`, 'color') || ''} ${decl(`.badge--${tone}`, 'border-color') || ''}`;
      assert.ok(!/var\(--c-(success|warn|danger)\)/.test(paint), `.badge--${tone} 还在用彩色状态令牌`);
    }
  });

  test('★★ 列表是一整块玻璃表面 + 发丝线；行无边框/圆角/阴影；大块几乎直角', () => {
    const body = mods.assignmentsPages.examsPage(pageArgs('exam')).body;
    assert.equal((body.match(/<article class="assignment/g) || []).length, 3);
    assert.equal((body.match(/class="assignment-list"/g) || []).length, 1);
    const glass = bodiesFor('.assignment-list').join('\n');
    assert.match(glass, /background:\s*var\(--c-glass-bg\)/);
    assert.match(glass, /backdrop-filter/);
    const row = lastBodyFor('.assignment');
    assert.match(row, /border-bottom:\s*1px solid var\(--c-line\)/);
    assert.ok(!/box-shadow/.test(row), '普通列表行不该有阴影');
    assert.ok(!/border-radius:\s*[1-9]/.test(row), '列表行不该有自己的圆角');
    assert.match(lastBodyFor('.assignment:hover'), /background:\s*color-mix/);
    assert.ok(!/box-shadow|translateY|transform/.test(lastBodyFor('.assignment:hover')), '悬停不上浮');
    // 作业页的分组带在表面里面；表面 2px 直角
    const hwBody = mods.assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.match(hwBody, /<div class="assignment-list" data-hides-done="1">\s*<div class="list-band"/);
    assert.equal((hwBody.match(/class="assignment-list"/g) || []).length, 1);
    assert.equal((hwBody.match(/class="list-band"/g) || []).length, 3);
    assert.match(lastBodyFor('.assignment-list'), /border-radius:\s*(2px|var\(--radius-lg\))/);
    assert.match(lastBodyFor('.list-band'), /background:\s*color-mix\(in srgb, var\(--c-text\) 4%/);
    assert.match(lastBodyFor('.list-band__title'), /letter-spacing:\s*0\.16em/);
  });

  test('★★ 空态里的按钮是次级玻璃按钮，主色/墨色只在右上角；一页一个实心主按钮', () => {
    const u2 = mods.auth.createUser({ username: `visempty${Date.now().toString(36)}`, password: 'test123456' });
    const emptyArgs = {
      user: { id: u2.id, username: 'u', display_name: '空' },
      assignments: [], grouped: {}, courses: [],
      stats: { overdue: 0, dueToday: 0, pending: 0, done: 0, pendingHomework: 0 },
      filters: { status: '', courseId: '', highlightId: '' },
      channels: [], defaultOffsets: '1440,120', highlightId: '',
    };
    const hw = mods.assignmentsPages.assignmentsPage(emptyArgs).body;
    const emptyAction = /<div class="empty__action">([\s\S]*?)<\/div>/.exec(hw)?.[1] || '';
    assert.match(emptyAction, /class="btn btn--outline"[^>]*data-new-assignment[\s\S]*?<span>新建作业<\/span>/);
    assert.ok(!/btn--primary/.test(emptyAction));
    const head = /<header class="page-head[\s\S]*?<\/header>/.exec(hw)?.[0] || '';
    assert.match(head, /class="btn btn--primary" data-new-assignment/);
    assert.equal(countPrimary(hw), 1);

    const ex = mods.assignmentsPages.examsPage({ ...emptyArgs, stats: { ...emptyArgs.stats, pendingExams: 0 } }).body;
    assert.match(/<div class="empty__action">([\s\S]*?)<\/div>/.exec(ex)?.[1] || '', /class="btn btn--outline"[^>]*data-new-assignment data-kind="exam"/);
    assert.equal(countPrimary(ex), 1);
    assert.equal(countPrimary(mods.assignmentsPages.assignmentsPage(pageArgs('homework')).body), 1);
    assert.equal(countPrimary(mods.assignmentsPages.examsPage(pageArgs('exam')).body), 1);
  });
});

// ============================================================
// 2. 作业页
// ============================================================

describe('★ 作业页沿用同一套规则', () => {
  test('★★ 作业行：衬线标题、截止+剩余是主信息、过期写「已过 …」；正常不挂徽标', () => {
    const args = pageArgs('homework');
    const body = mods.assignmentsPages.assignmentsPage(args).body;
    const overdue = rowOf(body, args.assignments.find((a) => a.title.startsWith('课程论文')).id);
    const normal = rowOf(body, args.assignments.find((a) => a.title.startsWith('读书报告')).id);

    assert.match(overdue, /<h3 class="assignment__title">课程论文提纲（300 字）<\/h3>/);
    assert.match(overdue, /<a class="assignment__course" href="\/courses\/\d+">高等数学（上）<\/a>/);
    const primary = /<p class="assignment__primary">([\s\S]*?)<\/p>/.exec(overdue)?.[1] || '';
    assert.match(primary, /<span class="assignment__when">(?:\d{4} 年 )?\d{1,2} 月 \d{1,2} 日 23:59 截止<\/span>/);
    assert.match(primary, /<span class="assignment__countdown">已过 \d+/);
    assert.match(lastBodyFor('.assignment__primary .assignment__countdown::before'), /content:\s*'·'/);
    assert.match(overdue, /badge--danger assignment__state" data-urgency-badge>已过期</);
    assert.ok(!/data-urgency-badge/.test(normal));
    assert.match(overdue, /<span class="assignment__flag">[\s\S]*?高优先级<\/span>/);
    assert.match(overdue, /reminder-tags[\s\S]*?提前 1 天 · 提前 2 小时/);
    // 眉眼行不再有彩色圆点
    assert.ok(!/--dot-color|class="dot"/.test(overdue), '作业行里还留着课程色圆点');
  });
});

// ============================================================
// 3. 总览：浅色玻璃 hero（不再是整块黑）
// ============================================================

describe('★ 总览：下一节课是浅色玻璃 hero（浅色模式不出现大块黑色）', () => {
  function dashboardHtml() {
    const nextCourse = {
      courseName: '微观经济学', weekDay: 4, weekday: 4,
      startTime: '08:00', endTime: '09:35', location: '博学楼 205', date: '2026-12-17',
    };
    return mods.dashboardPage({
      user: { id: userId, username: 'u', display_name: '小满' },
      termProgress: { term: { name: '视觉测试学期', start_date: '2026-09-07' }, week: 15, total: 18, endDate: '2027-01-10' },
      todayCourses: [
        { courseId, courseName: '高等数学（上）', startTime: '08:00', endTime: '09:35', location: '之远楼 301', teacher: '张明远' },
      ],
      assignments: mods.assignmentsLib.listAssignments(userId, { kind: 'homework' }),
      recentMaterials: [{ id: 1, title: '第 5 章 定积分应用（课件整理）', kindIcon: '📄', course_name: '高等数学（上）', created_at: '2026-12-17 00:00:00' }],
      stats: { pending: 6, overdue: 1, dueToday: 1, done: 0, pendingHomework: 3, pendingExams: 3 },
      nextCourse,
      schedulerOk: true,
      courseCount: 2,
    }).body;
  }

  test('★★ hero 是浅色玻璃 + 32px 衬线课程名 + 26px 倒计时，比普通统计数字（27px）更醒目', () => {
    const html = dashboardHtml();
    const hero = /<a class="next-up"[\s\S]*?<\/a>/.exec(html)?.[0] || '';
    assert.ok(hero, '总览里没有「下一节课」hero');
    assert.match(hero, /next-up__label[\s\S]*?下一节课/);
    assert.match(hero, /<span class="next-up__name">微观经济学<\/span>/);
    assert.match(hero, /周四 08:00–09:35 · 博学楼 205/);
    assert.match(hero, /class="next-up__when"/);
    assert.match(hero, /href="\/timetable"/);
    assert.ok(!/--next-up-color/.test(hero), 'hero 上还带着课程颜色变量');

    // 关键：浅色模式下它最后生效的底色是浅色玻璃，不是深色块
    const heroBg = decl('.next-up', 'background');
    assert.match(String(heroBg), /var\(--c-glass-bg-strong\)/, `hero 应该是浅色玻璃（实际=${heroBg}）`);
    assert.ok(!/inverse|var\(--c-text\)/.test(String(heroBg)), 'hero 又变回大块深色了（浅色模式不要大块黑）');
    assert.match(mergedBody('.next-up'), /backdrop-filter/, 'hero 应该有玻璃模糊');

    // 字号：hero 课程名 32 / 倒计时 26，普通统计数字 27
    assert.match(lastBodyFor('.next-up__name'), /font-family:\s*var\(--font-display\)/);
    assert.match(lastBodyFor('.next-up__name'), /font-size:\s*32px/);
    assert.match(lastBodyFor('.next-up__when'), /font-size:\s*26px/);
    assert.match(lastBodyFor('.stat__value'), /font-size:\s*27px/);
    assert.equal((html.match(/class="next-up"/g) || []).length, 1);
    const barAt = html.indexOf('stats-bar');
    const heroAt = html.indexOf('class="next-up"');
    const gridAt = html.indexOf('class="grid grid--2"');
    assert.ok(barAt > -1 && heroAt > barAt && gridAt > heroAt, '模块顺序变了（统计条 → 下一节课 → 两栏）');

    // 今日课程 / 待办作业的标题也换成衬线
    assert.match(lastBodyFor('.timeline__title'), /font-family:\s*var\(--font-display\)/);
    assert.match(lastBodyFor('.task__title'), /font-family:\s*var\(--font-display\)/);
  });

  test('★★ 总览统计条：三格共用一条，「待办」是主数字，零值退后；三格 + 两栏保留', () => {
    const html = dashboardHtml();
    const bar = /<section class="stats-bar stats-bar--3"[\s\S]*?<\/section>/.exec(html)?.[0] || '';
    assert.ok(bar);
    const pending = statCell(bar, '待办');
    assert.equal(pending.value, '6');
    assert.ok(/\bstat--lead\b/.test(pending.cls));
    const done = statCell(bar, '已完成作业');
    assert.equal(done.value, '0');
    assert.ok(/\bis-zero\b/.test(done.cls));
    assert.match(bar, /<a class="stat[^"]*" href="\/assignments">/);
    assert.ok(html.includes('class="grid grid--2"'));
    assert.match(ruleOf('.stats-bar--3', { last: true }), /grid-template-columns:\s*repeat\(3/);
  });

  test('★★ 深色反色面只给小块用（主按钮 / 徽标 / 复选框），大块一律玻璃', () => {
    // 找出「最后生效的底色是反色面」的选择器；只允许小块控件。
    // （旧版 hero 的规则虽然还在文件里，但已被后面的玻璃规则覆盖，不算数。）
    const candidates = new Set(
      RULES.filter((r) => /background:\s*var\(--c-inverse-bg\)/.test(r.body)).flatMap((r) => r.selectors),
    );
    const users = [...candidates].filter((sel) => /var\(--c-inverse-bg\)/.test(decl(sel, 'background') || ''));
    assert.ok(users.length > 0, '没有任何地方用反色面？主按钮呢');
    const smallOnes = new Set(['.btn--primary', '.btn--danger', '.sg-check__box.is-done']);
    for (const sel of users) {
      assert.ok(smallOnes.has(sel), `${sel} 最后生效的底色是深色反色面 —— 浅色模式下这可能是大块黑色（只允许小块按钮/徽标/复选框）`);
    }
    for (const big of ['.next-up', '.card', '.assignment-list', '.stats-bar', '.week-grid-wrap', '.modal', '.auth-card']) {
      assert.ok(!/var\(--c-inverse-bg\)/.test(decl(big, 'background') || ''), `${big} 最后生效的底色是深色反色面`);
    }
    // 反色面本身：浅色是墨底纸字、深色反过来；对比度 ≥7 / 次要 ≥4.5
    assert.ok(isGray(lightTokens['c-inverse-bg']) && luminance(lightTokens['c-inverse-bg']) < 0.05);
    assert.ok(contrast(lightTokens['c-inverse-fg'], lightTokens['c-inverse-bg']) >= 12);
    assert.ok(contrast(lightTokens['c-inverse-muted'], lightTokens['c-inverse-bg']) >= 4.5);
    const darkBg = [...css.matchAll(/--c-inverse-bg:\s*(#[0-9a-f]{6})/g)].map((m) => m[1])[1];
    const darkFg = [...css.matchAll(/--c-inverse-fg:\s*(#[0-9a-f]{6})/g)].map((m) => m[1])[1];
    assert.ok(luminance(darkBg) > 0.7, '深色模式下反色面应该是纸白');
    assert.ok(contrast(darkFg, darkBg) >= 12);
  });
});

// ============================================================
// 4. 课表
// ============================================================

describe('★ 课表：今天只用一个墨色圆点；课程块黑白色阶', () => {
  function timetableHtml() {
    const today = '2026-12-17';
    const occurrences = [
      { courseId, courseName: '高等数学（上）', sessionId: 1, week: 15, weekday: 4, date: today, startTime: '08:00', endTime: '09:35', location: '之远楼 301', teacher: '张明远', credits: 5 },
      { courseId: otherCourseId, courseName: '微观经济学', sessionId: 2, week: 15, weekday: 5, date: '2026-12-18', startTime: '09:55', endTime: '11:30', location: '博学楼 205', teacher: '李思齐', credits: 3 },
    ];
    return mods.timetablePage({
      user: { id: userId, username: 'u', display_name: '小满' },
      term: { id: termId, name: '视觉测试学期', start_date: '2026-09-07', week_count: 18 },
      termProgress: null,
      weekStart: '2026-12-14', weekEnd: '2026-12-20',
      occurrences,
      courses: mods.courses.listCourses(userId),
      viewWeek: 15, totalWeeks: 18, importHint: '',
      periodSchedule: mods.DEFAULT_PERIOD_SCHEDULE,
      hasCustomPeriods: true, overrides: null, allOverrides: [], ovError: '',
    }).body;
  }

  test('★★ 今天：墨色圆点里的纸色日期（像 iOS 日历）；其余表头安静；今天列不铺底色', () => {
    const html = timetableHtml();
    assert.equal((html.match(/week-grid__head is-today/g) || []).length, 1);
    assert.match(html, /week-grid__head is-today"[\s\S]{0,160}?week-grid__weekday">周四[\s\S]{0,80}?week-grid__date">17</);
    const todayDate = lastBodyFor('.week-grid__head.is-today .week-grid__date');
    assert.match(todayDate, /border-radius:\s*50%/);
    assert.match(todayDate, /background:\s*var\(--c-text\)/, '今天那个圆点应该是墨色');
    assert.match(todayDate, /color:\s*var\(--c-bg\)/, '圆点里的日期应该是纸色');
    assert.match(lastBodyFor('.week-grid__head.is-today .week-grid__weekday'), /color:\s*var\(--c-text\)/);
    assert.ok(!/primary-soft/.test(decl('.week-grid__head.is-today', 'background') || ''), '今天表头不再是整块淡彩底');
    expectDecl('.week-grid__cell.is-today', 'background', /transparent/);
  });

  test('★★ 课程块：同色淡底+彩竖线 → 墨色淡底+墨竖线；节次胶囊仍拿掉；悬停不上浮', () => {
    const html = timetableHtml();
    assert.ok(html.includes('course-block'));
    assert.ok(!html.includes('course-block__range'));
    assert.ok(!/--block-color|--chip-color/.test(html), '课程块/胶囊还带着课程颜色变量');
    const block = lastBodyFor('.course-block');
    assert.match(block, /border-left:\s*2px solid var\(--c-text\)/);
    assert.match(block, /background:\s*color-mix\(in srgb, var\(--c-text\) 6%/);
    assert.match(block, /border-radius:\s*4px/);
    assert.ok(!/box-shadow/.test(block));
    assert.match(lastBodyFor('.course-block:hover'), /background:\s*color-mix/);
    assert.ok(!/translateY|transform|box-shadow/.test(lastBodyFor('.course-block:hover')));
    assert.match(html, /title="[^"]*第\s*\d+[-–]\d+\s*节/, '节次信息在悬浮提示里还在');
    // 每天安排：星期/日期不折行
    assert.match(lastBodyFor('.day-row__head'), /white-space:\s*nowrap/);
    assert.match(lastBodyFor('.day-row__name'), /white-space:\s*nowrap/);
  });
});

// ============================================================
// 5. 品牌印记 / 图标 / 字体
// ============================================================

describe('★ 品牌印记与图标：纸底 + 墨色合上的书 + 书签（定稿 ④）', () => {
  test('★★ 侧栏 / 登录页用同一枚「书 + 书签」印记；不是汉字图标，也不是旧书本里线稿 / 圆印', async () => {
    assert.match(layoutRaw, /export function brandMark\(/, 'layout.js 里要有 brandMark()');
    assert.match(layoutRaw, /<span class="brand__mark">\$\{brandMark\(34\)\}<\/span>/, '侧栏品牌印记没换成书本印记');
    // 纸底 + 墨色书封 + 页边 / 书脊 / 垂出来的书签
    assert.match(layoutRaw, /<rect width="64" height="64" rx="14" fill="#f5f3ef"\/>/, '图标底应该是暖纸色圆角方块');
    assert.match(layoutRaw, /const BRAND_BOOK = \{ x: 17, y: 10\.5, w: 30, h: 35\.5, rx: 4\.5 \};/, '书封几何缺了 / 被动过');
    assert.match(layoutRaw, /const BRAND_BOOKMARK = 'M36\.5 37\.5h7V54l-3\.5-4\.2L36\.5 54Z'/, '书签尾巴的形状没了');
    assert.ok(!/rx="14" fill="#161513"/.test(layoutRaw), '又变回整块墨底了（那是被嫌丑的第二版）');
    assert.ok(!/<circle cx="32" cy="31\.6" r="24\.2"/.test(layoutRaw), '还是上一版圆印 —— 用户选了 ④ 书本');
    assert.ok(!/BRAND_MARK_PATH/.test(layoutRaw), '还在用汉字字形当图标 —— 用户选了不上汉字的 ④');
    assert.ok(!/brand__mark">\$\{icon\('book'/.test(layoutRaw), '侧栏还在用旧的书本线稿图标当品牌标');
    const settingsRaw = fs.readFileSync(path.join(root, 'src/web/pages/settings.js'), 'utf8');
    assert.match(settingsRaw, /brandMark\(46\)/);
    assert.ok(!/brand__mark">\$\{icon\('book'/.test(settingsRaw), '登录页还在用旧的书本线稿图标');

    // 真渲染一遍 brandMark(34)：书封 + 页边 + 书脊 + 书签尾巴都在，顺序/颜色都对
    const { brandMark } = await import('../src/web/layout.js');
    const mark = brandMark(34);
    assert.match(mark, /^<svg class="brand-mark" width="34" height="34" viewBox="0 0 64 64"/);
    assert.match(mark, /<rect width="64" height="64" rx="14" fill="#f5f3ef"\/>/, '印记底应该是纸色');
    assert.match(mark, /<rect x="17" y="10\.5" width="30" height="35\.5" rx="4\.5" fill="#161513"\/>/, '书封（墨色）没画出来');
    assert.match(mark, /<path d="M21\.5 41\.5h21" fill="none" stroke="#f5f3ef" stroke-opacity="0\.55" stroke-width="1\.6" stroke-linecap="round"\/>/, '底部书页边没画出来');
    assert.match(mark, /<path d="M23\.5 15\.5v21" fill="none" stroke="#f6f4f0" stroke-opacity="0\.3" stroke-width="1\.6" stroke-linecap="round"\/>/, '书脊没画出来');
    assert.match(mark, /<path d="M36\.5 37\.5h7V54l-3\.5-4\.2L36\.5 54Z" fill="#161513"\/>/, '书签尾巴没画出来（或不是墨色）');
    // 书在书签之后画：书签尾巴盖在书封底边上，不是被书封盖住
    assert.ok(mark.indexOf('M36.5 37.5') > mark.indexOf('x="17" y="10.5"'), '书签尾巴要画在书封之后');

    // 三处同一套几何：layout / favicon / make-icons（改一处漏一处会慢慢长歪）
    assert.ok(favicon.includes('<rect x="17" y="10.5" width="30" height="35.5" rx="4.5" fill="#161513"/>'), 'favicon.svg 的书封几何和侧栏对不上');
    assert.ok(favicon.includes('M36.5 37.5h7V54l-3.5-4.2L36.5 54Z'), 'favicon.svg 少了书签尾巴');
    assert.ok(favicon.includes('M21.5 41.5h21'), 'favicon.svg 少了底部书页边');
    assert.ok(favicon.includes('M23.5 15.5v21'), 'favicon.svg 少了书脊');
    assert.ok(makeIcons.includes('const BOOK = { x: 17, y: 10.5, w: 30, h: 35.5, rx: 4.5 };'), 'make-icons.js 的书封几何和侧栏对不上');
    assert.ok(makeIcons.includes('const BOOKMARK = [[36.5, 37.5], [43.5, 37.5], [43.5, 54], [40, 49.8], [36.5, 54]];'), 'make-icons.js 的书签尾巴和 SVG 对不上');
    assert.ok(makeIcons.includes('const PAGE_LINE = { x1: 21.5, x2: 42.5, y: 41.5,'), 'make-icons.js 的页边位置和 SVG 对不上');
    assert.ok(makeIcons.includes('const SPINE = { x: 23.5, y1: 15.5, y2: 36.5,'), 'make-icons.js 的书脊位置和 SVG 对不上');
  });

  test('★★ favicon / 主屏图标 / manifest / theme-color 全部换成纸底书本（黑白）', () => {
    assert.ok(favicon.includes('fill="#f5f3ef"'), 'favicon 底应该是暖纸色');
    assert.ok(favicon.includes('<rect x="17" y="10.5" width="30" height="35.5" rx="4.5" fill="#161513"/>'), 'favicon 少了墨色书封');
    assert.ok(favicon.includes('M36.5 37.5h7V54l-3.5-4.2L36.5 54Z'), 'favicon 少了书签尾巴');
    assert.ok(!/linearGradient|#4a4cb8|#6062d8|#fff\b/.test(favicon), 'favicon 里还留着旧的靛蓝渐变 / 白描边');
    assert.equal(manifest.theme_color, '#f1f0ec');
    assert.equal(manifest.background_color, '#f1f0ec');
    assert.match(layoutRaw, /<meta name="theme-color" content="#f1f0ec">/);
    assert.ok(!/COLOR_A|0x60, 0x62|0x4a, 0x4c/.test(makeIcons), 'make-icons.js 里还留着旧的靛蓝配色');
    assert.match(makeIcons, /const TILE = \[0xf5, 0xf3, 0xef\]/, '图标底应该是暖纸色');
    assert.match(makeIcons, /const INK = \[0x16, 0x15, 0x13\]/, '书封应该是墨色');
    assert.match(makeIcons, /const PAPER = \[0xf6, 0xf4, 0xf0\]/, '书脊应该是象牙白');
    // 三种裁切：maskable / apple-touch 满铺纸底（系统自己加圆角）；普通图标保留圆角
    assert.match(makeIcons, /icon-maskable\.png[^\n]*fullBleed: true/, '安卓遮罩版应该满铺纸底');
    assert.match(makeIcons, /apple-touch-icon\.png[^\n]*fullBleed: true/, 'apple-touch 应该满铺纸底（iOS 会自己加圆角）');
    assert.match(makeIcons, /icon-512\.png[^\n]*fullBleed: false/, '普通 PWA 图标应该保留圆角');
    // 四张 PNG 都换了：magic 对、尺寸对
    for (const [file, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable.png', 512], ['apple-touch-icon.png', 180]]) {
      const buf = fs.readFileSync(path.join(root, 'src/web/public', file));
      assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${file} 不是 PNG`);
      assert.equal(buf.readUInt32BE(16), size, `${file} 宽不对`);
      assert.equal(buf.readUInt32BE(20), size, `${file} 高不对`);
    }
    // 图标是黑白的：make-icons 里没有任何彩色常量（除注释）
    const code = makeIcons.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const hexes = [...code.matchAll(/#[0-9a-f]{6}/gi)].map((m) => m[0]);
    for (const h of hexes) assert.ok(isGray(h), `make-icons.js 里出现了彩色 ${h}`);
  });

  test('★ 图标描边收细一档（1.8 → 1.6），服务端和客户端一致', () => {
    const layoutIcon = /export function icon\([\s\S]*?\n\}/.exec(layoutRaw)?.[0] || '';
    assert.match(layoutIcon, /stroke-width="1\.6"|stroke-width=\\"1\.6\\"/, '服务端 icon() 描边不是 1.6');
    const appIcon = /function icon\(name, size = 18\)[\s\S]*?\n\}/.exec(appCode)?.[0] || '';
    assert.match(appIcon, /stroke-width="1\.6"/, '客户端 icon() 描边不是 1.6');
  });
});

// ============================================================
// 6. 全站黑白 / 去课程色 / 玻璃规范
// ============================================================

describe('★ 全站黑白与玻璃规范', () => {
  test('★★ 模板与渲染结果里没有课程颜色 / 彩色内联样式；课程表单不再有颜色选择', () => {
    for (const f of ['assignments.js', 'dashboard.js', 'timetable.js', 'courses.js', 'materials.js', 'community.js']) {
      const src = fs.readFileSync(path.join(root, 'src/web/pages', f), 'utf8');
      assert.ok(!/--dot-color|--chip-color|--block-color|--card-color|--next-up-color/.test(src),
        `${f} 里还留着课程颜色的内联变量`);
    }
    assert.ok(!/--dot-color/.test(appCode), 'app.js 里还留着课程颜色变量');
    assert.ok(!/name="color"/.test(appRaw), '课程表单里还有颜色选择框（界面是黑白的，不该再让人挑颜色）');
    const hw = mods.assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    const exams = mods.assignmentsPages.examsPage(pageArgs('exam')).body;
    for (const html of [hw, exams]) {
      assert.ok(!/--dot-color|--block-color|--chip-color|--card-color|--next-up-color/.test(html),
        '渲染出来的页面里还有课程颜色变量');
    }
    // 完成时的粒子：黑白（墨 / 灰 / 象牙白）
    const colors = /const colors = \[([^\]]+)\]/.exec(appCode)?.[1] || '';
    const hexes = [...colors.matchAll(/#[0-9a-f]{6}/gi)].map((m) => m[0]);
    assert.ok(hexes.length >= 4, '找不到完成粒子的配色');
    for (const h of hexes) assert.ok(isGray(h), `完成粒子还有彩色 ${h}`);
  });

  test('★★ 玻璃：面板半透明 + 模糊 + 亮边；有不支持 / 减弱透明的降级；没有整屏彩色光晕', () => {
    for (const sel of ['.card', '.assignment-list', '.stats-bar', '.next-up', '.week-grid-wrap', '.modal', '.auth-card', '.sidebar']) {
      const bodies = bodiesFor(sel).join('\n');
      assert.match(bodies, /backdrop-filter/, `${sel} 缺玻璃模糊`);
    }
    // 玻璃令牌是半透明白 + 模糊
    const glass = lastBodyFor('.card');
    assert.match(glass, /background:\s*var\(--c-glass-bg\)/);
    assert.match(glass, /border:\s*1px solid var\(--c-glass-border\)/);
    assert.match(glass, /box-shadow:[\s\S]*--c-glass-shadow|box-shadow:[\s\S]*inset 0 1px 0/);
    assert.ok(/rgba\(255,\s*255,\s*255,\s*0\.\d+\)/.test(lightTokens['c-glass-bg']), '浅色玻璃是半透明白');
    assert.match(lightTokens['glass-blur'], /blur\(\d+px\)/);
    // 降级
    assert.match(css, /@supports not \(\(backdrop-filter:\s*blur\(1px\)\)/, '缺 backdrop-filter 降级');
    assert.match(css, /prefers-reduced-transparency:\s*reduce/, '缺「减弱透明」降级');
    // 环境光 + 纸纹是中性灰（光晕不能带色）
    for (const theme of [lightTokens]) {
      const amb = theme['c-ambient'];
      assert.match(amb, /radial-gradient/);
      for (const m of amb.matchAll(/#[0-9a-f]{6}|rgba?\([^)]+\)/gi)) {
        const nums = m[0].startsWith('#') ? rgbOf(m[0]) : m[0].replace(/rgba?\(|\)/g, '').split(/[,\s/]+/).map(Number);
        assert.ok(Math.max(...nums.slice(0, 3)) - Math.min(...nums.slice(0, 3)) <= 12, `环境光里混了彩色 ${m[0]}`);
      }
      assert.match(theme['c-grain'], /data:image\/svg\+xml/, '纸纹应该是内联 SVG 噪点');
    }
    // 弹窗遮罩：半透明墨色 + 轻微模糊（苹果那种把底下压暗再虚一点）
    const backdrop = lastBodyFor('.modal-backdrop');
    assert.match(backdrop, /backdrop-filter:\s*blur\(/);
    assert.match(backdrop, /background:\s*color-mix\(in srgb, var\(--c-text\)/);
  });

  test('★★ 大块方、小块圆；玻璃上的文字对比度达标', () => {
    // 大块：2–4px
    assert.equal(lightTokens['radius-lg'], '2px');
    assert.equal(lightTokens['radius-xl'], '4px');
    for (const sel of ['.card', '.assignment-list', '.stats-bar', '.next-up', '.week-grid-wrap']) {
      assert.match(lastBodyFor(sel), /border-radius:\s*(2px|var\(--radius-lg\))/, `${sel} 应该几乎直角`);
    }
    assert.match(lastBodyFor('.modal'), /border-radius:\s*(4px|var\(--radius-xl\))/);
    assert.match(lastBodyFor('.auth-card'), /border-radius:\s*(2px|var\(--radius-lg\))/);
    // 小块：胶囊 / 小圆角
    for (const sel of ['.btn', '.filter-tab', '.chip', '.badge']) {
      assert.match(lastBodyFor(sel), /border-radius:\s*var\(--radius-pill\)/, `${sel} 应该保留圆弧`);
    }
    assert.match(lastBodyFor('.sg-check__box'), /border-radius:\s*6px/);
    assert.match(lastBodyFor('.course-block'), /border-radius:\s*4px/);
    assert.match(lastBodyFor('.modal__close'), /border-radius:\s*10px/);
    // 玻璃上的三级字也要 ≥4.5:1（玻璃叠在纸底上算）
    const glass = 'rgba(255,255,255,0.62)';
    const mix = (fg, bg, a) => rgbOf(fg).map((c, i) => c * a + rgbOf(bg)[i] * (1 - a));
    const toHex = (arr) => `#${arr.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    const glassOverBg = toHex(mix('#ffffff', lightTokens['c-bg'], 0.62));
    for (const t of ['c-text', 'c-text-2', 'c-text-3']) {
      assert.ok(contrast(lightTokens[t], glassOverBg) >= 4.5, `${t} 压在玻璃面上对比度不足`);
    }
  });

  test('★★ 状态与完成：带勾墨字 + 勾选框同帧切换（走逻辑真跑，不是 grep）', () => {
    assert.match(lastBodyFor('.done-mark'), /color:\s*var\(--c-text\)/);
    assert.ok(!/background:/.test(lastBodyFor('.done-mark')), '「已完成」不该做成实底徽标');
    // 勾选框：完成 = 反色实底 + 反色勾（黑白里是墨底纸勾 / 深色下纸底墨勾）
    const done = lastBodyFor('.sg-check__box.is-done');
    assert.match(done, /background:\s*var\(--c-inverse-bg\)/);
    assert.match(done, /color:\s*var\(--c-inverse-fg\)/);
    assert.match(done, /border-color:\s*var\(--c-inverse-bg\)/);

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

    paintCheckBox(box, true);
    assert.equal(box.classList.contains('is-done'), true);
    assert.equal(card.classList.contains('is-done'), true);
    assert.equal(doneBadge.hidden, false, '★ 勾上之后「已完成」文字没有立刻出现');
    assert.equal(urgencyBadge.hidden, true, '★ 勾上之后紧急度徽标还挂着');
    assert.match(box.getAttribute('aria-label'), /标记为未完成/);

    paintCheckBox(box, false);
    assert.equal(doneBadge.hidden, true);
    assert.equal(urgencyBadge.hidden, false);
    assert.equal(box.classList.contains('is-done'), false);
  });
});

// ============================================================
// 7. 动效（沿用：只给弹窗 / 筛选 / 状态反馈）
// ============================================================

describe('★ 动效：只给弹窗、筛选、状态反馈（120–220ms，支持减弱动态）', () => {
  test('★★ 弹窗淡入 + 上移；遮罩淡入；筛选选中态；打勾描边与退场', () => {
    const modalAnim = /animation:\s*modal-in\s+(\d+)ms/.exec(ruleOf('.modal'));
    assert.ok(modalAnim && Number(modalAnim[1]) >= 120 && Number(modalAnim[1]) <= 220);
    const backdropAnim = /animation:\s*modal-backdrop-in\s+(\d+)ms/.exec(ruleOf('.modal-backdrop'));
    assert.ok(backdropAnim && Number(backdropAnim[1]) >= 120 && Number(backdropAnim[1]) <= 220);
    const modalKf = ruleOf('@keyframes modal-in');
    assert.match(modalKf, /opacity:\s*0/);
    assert.match(modalKf, /translateY\(8px\)/);
    assert.ok(!/width:|height:|top:|left:|margin:/.test(modalKf));

    assert.equal(lightTokens['normal'], '180ms');
    assert.match(ruleOf('.filter-tab'), /transition:[\s\S]*background var\(--normal\)/);
    const activeAnim = /animation:\s*filter-pill-in\s+(\d+)ms/.exec(ruleOf('.filter-tab.is-active'));
    assert.ok(activeAnim && Number(activeAnim[1]) >= 120 && Number(activeAnim[1]) <= 220);

    const mark = /transition:\s*stroke-dashoffset\s+(\d+)ms/.exec(ruleOf('.sg-check__mark path'));
    assert.ok(mark && Number(mark[1]) >= 120 && Number(mark[1]) <= 220);
    const leaving = /transition:\s*opacity\s+(\d+)ms/.exec(ruleOf('.assignment.is-leaving'));
    assert.ok(leaving && Number(leaving[1]) >= 120 && Number(leaving[1]) <= 220);
  });

  test('★★ 不拦滚动、不逐条飞入；减弱动态 / 减弱透明都有兜底', () => {
    assert.ok(!/animation-timeline|scroll-timeline|scroll-driven/.test(css));
    assert.ok(!/IntersectionObserver/.test(appCode));
    for (const sel of ['.assignment', '.task', '.card', '.stat', '.timeline__item', '.day-row', '.next-up']) {
      assert.ok(!/animation:/.test(lastBodyFor(sel)), `${sel} 上不该有入场动画`);
    }
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('35 · 减弱动态效果')));
    assert.ok(reduced.length > 0);
    for (const needle of ['.sg-confetti', '.assignment.is-flashing', '.check-confirm.is-positioned', '.sg-check__mark path', '.assignment.is-leaving']) {
      assert.ok(reduced.includes(needle), `减弱动态效果里漏了 ${needle}`);
    }
    assert.match(css, /prefers-reduced-transparency:\s*reduce/);
  });
});
