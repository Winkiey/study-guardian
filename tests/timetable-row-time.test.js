/**
 * 课表左侧时间列：节次下面写的是**时间段**，不是只写开始时间。
 *
 * 原来 `.week-grid__timerange` 里只有 `row.start`（「08:00」）——
 * 一行小字「第1节 / 08:00」看起来像是这一节 08:00 就结束，也看不出它有多长。
 * 现在改成「08:00-08:45」。
 *
 * 这个文件里重点钉两件事：
 *   1. 时间段真的渲染出来了（两节的开始和结束都在）；
 *   2. 左侧那一列够宽、而且不许折行 —— 装不下就会折成两行小字，
 *      反倒又变成「两个时间点」。这两条必须一起守住。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { timetablePage } from '../src/web/pages/timetable.js';
import { DEFAULT_PERIOD_SCHEDULE } from '../src/lib/periods.js';

const root = path.resolve(import.meta.dirname, '..');
const css = fs.readFileSync(path.join(root, 'src/web/public/app.css'), 'utf8');

/** 渲染一页课表（2026-10-05 那一周，周一 08:00-09:35 一门课） */
function render({ periods = DEFAULT_PERIOD_SCHEDULE } = {}) {
  const occurrences = [{
    courseId: 1,
    courseName: '高等数学',
    courseColor: '#3a63e8',
    sessionId: 1,
    week: 5,
    weekday: 1,
    date: '2026-10-05',
    startTime: '08:00',
    endTime: '09:35',
    location: '之远楼301',
    teacher: '张三',
    credits: 4,
  }];
  const page = timetablePage({
    user: { id: 1, username: 'u', display_name: 'u' },
    term: { id: 1, name: '测试学期', start_date: '2026-09-07', week_count: 18 },
    termProgress: null,
    weekStart: '2026-10-05',
    weekEnd: '2026-10-11',
    occurrences,
    courses: [{ id: 1, name: '高等数学', teacher: '张三', credits: 4, color: '#3a63e8' }],
    viewWeek: 5,
    totalWeeks: 18,
    importHint: '',
    periodSchedule: periods,
    hasCustomPeriods: true,
    overrides: null,
    allOverrides: [],
    ovError: '',
  });
  return page.body;
}

describe('★★ 左侧时间列写的是时间段', () => {
  test('★★ 第1节下面写 08:00-08:45，第2节下面写 08:50-09:35', () => {
    const body = render();
    assert.match(body, /week-grid__timerange">08:00-08:45</,
      '第1节那一格下面不是完整的时间段');
    assert.match(body, /week-grid__timerange">08:50-09:35</,
      '第2节那一格下面不是完整的时间段');
  });

  test('★★ 不能退回「只写开始时间」（08:00 后面没有短横线那种）', () => {
    const body = render();
    assert.doesNotMatch(body, /week-grid__timerange">\d{2}:\d{2}</,
      '★ 时间列里还有只有开始时间的写法 —— 那就是改回去了');
  });

  test('★ 节次标签还在（时间段是加在节次下面，不是替换掉节次）', () => {
    const body = render();
    assert.match(body, />\s*第1节\s*<span class="week-grid__timerange">/,
      '「第1节」这个标签被时间段替换掉了');
  });

  test('★ 对不上作息表退回整点分行时，不出现时间段那一行', () => {
    const body = render({ periods: [{ index: 1, start: '08:30', end: '09:15' }] });
    assert.ok(body.includes('时间轴用的是整点'), '退化成整点分行时应该在页面上说明原因');
    assert.ok(!body.includes('week-grid__timerange'),
      '整点分行时左边那一列是整点，不该再带节次的时间段小字');
  });
});

describe('★★ 左侧那一列装得下时间段', () => {
  test('★★ 时间列宽度 >= 76px（「08:00-08:45」11 个等宽字符约 66px + 内边距）', () => {
    const m = /\.week-grid\s*\{[^}]*grid-template-columns:\s*(\d+)px/.exec(css);
    assert.ok(m, '找不到 .week-grid 的列宽定义');
    assert.ok(Number(m[1]) >= 76,
      `列宽只有 ${m[1]}px —— 「08:00-08:45」装不下，会折行或被裁掉`);
  });

  test('★ 时间段那行不许折行（折了就变成两个时间点）', () => {
    const m = /\.week-grid__timerange\s*\{[^}]*\}/.exec(css);
    assert.ok(m, '找不到 .week-grid__timerange 的样式');
    assert.match(m[0], /white-space:\s*nowrap/,
      '允许折行的话「08:00-08:45」会被折成两行，看着像两个时间点');
  });
});
