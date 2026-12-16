/**
 * 作业页（/assignments）与考试页（/exams）。
 *
 * 2026-12 视觉重做后，这两页共用同一套「列表表面」语言：
 *   · 统计条（statsBar）：四个数字共用一个白面 + 三条发丝线；待办/待考最大，
 *     零值退成三级灰 —— 不再是一排同权的小卡；
 *   · 列表：一整块连续表面（.assignment-list），行与行之间只有 1px 发丝线，
 *     不再是一张张又高又空的独立卡片；分组标题变成表面里的窄带（.list-band）；
 *   · 每行的信息顺序（作业 / 考试各一套，但层级规则相同）：
 *       1. 标题：作业是作业名；**考试是课程名**（「高等数学（上）期末考试」
 *          拆成 高等数学（上） + 期末考试，不在标题里把课程名念两遍）；
 *       2. 第一眼主信息（.assignment__primary）：考试是「12 月 28 日 09:00 · 之远楼 301」，
 *          作业是「12 月 17 日 23:59 截止 · 22 小时 49 分后」—— 字号和标题同档、正文色；
 *       3. 次要信息（.assignment__meta）：倒计时、形式、范围；提醒是一行小灰字；
 *       4. 状态：彩色徽标只留给「已过期 / 紧急 / 临近」；「正常」不挂徽标；
 *          「已完成」是带勾的绿色文字，靠 hidden 和勾选框同帧切换。
 *
 * 交互、接口、分组规则、勾选流程都没动；`data-*` 钩子与按钮文案保持原样。
 */

import { escapeHtml } from '../../lib/http.js';
import {
  icon, pageHeader, card, emptyState, assignmentCheck, statsBar,
} from '../layout.js';
import { humanizeOffset, formatShortDateTime } from '../../lib/datetime.js';
import { URGENCY_LABELS, STATUS_LABELS } from '../../lib/assignments.js';
import { channelCatalog } from '../../lib/notify/index.js';

/**
 * 分组标题按「离 DDL 多远」的事实来写，不用评价性说法。
 *
 * 这一组原先是「稍后截止」——但它的范围是 3 天以上、上不封顶，
 * 三周后的作业被叫「稍后」是在淡化它，容易让人以为还有的是时间。
 * 现在跟上面两组一样，直接把分档边界说出来。
 *
 * 这里写的数字必须和 datetime.js 的 urgencyOf 一致（24 小时 / 3 天）。
 * 导出是为了让测试能拿它跟 urgencyOf 的实际行为对照 —— 改了一边没改另一边的话，
 * 页面就会挂着一个和事实不符的标题，而这种错没人会主动发现。
 */
export const GROUP_META = [
  { key: 'overdue', title: '已过期', tone: 'danger', hint: '这些作业已经过了截止时间，尽快补交' },
  { key: 'urgent', title: '24 小时内截止', tone: 'warn', hint: '最需要优先处理' },
  { key: 'soon', title: '3 天内截止', tone: 'primary', hint: '' },
  { key: 'normal', title: '3 天以后截止', tone: 'neutral', hint: '' },
  { key: 'none', title: '没有截止时间', tone: 'neutral', hint: '建议补上 DDL，这样才能自动提醒你' },
];

export function assignmentsPage({
  user,
  assignments,
  grouped,
  courses,
  stats,
  filters,
  channels,
  defaultOffsets,
  highlightId,
}) {
  const activeCount = assignments.filter((a) => a.status !== 'done').length;

  // 这一页只有**作业** —— 考试搬到了独立页面 /exams（见文件末尾的 examsPage）。
  // 「待办」视图里完成的作业会从列表消失。告诉前端这件事，
  // 它才知道打勾之后该把整行做退场动画，而不是让它原地变灰。
  // 让服务端说了算，比前端去猜当前是哪个筛选页可靠。
  const hidesDone = filters.status !== 'done' && filters.status !== 'all';

  const bands = GROUP_META.map((meta) => {
    const list = grouped[meta.key] || [];
    if (!list.length) return '';
    return `<div class="list-band" id="group-${meta.key}">
      <h2 class="list-band__title">${escapeHtml(meta.title)}</h2>
      <span class="list-band__count">${list.length}</span>
      ${meta.hint ? `<span class="list-band__hint">${escapeHtml(meta.hint)}</span>` : ''}
    </div>
    ${list.map((a) => assignmentCard(a, highlightId)).join('')}`;
  }).join('');

  const isEmpty = !bands;
  const emptyCopy = filters.status === 'overdue'
    ? {
      title: '没有逾期的作业',
      description: '很好，手上的作业都还没到截止时间。',
      action: `<a class="btn btn--outline" href="/assignments">${icon('chevronRight', 15)}<span>看全部待办</span></a>`,
    }
    : filters.status === 'done'
      ? {
        title: '还没有已完成的作业',
        description: '做完一项就点左边那个勾选框，它会出现在这里。',
        action: `<a class="btn btn--outline" href="/assignments?status=all">${icon('chevronRight', 15)}<span>看全部作业</span></a>`,
      }
      : {
        title: '当前没有待办作业',
        description: '新建作业时填上截止时间，并选好提前多久提醒，到点会自动推送到你手机。',
        // 空态里的按钮用**次级按钮**（描边）：一页只留右上角那个主色按钮，
        // 否则同一屏里两个实心 CTA 会互相抢。
        action: `<button type="button" class="btn btn--outline" data-new-assignment>${icon('plus', 17)}<span>新建作业</span></button>`,
      };

  const body = `
${pageHeader({
    title: '作业',
    // 副标题跟着当前筛选走：在「已逾期」页说「共 12 项待办」是答非所问。
    // 这一页只数作业（考试在 /exams，有它自己的角标和统计）。
    subtitle: filters.status === 'overdue'
      ? `${activeCount} 项已逾期${filters.courseId ? '（已按课程筛选）' : ''}`
      : `共 ${Number(stats.pendingHomework ?? activeCount)} 项作业待办${filters.courseId ? '（已按课程筛选）' : ''}`,
    actions: `<button type="button" class="btn btn--primary" data-new-assignment>${icon('plus', 17)}<span>新建作业</span></button>`,
  })}

${statsBar([
    { label: '已过期', value: stats.overdue, tone: 'danger' },
    { label: '今天截止', value: stats.dueToday, tone: 'warn' },
    { label: '待办合计', value: stats.pending, lead: true },
    { label: '已完成', value: stats.done },
  ], { label: '作业统计' })}

<div class="toolbar">
  <div class="filter-tabs">
    ${/* aria-current 和 is-active 一起给：
         is-active 只管「看起来像选中」，读屏不知道哪个是当前项。
         两者必须同源，否则会出现「看起来选中了、读屏说没选中」。 */ ''}
    <a class="filter-tab${!filters.status ? ' is-active' : ''}"${!filters.status ? ' aria-current="page"' : ''} href="/assignments${filters.courseId ? `?courseId=${filters.courseId}` : ''}">待办</a>
    <a class="filter-tab${filters.status === 'overdue' ? ' is-active' : ''}"${filters.status === 'overdue' ? ' aria-current="page"' : ''} href="/assignments?status=overdue">已逾期</a>
    <a class="filter-tab${filters.status === 'done' ? ' is-active' : ''}"${filters.status === 'done' ? ' aria-current="page"' : ''} href="/assignments?status=done">已完成</a>
    <a class="filter-tab${filters.status === 'all' ? ' is-active' : ''}"${filters.status === 'all' ? ' aria-current="page"' : ''} href="/assignments?status=all">全部</a>
  </div>
  ${courses.length ? `
  <form class="inline-form" method="get" action="/assignments">
    ${filters.status ? `<input type="hidden" name="status" value="${escapeHtml(filters.status)}">` : ''}
    <select class="input input--sm" name="courseId" onchange="this.form.submit()">
      <option value="">全部课程</option>
      ${courses.map((c) => `<option value="${c.id}"${String(filters.courseId) === String(c.id) ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
    </select>
  </form>` : ''}
  <div class="toolbar__spacer"></div>
  ${channelNote(channels)}
</div>

${isEmpty
      ? emptyState({
        // 这一处直接挂在页面 h1 下面，标题层级要接 h2（默认的 h3 会跳级）
        level: 2,
        icon: filters.status === 'overdue' ? 'check' : 'folder',
        title: emptyCopy.title,
        description: emptyCopy.description,
        action: emptyCopy.action,
      })
      : `<div class="assignment-list"${hidesDone ? ' data-hides-done="1"' : ''}>
  ${bands}
</div>`}

${renderAssignmentForm({ courses, channels, defaultOffsets })}
`;

  return { title: '作业', active: 'assignments', body };
}

/**
 * 考试页（/exams）。
 *
 * 和作业分开成两个页面：两件事的紧迫感不一样 —— 作业晚交还有商量的余地，
 * 考试到点就进考场，混在同一个列表里的时候一条考试会被三份作业淹没。
 *
 * 考试**按开考时间正序**排，不按紧急程度分组：一学期就那么几场，
 * 直接看时间线最直观；而且「逾期」对考试没有补交这回事。
 */
export function examsPage({
  user,
  assignments,
  courses,
  stats,
  filters,
  channels,
  defaultOffsets,
  highlightId,
}) {
  const activeCount = assignments.filter((a) => a.status !== 'done').length;
  const hidesDone = filters.status !== 'done' && filters.status !== 'all';
  const exams = [...assignments].sort(
    (a, b) => String(a.due_at || '9999').localeCompare(String(b.due_at || '9999')),
  );
  const pending = Number(stats.pendingExams ?? activeCount);

  const isEmpty = exams.length === 0;
  const emptyCopy = filters.status === 'overdue'
    ? {
      title: '没有过期的考试',
      description: '手上的考试都还没到开考时间。',
      action: `<a class="btn btn--outline" href="/exams">${icon('chevronRight', 15)}<span>看全部待考</span></a>`,
    }
    : filters.status === 'done'
      ? {
        title: '还没有已完成的考试',
        description: '考完一场就点左边那个勾选框，它会出现在这里。',
        action: `<a class="btn btn--outline" href="/exams?status=all">${icon('chevronRight', 15)}<span>看全部考试</span></a>`,
      }
      : {
        title: '当前没有要考的试',
        description: '新建考试时填上开考时间和考场，会提前一周、提前一天、当天早上 7 点提醒你。',
        action: `<button type="button" class="btn btn--outline" data-new-assignment data-kind="exam">${icon('plus', 17)}<span>新建考试</span></button>`,
      };

  const body = `
${pageHeader({
    title: '考试',
    subtitle: filters.status === 'overdue'
      ? `${activeCount} 场已过期 · 按开考时间排${filters.courseId ? '（已按课程筛选）' : ''}`
      : `共 ${pending} 场考试待考 · 按开考时间排${filters.courseId ? '（已按课程筛选）' : ''}`,
    actions: `<button type="button" class="btn btn--primary" data-new-assignment data-kind="exam">${icon('plus', 17)}<span>新建考试</span></button>`,
  })}

${statsBar([
    { label: '已过期', value: stats.overdue, tone: 'danger' },
    { label: '今天开考', value: stats.dueToday, tone: 'warn' },
    { label: '待考合计', value: pending, lead: true },
    { label: '已完成', value: stats.done },
  ], { label: '考试统计' })}

<div class="toolbar">
  <div class="filter-tabs">
    <a class="filter-tab${!filters.status ? ' is-active' : ''}"${!filters.status ? ' aria-current="page"' : ''} href="/exams${filters.courseId ? `?courseId=${filters.courseId}` : ''}">待考</a>
    <a class="filter-tab${filters.status === 'overdue' ? ' is-active' : ''}"${filters.status === 'overdue' ? ' aria-current="page"' : ''} href="/exams?status=overdue">已过期</a>
    <a class="filter-tab${filters.status === 'done' ? ' is-active' : ''}"${filters.status === 'done' ? ' aria-current="page"' : ''} href="/exams?status=done">已完成</a>
    <a class="filter-tab${filters.status === 'all' ? ' is-active' : ''}"${filters.status === 'all' ? ' aria-current="page"' : ''} href="/exams?status=all">全部</a>
  </div>
  ${courses.length ? `
  <form class="inline-form" method="get" action="/exams">
    ${filters.status ? `<input type="hidden" name="status" value="${escapeHtml(filters.status)}">` : ''}
    <select class="input input--sm" name="courseId" onchange="this.form.submit()">
      <option value="">全部课程</option>
      ${courses.map((c) => `<option value="${c.id}"${String(filters.courseId) === String(c.id) ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
    </select>
  </form>` : ''}
  <div class="toolbar__spacer"></div>
  ${channelNote(channels)}
</div>

${isEmpty
      ? emptyState({
        level: 2,
        icon: 'exam',
        title: emptyCopy.title,
        description: emptyCopy.description,
        action: emptyCopy.action,
      })
      : `<section class="group group--exam" id="group-exam">
  <div class="assignment-list"${hidesDone ? ' data-hides-done="1"' : ''}>
    ${exams.map((a) => assignmentCard(a, highlightId)).join('')}
  </div>
</section>`}

${renderAssignmentForm({ courses, channels, defaultOffsets })}
`;

  return { title: '考试', active: 'exams', body };
}

/**
 * 工具栏右侧那行小字。
 * 以前是一个「未配置提醒渠道」的黄色徽标 —— 提醒渠道没配是常态，不是异常，
 * 挂个彩色徽标反而比页面上的正事还抢眼；现在是一行安静的文字链接。
 */
function channelNote(channels) {
  return channels.length === 0
    ? `<a class="channel-hint" href="/settings#notify">${icon('bell', 14)}<span>未配置提醒渠道</span></a>`
    : `<span class="muted small">提醒将发送到：${channels.map((c) => escapeHtml(c.name)).join('、')}</span>`;
}

/**
 * 考试标题拆成「课程名（主）+ 考次（次）」。
 *
 * 用户要求：**课程名是标题**。数据里考试标题常常就是「高等数学（上）期末考试」，
 * 直接整句当标题的话，课程名和考次挤在同一行，等于把课程名念了两遍。
 * 所以：
 *   · 有课程名 → 主标题 = 课程名；若考试标题以课程名开头，剩下的部分（「期末考试」）
 *     作为副标题跟在后面；否则考试标题整句作为副标题；
 *   · 没有关联课程 → 主标题 = 考试标题（没有课程名可用）。
 */
export function examHeading(a) {
  const title = String(a.title || '').trim();
  const course = String(a.course_name || '').trim();
  if (!course) return { main: title, sub: '' };
  if (!title || title === course) return { main: course, sub: '' };
  if (title.startsWith(course)) {
    const rest = title.slice(course.length).replace(/^[\s·:：\-—]+/, '');
    if (rest) return { main: course, sub: rest };
  }
  return { main: course, sub: title };
}

/** 'morning' 是「当天早上 7 点」这个记号（考试专用），不是分钟数 */
const offsetLabel = (token) => (token === 'morning' ? '当天早上 7 点' : humanizeOffset(token));

/** 提醒用一行小灰字写出来：「提前 7 天 · 提前 1 天 · 当天早上 7 点」（不再是一串胶囊） */
function reminderText(offsets) {
  const list = offsets || [];
  if (!list.length) return '';
  const labels = list.slice(0, 5).map(offsetLabel);
  if (list.length > 5) labels.push(`+${list.length - 5}`);
  return labels.join(' · ');
}

/**
 * 倒计时文案。
 * humanizeDistance 给的是「8 小时 1 分前」——接在「12 月 16 日 18:00 截止」后面读作
 * 「截止 · 8 小时 1 分前」有点绕；过期了就直接说「已过 8 小时 1 分」。
 */
function countdownText(a) {
  const t = String(a.dueDistance || '');
  if (!t) return '';
  if (a.isOverdue && t.endsWith('前')) return `已过 ${t.slice(0, -1)}`;
  return t;
}

function assignmentCard(a, highlightId) {
  const isDone = a.status === 'done';
  const isExam = Boolean(a.isExam);
  // 彩色徽标只留给「临近 / 紧急 / 已过期」；「正常」不挂徽标 ——
  // 每张卡都顶着一个「正常」，它就不再是信息，只是噪音。
  const showUrgency = ['overdue', 'urgent', 'soon'].includes(a.urgency);
  const tone = a.isOverdue ? 'danger'
    : a.urgency === 'urgent' ? 'warn'
      : a.urgency === 'soon' ? 'primary' : 'neutral';
  const offsets = a.offsetsList || [];
  const reminder = reminderText(offsets);
  const highlight = String(highlightId) === String(a.id);
  const when = formatShortDateTime(a.due_at);
  const desc = a.description
    ? `${escapeHtml(a.description.slice(0, 200))}${a.description.length > 200 ? '…' : ''}`
    : '';

  // 「紧急程度」和「已完成」两个状态**都渲染在 HTML 里，靠 hidden 切换**：
  // 标记完成时由 app.js 的 paintCheckBox 立刻把前者藏起来、把后者亮出来，
  // 不用等页面刷新 —— 勾选框和「已完成」这三个字是同一帧变的。
  // 颜色只负责强调，状态必须靠文字读得出来（色弱、黑白打印也一样）。
  const badges = `
        ${showUrgency ? `<span class="badge badge--${tone} assignment__state" data-urgency-badge${isDone ? ' hidden' : ''}>${escapeHtml(URGENCY_LABELS[a.urgency] || '')}</span>` : ''}
        <span class="done-mark" data-done-badge${isDone ? '' : ' hidden'}>已完成${icon('check', 13)}</span>`;

  const actions = `
      <div class="assignment__actions">
        <button type="button" class="btn btn--ghost btn--sm" data-edit-assignment="${a.id}">${icon('edit', 15)}<span>编辑</span></button>
        <button type="button" class="btn btn--ghost btn--sm btn--icon" data-delete-assignment="${a.id}" data-title="${escapeHtml(a.title)}" title="删除">${icon('trash', 15)}</button>
      </div>`;

  const foot = `
    <div class="assignment__foot">
      ${reminder
      ? `<span class="reminder-tags" title="这些时间点会推送提醒到你的手机">${icon('bell', 13)}<span>${escapeHtml(reminder)}</span></span>`
      : '<span class="muted small">未设置提醒</span>'}
      ${a.material_title ? `<span class="meta-item">${icon('folder', 13)} ${escapeHtml(a.material_title)}</span>` : ''}
      ${actions}
    </div>`;

  if (isExam) {
    const { main, sub } = examHeading(a);
    // 次要信息用「间距」分隔而不是圆点：手机上换行时不会在行尾挂一个孤零零的「·」
    const metaParts = [
      !isDone && a.dueDistance ? `<span class="assignment__countdown">${escapeHtml(countdownText(a))}</span>` : '',
      a.exam_format ? `<span>${escapeHtml(a.exam_format)}</span>` : '',
      a.exam_scope ? `<span>范围：${escapeHtml(a.exam_scope)}</span>` : '',
    ].filter(Boolean);
    const meta = metaParts.join('');
    const place = a.location ? escapeHtml(a.location) : '考场待定';
    return `<article class="assignment assignment--exam${isDone ? ' is-done' : ''}${highlight ? ' is-highlight' : ''}"
     id="assignment-${a.id}" data-assignment="${a.id}">
  <div class="assignment__left">
    ${assignmentCheck({ id: a.id, status: a.status, title: a.title })}
  </div>

  <div class="assignment__body">
    <header class="assignment__head">
      <div class="assignment__heading">
        <div class="assignment__eyebrow">
          <span class="assignment__kind">考试</span>
          ${a.priority === 2 ? `<span class="assignment__flag">${icon('flag', 12)}高优先级</span>` : ''}
        </div>
        <h3 class="assignment__title">${escapeHtml(main)}${sub ? `<span class="assignment__title-sub">${escapeHtml(sub)}</span>` : ''}</h3>
      </div>
      <div class="assignment__badges">${badges}
      </div>
    </header>

    ${/* 第一眼要读到的两件事：几点开考、在哪考。字号和标题同档、正文色，
         而不是混在一行小灰字里。 */ ''}
    <p class="assignment__primary">
      <span class="assignment__when">${escapeHtml(when)}</span>
      <span class="assignment__sep" aria-hidden="true">·</span>
      <span class="assignment__place${a.location ? '' : ' is-tbd'}">${a.location ? icon('pin', 14) : ''}<span>${place}</span></span>
    </p>

    ${meta ? `<p class="assignment__meta">${meta}</p>` : ''}
    ${desc ? `<p class="assignment__desc">${desc}</p>` : ''}
    ${foot}
  </div>
</article>`;
  }

  return `<article class="assignment${isDone ? ' is-done' : ''}${highlight ? ' is-highlight' : ''}"
     id="assignment-${a.id}" data-assignment="${a.id}">
  <div class="assignment__left">
    ${assignmentCheck({ id: a.id, status: a.status, title: a.title })}
  </div>

  <div class="assignment__body">
    <header class="assignment__head">
      <div class="assignment__heading">
        <div class="assignment__eyebrow">
          ${a.course_name ? `<a class="assignment__course" href="/courses/${a.course_id}"><span class="dot" style="--dot-color:${escapeHtml(a.course_color || '#3a63e8')}"></span>${escapeHtml(a.course_name)}</a>` : '<span class="muted">未关联课程</span>'}
          ${a.priority === 2 ? `<span class="assignment__flag">${icon('flag', 12)}高优先级</span>` : ''}
        </div>
        <h3 class="assignment__title">${escapeHtml(a.title)}</h3>
      </div>
      <div class="assignment__badges">${badges}
      </div>
    </header>

    ${/* 作业的主信息是「什么时候截止、还剩多久」——和考试那句同级。 */ ''}
    <p class="assignment__primary">
      <span class="assignment__when">${escapeHtml(when)} 截止</span>
      ${!isDone && a.dueDistance ? `<span class="assignment__sep" aria-hidden="true">·</span><span class="assignment__countdown">${escapeHtml(countdownText(a))}</span>` : ''}
    </p>

    ${desc ? `<p class="assignment__desc">${desc}</p>` : ''}
    ${foot}
  </div>
</article>`;
}

/**
 * 新建/编辑作业的表单。
 *
 * 放在页面里作为一个隐藏的模板，前端 JS 把它塞进弹窗；
 * 这样即使 JS 挂了，表单也还在文档里（渐进增强）。
 */
export function renderAssignmentForm({ courses, channels, defaultOffsets }) {
  return `<template id="assignment-form-template">
  <form class="form" data-assignment-form>
    <input type="hidden" name="id" value="">

    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="af_title">标题<span class="field__req">*</span></label>
        <input id="af_title" class="input" name="title" required placeholder="例如：第三章课后习题" maxlength="200">
      </div>
      <div class="field">
        <label class="field__label" for="af_kind">这是什么</label>
        <select id="af_kind" class="input" name="kind" data-kind-select>
          <option value="homework">作业</option>
          <option value="exam">考试</option>
        </select>
      </div>
    </div>

    ${/* 只有考试才用的三格。默认 hidden，由前端按上面那个下拉显示/隐藏；
         没有 JS 时它们一直显示着也不算错（多填两格不影响作业）。 */ ''}
    <div class="form__row" data-exam-fields hidden>
      <div class="field field--grow">
        <label class="field__label" for="af_location">考场</label>
        <input id="af_location" class="input" name="location" maxlength="100" placeholder="例如：之远楼 301">
      </div>
      <div class="field">
        <label class="field__label" for="af_format">形式</label>
        <select id="af_format" class="input" name="examFormat">
          <option value="">不确定</option>
          <option value="闭卷">闭卷</option>
          <option value="开卷">开卷</option>
          <option value="机考">机考</option>
          <option value="口试">口试</option>
          <option value="论文/报告">论文 / 报告</option>
        </select>
      </div>
    </div>
    <div class="field" data-exam-fields hidden>
      <label class="field__label" for="af_scope">考试范围</label>
      <input id="af_scope" class="input" name="examScope" maxlength="200" placeholder="例如：第 1-8 章 + 课堂补充">
    </div>

    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="af_course">所属课程</label>
        <select id="af_course" class="input" name="courseId">
          <option value="">不关联课程</option>
          ${courses.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}${c.teacher ? `（${escapeHtml(c.teacher)}）` : ''}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="af_priority">优先级</label>
        <select id="af_priority" class="input" name="priority">
          <option value="1">中</option>
          <option value="2">高</option>
          <option value="0">低</option>
        </select>
      </div>
    </div>

    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="af_due">时间<span class="field__req">*</span></label>
        <input id="af_due" class="input" type="datetime-local" name="dueAt" required>
        <p class="field__help" data-due-help>作业填截止时间；考试填<strong>开考</strong>时间。提醒会按下面的「提前多久」自动排好。</p>
      </div>
    </div>

    <div class="field">
      <label class="field__label">提前多久提醒</label>
      <div class="chip-group" data-offset-group>
        ${[
      ['morning', '当天早上 7 点'],
      [10080, '提前 1 周'],
      [4320, '提前 3 天'],
      [1440, '提前 1 天'],
      [720, '提前 12 小时'],
      [360, '提前 6 小时'],
      [120, '提前 2 小时'],
      [60, '提前 1 小时'],
      [30, '提前 30 分钟'],
    ].map(([value, label]) => `
          <label class="chip">
            <input type="checkbox" name="offset" value="${value}"${String(defaultOffsets).split(',').map((s) => s.trim()).includes(String(value)) ? ' checked' : ''}>
            <span>${label}</span>
          </label>`).join('')}
      </div>
      <div class="field__inline">
        <label class="muted small" for="af_custom_offset">自定义（分钟）：</label>
        <input id="af_custom_offset" class="input input--sm input--narrow" type="number" min="1" placeholder="例如 45">
        <button type="button" class="btn btn--outline btn--sm" data-add-offset>添加</button>
      </div>
      <input type="hidden" name="remindOffsets" value="${escapeHtml(defaultOffsets || '1440,120')}">
      <p class="field__help" data-offset-preview></p>
    </div>

    <div class="field">
      <label class="field__label" for="af_desc">作业要求 / 说明</label>
      <textarea id="af_desc" class="input input--area" name="description" rows="4" placeholder="老师的要求、提交格式、注意事项…"></textarea>
    </div>

    ${channels.length > 1 ? `
    <div class="field">
      <label class="field__label">提醒发送到</label>
      <div class="chip-group">
        ${channels.map((c) => `
          <label class="chip">
            <input type="checkbox" name="channel" value="${escapeHtml(c.type)}" checked>
            <span>${escapeHtml(c.name)}</span>
          </label>`).join('')}
      </div>
      <p class="field__help">全部不勾选时，会发送到所有已启用的渠道。</p>
    </div>` : ''}

    ${/* 状态 / 进度 / 得分这三格已经删掉了（用户说没必要）。
         完成与否只靠卡片左边的勾选框表达，不再有「进行中 / 已完成」这套状态。
         接口和数据库里这些字段还在（老数据不丢），只是表单不再让填。 */ ''}

    <div class="form__actions">
      <button type="button" class="btn btn--ghost" data-modal-close>取消</button>
      <button type="submit" class="btn btn--primary">保存</button>
    </div>
  </form>
</template>`;
}
