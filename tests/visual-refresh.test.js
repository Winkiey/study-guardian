/**
 * 视觉重做（2026-12 第二轮）的守卫。
 *
 * 这一轮不是「换主题色 + 圆角 + 阴影」，而是把组件重做了一遍：
 *   1. 考试页先立规矩 ——
 *      · 顶部四张同权统计卡 → 一条统一的统计条：一个白面 + 发丝线分隔，
 *        「待考合计」是唯一的大数字（lead），零值退成三级灰；
 *      · 考试行：**课程名是标题**（「高等数学（上）期末考试」拆成 课程名 + 期末考试），
 *        「12 月 28 日 09:00 · 之远楼 301」是紧挨标题的第一眼主信息，
 *        倒计时 / 形式 / 范围 / 提醒降为次要；「正常」不挂徽标，
 *        彩色徽标只留给临近 / 紧急 / 已过期；
 *      · 一整块连续列表表面 + 行间发丝线，不再是一张张高而空的独立卡片。
 *   2. 作业 / 总览 / 课表沿用同一套规则。
 *   3. 主按钮和「下一节课」hero 共用反色面（浅色近黑、深色反过来），
 *      一页只留一个主色实心按钮；空态里的按钮是次级按钮。
 *   4. 课表：只突出今天的日期表头；课程块的彩底 / 竖线 / 节次胶囊不再三样叠加。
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
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-visual2-'));
process.env.DATA_DIR = DATA_DIR;
delete process.env.ENABLE_COMMUNITY;

const cssRaw = fs.readFileSync(path.join(root, 'src/web/public/app.css'), 'utf8');
const appRaw = fs.readFileSync(path.join(root, 'src/web/public/app.js'), 'utf8');

// 去注释：注释里到处写着「渐变」「阴影」「胶囊」这些词，不去掉会先命中注释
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

// ---- 对比度工具（和 design-tokens 一样：从真实色值算） ----
function rgbOf(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16) / 255);
}
function luminance(hex) {
  const [r, g, b] = rgbOf(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** 相对「现在」的 'YYYY-MM-DD HH:MM' */
function stamp(daysOffset, hm = '23:59') {
  const d = new Date(Date.now() + daysOffset * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

let mods;
let fixtures;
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
  // 考试：一场 2 天后（临近）、一场 12 天后（正常）、一场 3 天前（已过期、不关联课程）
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
  fixtures = { userId: u.id };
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

/** 取页面里的主按钮（btn--primary）数量；隐藏表单模板（弹窗里的「保存」）不算 */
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
// 1. 考试页：先立规矩
// ============================================================

describe('★ 考试页定规矩：统计条 / 列表行 / 主信息', () => {
  test('★★ 统计条：四格共用一个表面 + 发丝线，待考是唯一的大数字，零值退后', () => {
    const body = mods.assignmentsPages.examsPage(pageArgs('exam')).body;
    const bar = /<section class="stats-bar"[\s\S]*?<\/section>/.exec(body)?.[0] || '';
    assert.ok(bar, '考试页没有渲染统计条 .stats-bar');
    // 待考那格是 lead；今天开考 / 已完成 两个 0 带 is-zero；已过期 1 带状态色、不 is-zero
    const pending = statCell(bar, '待考合计');
    assert.equal(pending.value, '3', '待考合计应该是 3 场');
    assert.ok(/\bstat--lead\b/.test(pending.cls), '「待考合计」不是 lead —— 主数字和零值又同权了');
    assert.ok(!/\bis-zero\b/.test(pending.cls), '待考 3 不该被当成零值');
    for (const label of ['今天开考', '已完成']) {
      const cell = statCell(bar, label);
      assert.equal(cell.value, '0');
      assert.ok(/\bis-zero\b/.test(cell.cls), `「${label} 0」没有退后（缺少 is-zero）`);
    }
    const overdue = statCell(bar, '已过期');
    assert.equal(overdue.value, '1');
    assert.ok(/\bstat--danger\b/.test(overdue.cls) && !/\bis-zero\b/.test(overdue.cls),
      '已过期 1 应该上状态色，而不是当零值处理');
    // 样式上：整条是一个表面，格与格之间只有发丝线，单格不再是独立卡片
    const statsBar = ruleOf('.stats-bar');
    assert.match(statsBar, /background:\s*var\(--c-surface\)/);
    assert.match(statsBar, /border:\s*1px solid var\(--c-border\)/);
    assert.match(statsBar, /border-radius:\s*var\(--radius-lg\)/);
    assert.match(statsBar, /grid-auto-flow:\s*column/);
    assert.match(ruleOf('.stat + .stat'), /border-left:\s*1px solid var\(--c-border\)/);
    const stat = ruleOf('.stat');
    assert.ok(!/border:\s*1px/.test(stat), '.stat 自己还带边框 —— 那还是四张独立卡片');
    assert.ok(!/box-shadow/.test(stat), '.stat 不该有阴影');
    assert.ok(!/\.stat-grid\b/.test(css), '旧的 .stat-grid 四张卡布局应该已经拿掉');
    // 零值：三级灰 + 字重降档；主数字明显更大
    assert.match(ruleOf('.stat.is-zero .stat__value'), /color:\s*var\(--c-text-3\)/);
    assert.ok(Number(/font-size:\s*(\d+)px/.exec(ruleOf('.stat--lead .stat__value'))?.[1]) >= 34,
      '待考那个数字没有明显放大（应 ≥ 34px）');
    assert.ok(Number(/font-size:\s*(\d+)px/.exec(ruleOf('.stat__value'))?.[1]) <= 26,
      '普通统计数字太大了 —— 会和主数字抢');
    // 只有非零的状态才给数字上色
    assert.match(ruleOf('.stat--danger:not(.is-zero) .stat__value'), /color:\s*var\(--c-danger\)/);
    assert.match(ruleOf('.stat--warn:not(.is-zero) .stat__value'), /color:\s*var\(--c-warn\)/);
  });

  test('★★ 考试行：课程名当标题，考次跟在后面；「几点开考 · 在哪考」是第一眼主信息', () => {
    const args = pageArgs('exam');
    const body = mods.assignmentsPages.examsPage(args).body;
    const mathExam = args.assignments.find((a) => a.title === '高等数学（上）期末考试');
    const row = rowOf(body, mathExam.id);

    // 标题 = 课程名；考次 = 标题里剩下的部分（不再把课程名念两遍）
    assert.match(row, /<h3 class="assignment__title">高等数学（上）<span class="assignment__title-sub">期末考试<\/span><\/h3>/,
      '标题不是「课程名 + 考次」，或者还在一行里重复课程名');

    // 主信息：日期时间 + 考场，同一条 .assignment__primary 里
    const primary = /<p class="assignment__primary">([\s\S]*?)<\/p>/.exec(row)?.[1] || '';
    assert.ok(primary, '考试行里没有 .assignment__primary —— 开考时间和考场又被塞回小灰字了');
    assert.match(primary, /<span class="assignment__when">(?:\d{4} 年 )?\d{1,2} 月 \d{1,2} 日 09:00<\/span>/, '主信息里没有「M 月 D 日 HH:MM」');
    assert.match(primary, /<span class="assignment__place">[\s\S]*?之远楼 301[\s\S]*?<\/span>/, '主信息里没有考场');
    assert.ok(primary.indexOf('之远楼 301') > primary.indexOf('09:00'), '主信息顺序应是「时间 · 考场」');

    // 次要信息：倒计时、形式、范围 —— 在 .assignment__meta 里，不是主信息
    const meta = /<p class="assignment__meta">([\s\S]*?)<\/p>/.exec(row)?.[1] || '';
    assert.ok(meta, '考试行里没有 .assignment__meta');
    assert.match(meta, /后<\/span>/, '倒计时不在次要信息里');
    assert.match(meta, /闭卷/, '考试形式不在次要信息里');
    assert.match(meta, /范围：第 1–8 章/, '考试范围不在次要信息里');
    assert.ok(!/之远楼 301/.test(meta), '考场同时出现在主信息和次要信息里（重复了）');

    // 提醒是一行小灰字，不是一串胶囊
    const rowNoMeta = row.replace(meta, '');
    assert.match(row, /<span class="reminder-tags"[^>]*>[\s\S]*?提前 7 天 · 提前 1 天 · 当天早上 7 点/,
      '提醒没有写成「提前 7 天 · 提前 1 天 · 当天早上 7 点」这样的一行字');
    assert.ok(!/reminder-tag"/.test(row), '提醒又变回一颗颗胶囊了');
    assert.ok(!/reminder-tag"/.test(rowNoMeta));

    // 高优先级是「小旗 + 文字」，不是彩色徽标
    assert.match(row, /<span class="assignment__flag">[\s\S]*?高优先级<\/span>/, '高优先级没有用小旗标记');
    assert.ok(!/badge--danger">高优先级/.test(row), '高优先级又变回彩色徽标了');
  });

  test('★★ 彩色徽标只留给临近 / 紧急 / 已过期；「正常」不挂徽标', () => {
    const args = pageArgs('exam');
    const body = mods.assignmentsPages.examsPage(args).body;
    const soon = rowOf(body, args.assignments.find((a) => a.title.includes('高等数学')).id);
    const normal = rowOf(body, args.assignments.find((a) => a.title.includes('微观经济学')).id);
    const overdue = rowOf(body, args.assignments.find((a) => a.title.includes('大学英语')).id);

    assert.match(soon, /badge--primary assignment__state" data-urgency-badge>临近</, '临近的考试没有「临近」徽标');
    assert.match(overdue, /badge--danger assignment__state" data-urgency-badge>已过期</, '过期的考试没有「已过期」徽标');
    assert.ok(!/data-urgency-badge/.test(normal), '「正常」的考试还挂着紧急度徽标');
    assert.ok(!/badge--/.test(normal), '「正常」的考试上出现了彩色徽标');
    assert.ok(!/正常/.test(normal), '「正常」两个字不该出现在考试行里');
    // 临近考试没有过期的「已过期」徽标（颜色/文案都别错位）
    assert.ok(!/已过期/.test(soon.split('</article>')[0]), '临近的考试被写上了「已过期」');

    // 样式：徽标是「文字 + 极浅同色底」，没有描边；零值/正常不染色
    const badge = ruleOf('.badge');
    assert.ok(!/box-shadow/.test(badge), '.badge 又套上描边/阴影了');
    for (const tone of ['primary', 'success', 'warn', 'danger']) {
      assert.match(ruleOf(`.badge--${tone}`), new RegExp(`background:\\s*var\\(--c-${tone}-soft\\)`));
    }
  });

  test('★★ 列表是一整块连续表面 + 发丝线：不再是一张张又高又空的独立卡片', () => {
    const body = mods.assignmentsPages.examsPage(pageArgs('exam')).body;
    const rows = (body.match(/<article class="assignment/g) || []).length;
    assert.equal(rows, 3, '考试页应该正好 3 行');
    assert.equal((body.match(/class="assignment-list"/g) || []).length, 1,
      '三场考试应该装在同一个列表表面里，而不是各占一块');
    // 表面：白底 + 发丝线 + 圆角；行：无边框/无圆角/无阴影，只有行间发丝线
    const surface = ruleOf('.assignment-list');
    assert.match(surface, /background:\s*var\(--c-surface\)/);
    assert.match(surface, /border:\s*1px solid var\(--c-border\)/);
    assert.match(surface, /border-radius:\s*var\(--radius-lg\)/);
    const row = ruleOf('.assignment');
    assert.match(row, /border-bottom:\s*1px solid var\(--c-border\)/, '行与行之间没有发丝线');
    assert.ok(!/border:\s*1px solid var\(--c-border\)/.test(row), '行自己还是张卡片（四边都有边框）');
    assert.ok(!/box-shadow/.test(row), '普通列表行不该有阴影');
    assert.ok(/border-radius:\s*0/.test(row), '列表行不该有自己的圆角');
    assert.match(ruleOf('.assignment:last-child'), /border-bottom:\s*0/, '最后一行底部还多一条线');
    // 悬停只换底色，不上浮/不加阴影
    const hover = ruleOf('.assignment:hover');
    assert.ok(!/box-shadow|translateY|transform/.test(hover), '列表行悬停又弹起来了 —— 只有底色变化');
    // 分组带在表面里面（作业页），不是卡片外面的独立标题
    const hwBody = mods.assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.match(hwBody, /<div class="assignment-list" data-hides-done="1">\s*<div class="list-band"/,
      '作业页的分组带没有长在列表表面里面');
    assert.equal((hwBody.match(/class="assignment-list"/g) || []).length, 1, '作业页应该只有一个连续表面');
    assert.equal((hwBody.match(/class="list-band"/g) || []).length, 3, '作业页应该有 3 个分组带（逾期 / 紧急 / 正常）');
    assert.match(ruleOf('.list-band'), /background:\s*var\(--c-surface-2\)/);
    assert.match(ruleOf('.list-band'), /border-bottom:\s*1px solid var\(--c-border\)/);
  });
});

// ============================================================
// 2. 作业页：同一套规则 + 空态次级按钮
// ============================================================

describe('★ 作业页沿用同一套规则', () => {
  test('★★ 作业行：标题是作业名，课程名降到眉眼；截止时间 + 剩余是主信息；无「正常」徽标', () => {
    const args = pageArgs('homework');
    const body = mods.assignmentsPages.assignmentsPage(args).body;
    const overdue = rowOf(body, args.assignments.find((a) => a.title.startsWith('课程论文')).id);
    const normal = rowOf(body, args.assignments.find((a) => a.title.startsWith('读书报告')).id);

    assert.match(overdue, /<h3 class="assignment__title">课程论文提纲（300 字）<\/h3>/, '作业标题不对');
    assert.match(overdue, /<a class="assignment__course" href="\/courses\/\d+">[\s\S]*?高等数学（上）<\/a>/, '课程名没有在眉眼行里');
    const primary = /<p class="assignment__primary">([\s\S]*?)<\/p>/.exec(overdue)?.[1] || '';
    assert.match(primary, /<span class="assignment__when">(?:\d{4} 年 )?\d{1,2} 月 \d{1,2} 日 23:59 截止<\/span>/, '主信息里没有截止时间');
    assert.match(primary, /已过 \d+ (?:分钟|小时|天)/, '过期作业的剩余时间应写成「已过 …」而不是「…前」');
    assert.match(overdue, /badge--danger assignment__state" data-urgency-badge>已过期</, '过期作业没有「已过期」徽标');
    assert.ok(!/data-urgency-badge/.test(normal), '正常作业不该挂紧急度徽标');
    assert.ok(!/badge--/.test(normal), '正常作业上出现了彩色徽标');
    assert.match(overdue, /<span class="assignment__flag">[\s\S]*?高优先级<\/span>/, '高优先级没有用小旗');
    // 提醒一行字
    assert.match(overdue, /reminder-tags[\s\S]*?提前 1 天 · 提前 2 小时/, '提醒没写成一行字');
  });

  test('★★ 作业空态：中间保留「新建作业」，但用次级按钮；主色留给右上角', () => {
    // 造一个什么都没有的新账号看空态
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
    assert.ok(emptyAction, '作业空态里没有操作区');
    assert.match(emptyAction, /class="btn btn--outline"[^>]*data-new-assignment[\s\S]*?<span>新建作业<\/span>/,
      '作业空态里的「新建作业」不是次级按钮（或丢了按钮）');
    assert.ok(!/btn--primary/.test(emptyAction), '空态里又用了主色实心按钮 —— 会和右上角抢');
    // 右上角那个才是主色
    const head = /<header class="page-head[\s\S]*?<\/header>/.exec(hw)?.[0] || '';
    assert.match(head, /class="btn btn--primary" data-new-assignment/, '右上角的「新建作业」不是主色按钮');
    assert.equal(countPrimary(hw), 1, '作业页（空态）应该只有一个主色实心按钮');

    // 考试空态同样：空态次级、右上角主色
    const ex = mods.assignmentsPages.examsPage({ ...emptyArgs, stats: { ...emptyArgs.stats, pendingExams: 0 } }).body;
    const exEmpty = /<div class="empty__action">([\s\S]*?)<\/div>/.exec(ex)?.[1] || '';
    assert.match(exEmpty, /class="btn btn--outline"[^>]*data-new-assignment data-kind="exam"/, '考试空态的「新建考试」不是次级按钮');
    assert.equal(countPrimary(ex), 1, '考试页（空态）应该只有一个主色实心按钮');
  });

  test('★ 有数据时，作业页 / 考试页也都只有一个主色实心按钮', () => {
    assert.equal(countPrimary(mods.assignmentsPages.assignmentsPage(pageArgs('homework')).body), 1,
      '作业页主色实心按钮不止一个');
    assert.equal(countPrimary(mods.assignmentsPages.examsPage(pageArgs('exam')).body), 1,
      '考试页主色实心按钮不止一个');
  });
});

// ============================================================
// 3. 总览：下一节课 > 普通统计数字；反色 hero
// ============================================================

describe('★ 总览：下一节课比普通统计数字更醒目', () => {
  function dashboardHtml() {
    const nextCourse = {
      courseName: '微观经济学', courseColor: '#1f8a70', weekday: 4,
      startTime: '08:00', endTime: '09:35', location: '博学楼 205', date: '2026-12-17',
    };
    return mods.dashboardPage({
      user: { id: userId, username: 'u', display_name: '小满' },
      termProgress: { term: { name: '视觉测试学期', start_date: '2026-09-07' }, week: 15, total: 18, endDate: '2027-01-10' },
      todayCourses: [
        { courseId, courseName: '高等数学（上）', courseColor: '#3a63e8', startTime: '08:00', endTime: '09:35', location: '之远楼 301', teacher: '张明远' },
      ],
      assignments: mods.assignmentsLib.listAssignments(userId, { kind: 'homework' }),
      recentMaterials: [{ id: 1, title: '第 5 章 定积分应用（课件整理）', kindIcon: '📄', course_name: '高等数学（上）', created_at: '2026-12-17 00:00:00' }],
      stats: { pending: 6, overdue: 1, dueToday: 1, done: 0, pendingHomework: 3, pendingExams: 3 },
      nextCourse,
      schedulerOk: true,
      courseCount: 2,
    }).body;
  }

  test('★★ 下一节课是一块反色 hero：24px 课程名 + 22px 倒计时，比普通统计数字更抢眼', () => {
    const html = dashboardHtml();
    const hero = /<a class="next-up"[\s\S]*?<\/a>/.exec(html)?.[0] || '';
    assert.ok(hero, '总览里没有「下一节课」hero');
    assert.match(hero, /next-up__label[\s\S]*?下一节课/, 'hero 里没写「下一节课」');
    assert.match(hero, /<span class="next-up__name">微观经济学<\/span>/, 'hero 里没有课程名');
    assert.match(hero, /周四 08:00–09:35 · 博学楼 205/, 'hero 里没有上课时间/地点');
    assert.match(hero, /class="next-up__when"/, 'hero 里没有倒计时');
    assert.match(hero, /href="\/timetable"/, 'hero 没有指向课表（点了没反应）');

    // 反色面：和主按钮共用 --c-inverse-*；不是白卡片
    const nextUp = ruleOf('.next-up');
    assert.match(nextUp, /background:\s*var\(--c-inverse-bg\)/);
    assert.match(nextUp, /color:\s*var\(--c-inverse-fg\)/);
    assert.match(nextUp, /border-radius:\s*var\(--radius-lg\)/);
    assert.ok(!/box-shadow/.test(nextUp), 'hero 不该有投影（它不是浮层）');
    assert.ok(!/radial-gradient|linear-gradient/.test(nextUp), 'hero 不该加装饰渐变');
    assert.ok(!/\.next-up::before\b|\.next-up::after\b/.test(css), '旧的 next-up 装饰伪元素应该已经拿掉');

    // 字号：课程名 ≥ 22px，倒计时 ≥ 20px；普通统计数字 ≤ 26px
    const nameSize = Number(/font-size:\s*(\d+(?:\.\d+)?)px/.exec(ruleOf('.next-up__name'))?.[1]);
    const whenSize = Number(/font-size:\s*(\d+(?:\.\d+)?)px/.exec(ruleOf('.next-up__when'))?.[1]);
    const statSize = Number(/font-size:\s*(\d+(?:\.\d+)?)px/.exec(ruleOf('.stat__value'))?.[1]);
    assert.ok(nameSize >= 22, `hero 课程名只有 ${nameSize}px`);
    assert.ok(whenSize >= 20, `hero 倒计时只有 ${whenSize}px`);
    assert.ok(statSize <= 26, `普通统计数字 ${statSize}px 太大了，会和 hero 抢`);

    // hero 是页面上唯一的大反色块，且排在统计条之后、两栏之前
    assert.equal((html.match(/class="next-up"/g) || []).length, 1, 'hero 应该只有一块');
    const barAt = html.indexOf('stats-bar');
    const heroAt = html.indexOf('class="next-up"');
    const gridAt = html.indexOf('class="grid grid--2"');
    assert.ok(barAt > -1 && heroAt > barAt && gridAt > heroAt, '模块顺序变了（统计条 → 下一节课 → 两栏）');
  });

  test('★★ 总览统计条：三格共用一条，「待办」是主数字，零值退后；保留三格 + 两栏布局', () => {
    const html = dashboardHtml();
    const bar = /<section class="stats-bar stats-bar--3"[\s\S]*?<\/section>/.exec(html)?.[0] || '';
    assert.ok(bar, '总览的统计条不是三格共用的 .stats-bar--3');
    const pending = statCell(bar, '待办');
    assert.equal(pending.value, '6');
    assert.ok(/\bstat--lead\b/.test(pending.cls), '「待办」不是主数字');
    const done = statCell(bar, '已完成作业');
    assert.equal(done.value, '0');
    assert.ok(/\bis-zero\b/.test(done.cls), '已完成 0 没有退后');
    assert.match(bar, /<a class="stat[^"]*" href="\/assignments">/, '统计条里的「待办」丢了链接');
    assert.ok(html.includes('class="grid grid--2"'), '两栏布局没了');
    // 手机把三格压成一行三格；四格（作业/考试）仍然 2×2
    assert.match(ruleOf('.stats-bar--3', { last: true }), /grid-template-columns:\s*repeat\(3/);
    assert.match(ruleOf('.stats-bar', { last: true }), /grid-template-columns:\s*1fr 1fr/);
  });

  test('★ 反色面（主按钮 + hero）在两套主题下都够读', () => {
    // 浅色：近黑底 + 反白字
    assert.equal(lightTokens['c-inverse-bg'], '#1d1d1f');
    assert.ok(contrast(lightTokens['c-inverse-fg'], lightTokens['c-inverse-bg']) >= 12,
      '浅色 hero 主文字对比度不够');
    assert.ok(contrast(lightTokens['c-inverse-muted'], lightTokens['c-inverse-bg']) >= 4.5,
      '浅色 hero 次要文字对比度不够（< 4.5）');
    // 深色：反转成浅底深字；两份深色定义必须一致
    const darkBgs = [...css.matchAll(/--c-inverse-bg:\s*(#[0-9a-f]{6})/g)].map((m) => m[1]);
    assert.equal(darkBgs.length, 3, '反色令牌应该在浅色 + 两份深色里各定义一次');
    assert.equal(darkBgs[1], darkBgs[2], '两份深色里的反色令牌不一致');
    const darkFg = [...css.matchAll(/--c-inverse-fg:\s*(#[0-9a-f]{6})/g)].map((m) => m[1])[1];
    const darkMuted = [...css.matchAll(/--c-inverse-muted:\s*(#[0-9a-f]{6})/g)].map((m) => m[1])[1];
    assert.ok(contrast(darkFg, darkBgs[1]) >= 12, '深色 hero 主文字对比度不够');
    assert.ok(contrast(darkMuted, darkBgs[1]) >= 4.5, '深色 hero 次要文字对比度不够（< 4.5）');

    // 主按钮用反色令牌（墨色胶囊），不再是蓝紫实心
    assert.match(ruleOf('.btn--primary'), /background:\s*var\(--c-inverse-bg\)/);
    assert.match(ruleOf('.btn--primary'), /color:\s*var\(--c-inverse-fg\)/);
    assert.ok(!/var\(--c-primary-solid\)/.test(ruleOf('.btn--primary')), '主按钮又用回蓝紫实心了');
    assert.match(ruleOf('.btn--outline'), /background:\s*var\(--c-surface\)/);
  });
});

// ============================================================
// 4. 课表：只突出今天表头；课程块不再三样叠加
// ============================================================

describe('★ 课表：只突出今天的日期表头；课程块减叠加', () => {
  function timetableHtml() {
    const today = '2026-12-17';
    const occurrences = [
      { courseId, courseName: '高等数学（上）', courseColor: '#3a63e8', sessionId: 1, week: 15, weekday: 4, date: today, startTime: '08:00', endTime: '09:35', location: '之远楼 301', teacher: '张明远', credits: 5 },
      { courseId: otherCourseId, courseName: '微观经济学', courseColor: '#1f8a70', sessionId: 2, week: 15, weekday: 5, date: '2026-12-18', startTime: '09:55', endTime: '11:30', location: '博学楼 205', teacher: '李思齐', credits: 3 },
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

  test('★★ 只有今天那一列的表头被强调；今天那列的背景格子不再铺色', () => {
    const html = timetableHtml();
    const todays = html.match(/week-grid__head is-today/g) || [];
    assert.equal(todays.length, 1, '表头里应该正好有一个「今天」');
    assert.match(html, /week-grid__head is-today"[\s\S]{0,160}?week-grid__weekday">周四[\s\S]{0,80}?week-grid__date">17</,
      '今天那列的表头没标对');
    const head = ruleOf('.week-grid__head.is-today');
    assert.match(head, /background:\s*var\(--c-primary-soft\)/);
    assert.match(head, /box-shadow:\s*inset 0 2px 0 var\(--c-primary\)/);
    assert.match(ruleOf('.week-grid__head.is-today .week-grid__date'), /color:\s*var\(--c-primary\)/);
    // 今天那列的背景格子不铺色（只让表头突出）
    const cellToday = ruleOf('.week-grid__cell.is-today');
    assert.match(cellToday, /background:\s*transparent/,
      '今天那一列还在铺底色 —— 这一版只让表头提示「今天」');
    // 其他表头不被染色
    assert.ok(!/\.week-grid__head:not\(\.is-today\)[\s\S]{0,60}--c-primary/.test(css));
  });

  test('★★ 课程块：彩底 + 竖线保留，节次胶囊拿掉（不三样叠加）；悬停不上浮', () => {
    const html = timetableHtml();
    assert.ok(html.includes('course-block'), '课表里没有课程块');
    assert.ok(!html.includes('course-block__range'), '节次胶囊（course-block__range）还在渲染 —— 三样叠一起了');
    assert.ok(!/\.course-block__range\s*\{/.test(css), 'course-block__range 的胶囊样式还留着');
    const block = ruleOf('.course-block');
    assert.match(block, /border-left:\s*3px solid var\(--block-color/);   // 竖线
    assert.match(block, /background:\s*color-mix\(in srgb, var\(--block-color/, ''); // 彩底
    assert.match(block, /border-radius:\s*7px/);
    assert.ok(!/box-shadow/.test(block), '普通课程块不该有阴影');
    const hover = ruleOf('.course-block:hover');
    assert.ok(!/translateY|transform|box-shadow/.test(hover), '课程块悬停又上浮/加阴影了');
    assert.match(hover, /background:\s*color-mix/, '悬停应该只加深一点底色');
    // 节次仍然可以从悬浮提示里看到（信息没丢）
    assert.match(html, /title="[^"]*第\s*\d+[-–]\d+\s*节/, '节次信息从提示里也丢了');
  });
});

// ============================================================
// 5. 设计规范：色彩 / 阴影 / 圆角 / 焦点 / 动效
// ============================================================

describe('★ 设计规范：近白浅灰、发丝线、克制动效', () => {
  test('★★ 底色是近白浅灰、正文中性深灰；无装饰渐变；没有大毛玻璃', () => {
    const bg = rgbOf(lightTokens['c-bg']).map((c) => Math.round(c * 255));
    const text = rgbOf(lightTokens['c-text']).map((c) => Math.round(c * 255));
    assert.ok(Math.min(...bg) >= 0xe8, `--c-bg=${lightTokens['c-bg']} 太深`);
    assert.ok(Math.max(...bg) - Math.min(...bg) <= 8, '--c-bg 偏色');
    assert.ok(Math.max(...text) < 0x60, '--c-text 不是深色正文');
    assert.equal((css.match(/radial-gradient/g) || []).length, 0, '又出现径向渐变了');
    // 线性渐变只允许一条：「正在上课」进度条里那道缓缓扫过的高光（表示还在走）
    assert.equal((css.match(/linear-gradient\(/g) || []).length, 1,
      '线性渐变换多了 —— 全站只留「正在上课」进度条那一处高光');
    assert.match(ruleOf('.now-class__sheen'), /linear-gradient\(/);
    assert.ok(!/\.modal-backdrop\s*\{[^}]*backdrop-filter/.test(css), '弹窗遮罩又加回毛玻璃了');
    assert.match(ruleOf('.modal-backdrop'), /background:\s*var\(--c-overlay\)/);
  });

  test('★★ 阴影只留给浮层：卡片 / 列表 / 统计条 / hero / 课程块都不投影', () => {
    for (const sel of ['.card', '.stat', '.assignment', '.assignment-list', '.next-up', '.course-block', '.now-class', '.week-grid-wrap', '.planner']) {
      if (sel === '.planner') continue;
      assert.ok(!/box-shadow/.test(ruleOf(sel)), `${sel} 还带着阴影 —— 投影只留给真正浮在页面上的东西`);
    }
    for (const sel of ['.modal', '.check-confirm', '.toast']) {
      assert.match(ruleOf(sel), /box-shadow:\s*var\(--shadow-lg\)/, `${sel} 是浮层，应该用 --shadow-lg`);
    }
    // 卡片 / 列表是 16px 圆角，弹窗 20px
    assert.match(ruleOf('.card'), /border-radius:\s*var\(--radius-lg\)/);
    assert.match(ruleOf('.assignment-list'), /border-radius:\s*var\(--radius-lg\)/);
    assert.match(ruleOf('.modal'), /border-radius:\s*var\(--radius-xl\)/);
    assert.equal(lightTokens['radius'], '12px');
    assert.equal(lightTokens['radius-lg'], '16px');
    assert.equal(lightTokens['radius-xl'], '20px');
    assert.equal(lightTokens['radius-pill'], '999px');
  });

  test('★ 圆角两套语言 + 焦点环统一', () => {
    for (const sel of ['.btn', '.btn--sm', '.filter-tab', '.chip', '.badge', '.search__input']) {
      assert.match(ruleOf(sel), /border-radius:\s*var\(--radius-pill\)/, `${sel} 应该是胶囊圆角`);
    }
    assert.match(ruleOf('.input'), /border-radius:\s*var\(--radius-sm\)/, '输入框应该是 10px 圆角');
    const global = ruleOf(':focus-visible');
    assert.match(global, /outline:\s*2px solid var\(--c-primary\)/);
    assert.match(global, /outline-offset:\s*2px/);
    for (const sel of ['.btn:focus-visible', '.filter-tab:focus-visible', '.modal__close:focus-visible', '.link:focus-visible']) {
      assert.match(ruleOf(sel), /outline:\s*2px solid var\(--c-primary\)/, `${sel} 的焦点环要和其他控件一致`);
    }
    assert.match(ruleOf('.input:focus'), /0 0 0 1px var\(--c-primary\)/);
    assert.match(ruleOf('.search__input:focus'), /0 0 0 1px var\(--c-primary\)/);
  });

  test('★★ 动效只给弹窗、筛选、状态反馈（120–220ms、只动 opacity/transform）', () => {
    // 弹窗
    const modalAnim = /animation:\s*modal-in\s+(\d+)ms/.exec(ruleOf('.modal'));
    assert.ok(modalAnim && Number(modalAnim[1]) >= 120 && Number(modalAnim[1]) <= 220, '弹窗入场时长不在 120–220ms');
    const backdropAnim = /animation:\s*modal-backdrop-in\s+(\d+)ms/.exec(ruleOf('.modal-backdrop'));
    assert.ok(backdropAnim && Number(backdropAnim[1]) >= 120 && Number(backdropAnim[1]) <= 220, '遮罩淡入时长不在 120–220ms');
    const modalKf = ruleOf('@keyframes modal-in');
    assert.match(modalKf, /opacity:\s*0/);
    assert.match(modalKf, /translateY\(8px\)/);
    assert.ok(!/width:|height:|top:|left:|margin:/.test(modalKf), '弹窗入场只许动 opacity / transform');

    // 筛选
    const tab = ruleOf('.filter-tab');
    assert.match(tab, /transition:[\s\S]*background var\(--normal\)/);
    assert.match(tab, /transition:[\s\S]*color var\(--normal\)/);
    assert.equal(lightTokens['normal'], '180ms');
    const activeAnim = /animation:\s*filter-pill-in\s+(\d+)ms/.exec(ruleOf('.filter-tab.is-active'));
    assert.ok(activeAnim && Number(activeAnim[1]) >= 120 && Number(activeAnim[1]) <= 220, '筛选选中动画时长不在 120–220ms');
    const pillKf = ruleOf('@keyframes filter-pill-in');
    assert.match(pillKf, /opacity:/);
    assert.match(pillKf, /transform:/);
    assert.ok(!/width:|height:/.test(pillKf));

    // 状态反馈：勾的描边 180ms、退场 200ms
    const mark = /transition:\s*stroke-dashoffset\s+(\d+)ms/.exec(ruleOf('.sg-check__mark path'));
    assert.ok(mark && Number(mark[1]) >= 120 && Number(mark[1]) <= 220, '打勾描边时长不在 120–220ms');
    const leaving = /transition:\s*opacity\s+(\d+)ms/.exec(ruleOf('.assignment.is-leaving'));
    assert.ok(leaving && Number(leaving[1]) >= 120 && Number(leaving[1]) <= 220, '退场时长不在 120–220ms');
  });

  test('★★ 不拦滚动、不逐条飞入；列表行/卡片没有入场动画；减弱动态效果有兜底', () => {
    assert.ok(!/animation-timeline|scroll-timeline|scroll-driven/.test(css), '不要做滚动驱动的动画');
    assert.ok(!/IntersectionObserver/.test(appCode), '不要用 IntersectionObserver 做逐条入场');
    for (const sel of ['.assignment', '.task', '.card', '.stat', '.timeline__item', '.day-row', '.next-up']) {
      assert.ok(!/animation:/.test(ruleOf(sel)), `${sel} 上不该有入场动画（列表要能立刻看到、立刻点）`);
    }
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('35 · 减弱动态效果')));
    assert.ok(reduced.length > 0, '找不到「减弱动态效果」那一节');
    for (const needle of ['.sg-confetti', '.assignment.is-flashing', '.check-confirm.is-positioned', '.sg-check__mark path', '.assignment.is-leaving']) {
      assert.ok(reduced.includes(needle), `减弱动态效果里漏了 ${needle}`);
    }
  });

  test('★★ 完成状态：带勾的「已完成」文字 + 勾选框同帧切换（走逻辑真跑，不是 grep）', () => {
    // 样式：已完成不是彩色胶囊，是带勾的绿色文字
    assert.match(ruleOf('.done-mark'), /color:\s*var\(--c-success\)/);
    assert.ok(!/background:/.test(ruleOf('.done-mark')), '「已完成」不该做成彩色底徽标（彩色徽标只留给临近/异常）');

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
    assert.equal(box.classList.contains('is-done'), true, '勾选框没变成已完成');
    assert.equal(card.classList.contains('is-done'), true, '列表行没变成完成态');
    assert.equal(doneBadge.hidden, false, '★ 勾上之后「已完成」文字没有立刻出现');
    assert.equal(urgencyBadge.hidden, true, '★ 勾上之后紧急度徽标还挂着（完成的事不该标「已过期/紧急/临近」）');
    assert.match(box.getAttribute('aria-label'), /标记为未完成/);

    paintCheckBox(box, false);
    assert.equal(doneBadge.hidden, true, '取消完成之后「已完成」文字应该收起来');
    assert.equal(urgencyBadge.hidden, false, '取消完成之后紧急度徽标应该回来');
    assert.equal(box.classList.contains('is-done'), false);
  });
});
