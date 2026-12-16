/**
 * 作业 / 考试分开 + 删掉状态·进度·得分 + 社区默认下线。
 *
 * 这三件事都是用户 2026-12 提的：
 *   · 作业和考试不放在一页 —— 现在 /assignments 只有作业、/exams 只有考试；
 *   · 作业和考试里的「状态、进度、得分」没必要 —— 卡片上不显示、表单里也不让填；
 *   · 校友社区暂时下线（导航入口、社区页面、公开资料入口都没了），代码保留，
 *     以后在 .env 里设 ENABLE_COMMUNITY=1 就回来。
 *
 * 这个文件里**不设置 ENABLE_COMMUNITY** —— 测的就是默认关着的行为。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-exams-test-'));
process.env.DATA_DIR = DATA_DIR;
delete process.env.ENABLE_COMMUNITY;

let db;
let auth;
let courses;
let assignmentsLib;
let assignmentsPages;
let layout;
let community;
let config;

let userId;
let termId;

before(async () => {
  db = await import('../src/db/index.js');
  auth = await import('../src/lib/auth.js');
  courses = await import('../src/lib/courses.js');
  assignmentsLib = await import('../src/lib/assignments.js');
  assignmentsPages = await import('../src/web/pages/assignments.js');
  layout = await import('../src/web/layout.js');
  community = await import('../src/lib/community.js');
  config = (await import('../src/config.js')).default;
  db.getDb();
});

after(() => {
  db?.closeDb?.();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

/**
 * 相对「现在」生成一个时间戳（'YYYY-MM-DD HH:MM'）。
 *
 * 以前这里写的是 2027-01-01 这种固定日期：测试跑到那天之后，
 * 作业会悄悄变成「已过期」，紧急度徽标的断言就跟着时灵时不灵。
 * 现在统一按「现在 + N 天」算 —— 页面上的「临近 / 紧急 / 正常」是真实算出来的。
 */
function futureStamp(days, hm = '23:59') {
  const d = new Date(Date.now() + days * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

/** 建一个账号 + 一门课 + 两条作业 + 一场考试 */
function seed() {
  const username = `ex${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const u = auth.createUser({ username, password: 'test123456' });
  const tid = courses.createTerm(u.id, {
    name: '拆分测试学期', startDate: '2026-09-07', weekCount: 18, isActive: true,
  });
  const cid = courses.createCourse(u.id, { name: '拆分测试课', termId: tid });
  // 两条作业都在 3 天内截止（临近）—— 这样它们有彩色徽标可查，也不受测试日期影响
  assignmentsLib.createAssignment(u.id, { title: '拆分测试作业一', dueAt: futureStamp(3), courseId: cid });
  assignmentsLib.createAssignment(u.id, { title: '拆分测试作业二', dueAt: futureStamp(2), courseId: cid });
  assignmentsLib.createAssignment(u.id, {
    title: '拆分测试考试一', kind: 'exam', dueAt: futureStamp(10, '09:00'), courseId: cid,
    location: '之远楼 301', examFormat: '闭卷', examScope: '第 1-8 章',
  });
  return { userId: u.id, termId: tid, courseId: cid };
}

describe('★★ 作业和考试分开：数据层', () => {
  before(() => {
    ({ userId, termId } = seed());
  });

  test('★ kind=homework 只列作业（考试不在里面）', () => {
    const list = assignmentsLib.listAssignments(userId, { kind: 'homework' });
    assert.deepEqual(
      list.map((a) => a.title).sort(),
      ['拆分测试作业一', '拆分测试作业二'],
      '作业列表里混进了考试（或者漏了作业）',
    );
  });

  test('★ kind=exam 只列考试（作业不在里面）', () => {
    const list = assignmentsLib.listAssignments(userId, { kind: 'exam' });
    assert.deepEqual(list.map((a) => a.title), ['拆分测试考试一']);
  });

  test('★★ 两边的待办数各算各的（考试不算进作业的「待办合计」）', () => {
    const all = assignmentsLib.assignmentStats(userId);
    const hw = assignmentsLib.assignmentStats(userId, 'homework');
    const exam = assignmentsLib.assignmentStats(userId, 'exam');
    assert.equal(all.pending, 3, '不传 kind 时应该是全部');
    assert.equal(hw.pending, 2, '作业的待办应该是 2 条');
    assert.equal(exam.pending, 1, '考试的待考应该是 1 场');
    assert.equal(hw.pending + exam.pending, all.pending,
      '两个拆开的数加起来不等于总数 —— 那这两个数就是错的');
  });
});

describe('★★ 页面：作业页只有作业、考试页只有考试', () => {
  /** 渲染用的参数（作业页/考试页共用一个形状） */
  function pageArgs(kind, { status = '', includeDone = false } = {}) {
    const list = assignmentsLib.listAssignments(userId, {
      kind,
      status: status === 'done' ? 'done' : undefined,
      includeDone,
    });
    return {
      user: { id: userId, username: 'u', display_name: 'u' },
      assignments: list,
      grouped: assignmentsLib.groupByUrgency(list),
      courses: courses.listCourses(userId),
      stats: assignmentsLib.assignmentStats(userId, kind),
      filters: { status, courseId: '', highlightId: '' },
      channels: [],
      defaultOffsets: '1440,120',
      highlightId: '',
    };
  }

  test('★★ 作业页里没有考试卡片', () => {
    const body = assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.ok(body.includes('拆分测试作业一'), '作业页里应该能看到作业');
    assert.ok(!body.includes('拆分测试考试一'), '★ 作业页里混进了考试');
  });

  test('★★ 考试页里有考试、没有作业', () => {
    const body = assignmentsPages.examsPage(pageArgs('exam')).body;
    assert.ok(body.includes('拆分测试考试一'), '考试页里应该有考试');
    assert.ok(!body.includes('拆分测试作业一'), '★ 考试页里混进了作业');
    assert.ok(body.includes('开考'), '考试的时间点应该说「开考」而不是「截止」');
    assert.ok(body.includes('之远楼 301'), '考场要直接写在卡片上');
  });

  test('★ 考试页的「新建考试」按钮带 data-kind=exam（作业页那个不带）', () => {
    const examBody = assignmentsPages.examsPage(pageArgs('exam')).body;
    const hwBody = assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.ok(/data-new-assignment data-kind="exam"/.test(examBody),
      '考试页的新建按钮没标 data-kind=exam —— 弹出来的表单会默认建成作业');
    assert.ok(!/data-new-assignment data-kind="exam"/.test(hwBody),
      '作业页的新建按钮不该标成 exam');
  });

  test('★★ 两张页面都不再显示「状态 / 进度 / 得分」', () => {
    // 注：「状态、进度、得分」是用户点名要删的**手动字段**（进行中/进度%/得分）。
    //     完成与否仍然有一个明确的**文字**表达（「已完成」徽标，见下一条）——
    //     那反映的是勾选框，不是让用户手填的状态。
    for (const [name, body] of [
      ['作业页', assignmentsPages.assignmentsPage(pageArgs('homework')).body],
      ['考试页', assignmentsPages.examsPage(pageArgs('exam')).body],
    ]) {
      assert.ok(!/name="status"/.test(body), `${name}的表单里还有「状态」输入框`);
      assert.ok(!/name="progress"/.test(body), `${name}的表单里还有「进度」输入框`);
      assert.ok(!/name="score"/.test(body), `${name}的表单里还有「得分」输入框`);
      assert.ok(!body.includes('class="progress progress--sm"'), `${name}上还有进度条`);
      assert.ok(!body.includes('得分 '), `${name}上还写着得分`);
      assert.ok(!/badge--primary">进行中/.test(body), `${name}上还有「进行中」徽标`);
    }
  });

  test('★★ 完成状态用文字表达（不只靠划线和变灰），而且徽标是「先渲染、靠 hidden 切换」', () => {
    // 待办视图：列表行里已经带了一个隐藏的「已完成」标记 —— 勾选完成时
    // app.js 的 paintCheckBox 把它亮出来（同一帧），不用等刷新。
    const pending = assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.match(pending, /data-done-badge hidden>已完成/,
      '待办行里没有隐藏的「已完成」文字 —— 勾选后状态文字没法即时出现');
    assert.ok(!/data-done-badge>已完成/.test(pending), '待办行不该把「已完成」露出来');

    // 造一条已完成的作业（1 天后截止 → 本来会是「紧急」），看「全部」视图里的样子
    const doneId = assignmentsLib.createAssignment(userId, {
      title: '拆分测试已完成作业', dueAt: futureStamp(1), status: 'done',
    });
    const all = assignmentsPages.assignmentsPage(pageArgs('homework', { status: 'all', includeDone: true })).body;
    const card = (all.match(new RegExp(`<article[^>]*data-assignment="${doneId}"[\\s\\S]*?</article>`)) || [''])[0];
    assert.ok(card, '（前提）「全部」视图里找得到那张已完成的卡片');
    assert.match(card, /data-done-badge>已完成/, '已完成的行上必须有「已完成」三个字');
    assert.ok(!/data-done-badge hidden/.test(card), '已完成的行上文字不该是隐藏的');
    assert.match(card, /data-urgency-badge hidden/,
      '已完成之后不该再显示「已过期/紧急」这类紧急度徽标（那是给没做完的事看的）');
    // 待办行相反：紧急度可见、已完成隐藏
    const pendingCard = (pending.match(/<article[^>]*data-assignment="\d+"[\s\S]*?<\/article>/) || [''])[0];
    assert.ok(pendingCard, '（前提）待办视图里找得到列表行');
    assert.match(pendingCard, /data-urgency-badge>/, '临近的待办行应该显示紧急度徽标');
  });

  test('★★ 「正常」不挂徽标（彩色徽标只留给临近 / 紧急 / 已过期）', () => {
    // 考试在 10 天后 → 紧急度是「正常」：行上不该出现任何紧急度徽标，
    // 也不该出现「正常」三个字（每场考试都顶一个「正常」只是噪音）。
    const examBody = assignmentsPages.examsPage(pageArgs('exam')).body;
    const examRow = (examBody.match(/<article[^>]*data-assignment="\d+"[\s\S]*?<\/article>/) || [''])[0];
    assert.ok(examRow, '（前提）考试页里找得到列表行');
    assert.ok(!/data-urgency-badge/.test(examRow), '「正常」的考试不该挂紧急度徽标');
    assert.ok(!/badge--/.test(examRow), '这场考试没有临近/异常，不该出现彩色徽标');
    // 对照：临近的作业行上有「临近」徽标
    const hwBody = assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.match(hwBody, /badge--primary assignment__state" data-urgency-badge>临近</,
      '临近的作业行应该带「临近」徽标');
  });

  test('★ 考试提醒标签写「当天早上 7 点」，而不是把 morning 记号当成非法分钟数显示成「不提醒」', () => {
    const body = assignmentsPages.examsPage(pageArgs('exam')).body;
    assert.ok(body.includes('当天早上 7 点'), '考试卡片的提醒标签里丢了「当天早上 7 点」');
    assert.ok(!body.includes('不提醒'), 'morning 记号被显示成了「不提醒」—— 意思正好说反');
  });

  test('★ 打勾完成还在（剩下的"状态"就是卡片左边那个勾选框）', () => {
    const body = assignmentsPages.assignmentsPage(pageArgs('homework')).body;
    assert.ok(body.includes('data-toggle-assignment'), '勾选框没了 —— 那作业就没法标记完成了');
  });
});

describe('★★ 社区默认下线（ENABLE_COMMUNITY 没设 = 关）', () => {
  test('★★ 配置默认是关的', () => {
    assert.equal(config.enableCommunity, false, '★ 默认值被改成了开 —— 下线就白下了');
  });

  test('★★ 导航里没有「社区」、有「考试」（和「作业」并排）', () => {
    const keys = layout.NAV_ITEMS.map((i) => i.key);
    assert.ok(!keys.includes('community'), `导航里还有社区：${keys.join(', ')}`);
    assert.ok(keys.includes('exams') && keys.includes('assignments'),
      `导航里缺作业或考试：${keys.join(', ')}`);
    const exams = layout.NAV_ITEMS.find((i) => i.key === 'exams');
    assert.equal(exams.href, '/exams');
  });

  test('★★ 社区关着时，别人的资料一律看不到（哪怕库里还标着 published=1）', () => {
    // ⚠️ 两个人必须**同校且学校已验证** —— 否则 sameSchool 自己就会返回 false，
    //    这条断言就测不出「是开关关的」还是「本来就不是同校」。
    const SCHOOL = '东北财经大学';
    const a = auth.createUser({
      username: `ca${Date.now().toString(36)}`, password: 'test123456', school: SCHOOL,
    });
    const b = auth.createUser({
      username: `cb${Date.now().toString(36)}`, password: 'test123456', school: SCHOOL,
    });
    assert.equal(community.sameSchool(SCHOOL, SCHOOL), true,
      '（前提）同校判断本身应该是能通过的 —— 否则下面两条测的是别的东西');
    assert.equal(community.canViewMaterial(a.id, b.id, { published: 1 }), false,
      '★ 社区关着，同校同学的公开资料却还能看 —— 等于没下线');
    assert.equal(community.canViewAvatar(a.id, b.id), false,
      '★ 社区关着，同校同学的头像还能看到');
    // 自己的永远能看（下线不等于把自己锁在外面）
    assert.equal(community.canViewMaterial(a.id, a.id, { published: 0 }), true);
    assert.equal(community.canViewAvatar(a.id, a.id), true);
  });
});
