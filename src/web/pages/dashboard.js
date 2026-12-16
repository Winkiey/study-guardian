/**
 * 总览页（仪表盘）。
 *
 * 一屏回答四个问题：
 *   今天有什么课？哪些作业快到了？最近老师发了什么资料？这学期进度到哪了？
 */

import { escapeHtml } from '../../lib/http.js';
import { icon, pageHeader, card, emptyState, statsBar, timeTag } from '../layout.js';

/**
 * 「待办」那张卡的副标题。
 *
 * 两个数**分开写**（「作业 3 · 考试 1」），但只在真的有两种东西时才拆 ——
 * 一场考试都没有的时候写「作业 4」是废话，那个数就是总数本身。
 *
 * 为什么值得拆：这两件事的紧迫感不一样。作业晚交还有商量的余地，
 * 考试到点就进考场。合成一个数的时候，一条考试会被三份作业淹没。
 * 只在**有考试**的时候才多这半句，免得每张卡都拖一条尾巴。
 */
function todoHint(stats) {
  const parts = [];
  if (stats.overdue > 0) parts.push(`${stats.overdue} 项已过期`);
  else if (stats.dueToday > 0) parts.push(`${stats.dueToday} 项今天截止`);
  if (Number(stats.pendingExams) > 0) {
    parts.push(`作业 ${stats.pendingHomework} · 考试 ${stats.pendingExams}`);
  }
  return parts.length ? parts.join(' · ') : '暂无紧急';
}
import {
  formatDateCn,
  humanizeDistance,
  nowStr,
  todayStr,
  weekdayCn,
} from '../../lib/datetime.js';
import { URGENCY_LABELS } from '../../lib/assignments.js';

/** 根据当前时间生成问候语 */
function greeting() {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

export function dashboardPage({
  user,
  termProgress,
  todayCourses,
  assignments,
  recentMaterials,
  stats,
  nextCourse,
  schedulerOk,
  courseCount = 0,
}) {
  const isNewcomer = courseCount === 0;
  const body = `
${pageHeader({
    title: `${greeting()}，${escapeHtml(user.display_name || user.username)}`,
    subtitle: termProgress
      ? `${escapeHtml(termProgress.term.name)} · 第 <strong>${termProgress.week}</strong> 周 / 共 ${termProgress.total} 周 · ${formatDateCn(todayStr())}`
      : `<span class="muted">还没有设置学期。设置学期后就能看到「第几周」，课表也会自动按周次过滤。</span>`,
    actions: `
      <a class="btn btn--primary" href="/assignments?new=1">${icon('plus', 17)}<span>新建作业</span></a>
      <a class="btn btn--outline" href="/materials?upload=1">${icon('upload', 17)}<span>上传资料</span></a>`,
  })}

${isNewcomer ? card({
    // 名字刻意不叫 .guide —— 设置页那个「怎么配 Bark」的折叠块已经占了 .guide，
    // 复用同名会互相盖样式（而且不会报错，只会长得不对）。
    className: 'onboarding',
    title: '先做这三步，这个站就有用了',
    body: `
    <p class="onboarding__lead">现在这里还是空的。按顺序做完，首页会自动变成「今天要上什么课、哪些作业快到了」。</p>
    <ol class="onboarding__steps">
      <li class="onboarding__step">
        <span class="onboarding__num">1</span>
        <div class="onboarding__body">
          <strong>把课表导进来</strong>
          <p>教务处能导出 <code>.ics</code> 的话最省事，也可以粘贴 CSV，或者手动加几门课。
             课表是后面一切的基础 —— 作业要挂在课程下面，提醒也按上课时间算。</p>
          <p class="muted small">导入之后顺手看一眼「设置 → 学期」里的<strong>第一周周一</strong>对不对，
             它决定课表显示「第几周」。</p>
          <div class="btn-row mt-sm">
            <a class="btn btn--primary btn--sm" href="/import">${icon('upload', 15)}<span>导入课表</span></a>
            <a class="btn btn--outline btn--sm" href="/courses?new=1">${icon('plus', 15)}<span>手动加一门课</span></a>
          </div>
        </div>
      </li>
      <li class="onboarding__step">
        <span class="onboarding__num">2</span>
        <div class="onboarding__body">
          <strong>配一个提醒渠道</strong>
          <p>不配的话，作业 DDL 提醒没有地方可发。iPhone 最省事的是 Bark，也可以直接发到邮箱，两分钟就能弄好。</p>
          <div class="btn-row mt-sm">
            <a class="btn btn--outline btn--sm" href="/settings#notify">${icon('bell', 15)}<span>去配提醒</span></a>
          </div>
        </div>
      </li>
      <li class="onboarding__step">
        <span class="onboarding__num">3</span>
        <div class="onboarding__body">
          <strong>把作业和课件记进来</strong>
          <p>作业填上截止时间，到点会自动推到你手机；课件传上来，
             以后不管在哪台设备上都能直接打开看，不用再翻聊天记录。</p>
          <div class="btn-row mt-sm">
            <a class="btn btn--outline btn--sm" href="/assignments?new=1">${icon('plus', 15)}<span>新建作业</span></a>
            <a class="btn btn--outline btn--sm" href="/materials?upload=1">${icon('upload', 15)}<span>上传资料</span></a>
          </div>
        </div>
      </li>
    </ol>
    <p class="field__help">做完第 1 步，这张卡片就会自己消失。</p>`,
  }) : ''}

${!schedulerOk && !isNewcomer ? `
<div class="notice notice--warn">
  <div class="notice__icon">${icon('alert', 18)}</div>
  <div class="notice__body">
    <strong>还没设置提醒渠道</strong>
    <p>设置之后，作业快到截止时间时会自动推到你手机上。<a href="/settings#notify">去添加 Bark 或邮箱</a>，两分钟就能配好。</p>
  </div>
</div>` : ''}

${/* 新同学现在什么都还没有。给他看几个 0 和两张「没有数据」的空卡片，
     只会让人觉得「这站是空的」；所以这一段整体不渲染，位置让给上面那张引导卡。
     一旦导入了课程（courseCount > 0），这里立刻恢复正常。 */ ''}
${isNewcomer ? '' : `
${/* 三个数字合成一条统计条（同考试/作业页的规则）：一个白面 + 三条发丝线。
     原来三个一样大的数字并排放着，等于没有重点；现在「待办」是主数字，
     零值退成三级灰。 */ ''}
${statsBar([
    {
      label: '今日课程',
      value: todayCourses.length,
      hint: todayCourses.length ? `第一节 ${todayCourses[0].startTime}` : '今天没课',
      href: '/timetable',
    },
    {
      // ⚠️ 标签从「待办作业」改成「待办」：这个数字**包含考试**，
      //    还写「待办作业」就是错的（一场考试被算进"作业"里）。
      label: '待办',
      value: stats.pending,
      hint: todoHint(stats),
      tone: stats.overdue > 0 ? 'danger' : (stats.dueToday > 0 ? 'warn' : 'default'),
      href: '/assignments',
      lead: true,
    },
    {
      label: '已完成作业',
      value: stats.done,
      hint: '累计',
      href: '/assignments?status=done',
    },
  ], { label: '今日概览' })}

${/* 「下一节课」是整个首页的视觉重心：一块深色（浅色模式下近黑）的横幅，
     课程名 24px、倒计时 22px —— 比上面那条统计条里任何一个普通数字都更醒目。
     深色用的是和主按钮同一套「反色」令牌（--c-inverse-*），深色模式下自动反过来。 */ ''}
${nextCourse ? `
<a class="next-up" href="/timetable" style="--next-up-color:${escapeHtml(nextCourse.courseColor || '#3a63e8')}">
  <span class="next-up__bar" aria-hidden="true"></span>
  <span class="next-up__main">
    <span class="next-up__label">${icon('clock', 14)} 下一节课</span>
    <span class="next-up__name">${escapeHtml(nextCourse.courseName)}</span>
    <span class="next-up__meta">${escapeHtml(weekdayCn(nextCourse.weekday))} ${escapeHtml(nextCourse.startTime)}–${escapeHtml(nextCourse.endTime)}${nextCourse.location ? ` · ${escapeHtml(nextCourse.location)}` : ''}</span>
  </span>
  <span class="next-up__side">
    <span class="next-up__when">${escapeHtml(humanizeDistance(`${nextCourse.date} ${nextCourse.startTime}`))}</span>
    <span class="next-up__go">查看课表 ${icon('chevronRight', 14)}</span>
  </span>
</a>` : ''}

<div class="grid grid--2">
  ${card({
    title: '今日课程',
    actions: `<a class="link" href="/timetable">查看完整课表 ${icon('chevronRight', 14)}</a>`,
    flush: todayCourses.length > 0,
    body: todayCourses.length
      ? `<ul class="timeline">${todayCourses.map(courseTimelineItem).join('')}</ul>`
      : emptyState({
        icon: 'calendar',
        title: '今天没有课',
        description: '好好休息，或者提前看看这周的安排。',
        action: '<a class="btn btn--outline btn--sm" href="/timetable">查看本周课表</a>',
      }),
  })}

  ${card({
    title: '待办作业',
    actions: `<a class="link" href="/assignments">全部作业 ${icon('chevronRight', 14)}</a>`,
    flush: assignments.length > 0,
    body: assignments.length
      ? `<ul class="task-list">${assignments.slice(0, 6).map(assignmentRow).join('')}</ul>`
      : emptyState({
        icon: 'check',
        title: '没有待办作业',
        description: '新建作业后可以设置截止时间，到点会推送到你手机。',
        // 卡片里的操作也用次级按钮：主色留给页面右上角那个「新建作业」
        action: '<a class="btn btn--outline btn--sm" href="/assignments?new=1">新建作业</a>',
      }),
  })}
</div>

${recentMaterials.length ? card({
    title: '最近上传的资料',
    actions: `<a class="link" href="/materials">全部资料 ${icon('chevronRight', 14)}</a>`,
    body: `<div class="material-mini-grid">${recentMaterials.map(materialMini).join('')}</div>`,
  }) : ''}

${termProgress ? card({
    title: '学期进度',
    body: `
  <div class="progress-row">
    <div class="progress">
      <div class="progress__bar" style="width:${Math.round((termProgress.week / termProgress.total) * 100)}%"></div>
    </div>
    <span class="progress__label">第 ${termProgress.week} / ${termProgress.total} 周 · 已过 ${Math.round((termProgress.week / termProgress.total) * 100)}%</span>
  </div>
  <p class="muted small">学期从 ${escapeHtml(termProgress.term.start_date)} 开始，预计 ${escapeHtml(termProgress.endDate)} 结束。</p>`,
  }) : ''}`}
`;

  return { title: '总览', body, active: 'dashboard' };
}

function courseTimelineItem(c) {
  const isPast = c.endTime < nowStr().slice(11, 16);
  const isNow = c.startTime <= nowStr().slice(11, 16) && nowStr().slice(11, 16) <= c.endTime;
  return `<li class="timeline__item${isPast ? ' is-past' : ''}${isNow ? ' is-now' : ''}">
  <span class="timeline__time">${escapeHtml(c.startTime)}</span>
  <span class="timeline__dot" style="--dot-color:${escapeHtml(c.courseColor || '#3a63e8')}"></span>
  <span class="timeline__body">
    <a class="timeline__title" href="/courses/${c.courseId}">${escapeHtml(c.courseName)}</a>
    <span class="timeline__meta">
      ${escapeHtml(c.startTime)}-${escapeHtml(c.endTime)}
      ${c.location ? ` · ${escapeHtml(c.location)}` : ''}
      ${c.teacher ? ` · ${escapeHtml(c.teacher)}` : ''}
    </span>
  </span>
  ${isNow ? '<span class="badge badge--primary">进行中</span>' : ''}
</li>`;
}

function assignmentRow(a) {
  const tone = a.urgency === 'overdue' ? 'danger'
    : a.urgency === 'urgent' ? 'warn'
      : a.urgency === 'soon' ? 'primary' : 'neutral';
  // 和作业/考试页同一条规则：正常的条目**不挂徽标**，彩色徽标只留给
  // 已过期 / 紧急 / 临近 —— 每行都顶一个「正常」只是噪音。
  const showBadge = ['overdue', 'urgent', 'soon'].includes(a.urgency);
  // 作业和考试是两个页面：点进去要落到各自那一页
  const base = a.isExam ? '/exams' : '/assignments';
  return `<li class="task">
  <a class="task__main" href="${base}?highlight=${a.id}">
    <span class="task__title">${escapeHtml(a.title)}</span>
    <span class="task__meta">
      ${a.course_name ? `<span class="task__course"><span class="dot" style="--dot-color:${escapeHtml(a.course_color || '#3a63e8')}"></span>${escapeHtml(a.course_name)}</span>` : ''}
      <span>${escapeHtml(a.dueDistance)}（${escapeHtml(a.due_at ? a.due_at.slice(5, 16) : '')}）</span>
    </span>
  </a>
  ${showBadge ? `<span class="badge badge--${tone}">${escapeHtml(URGENCY_LABELS[a.urgency] || '')}</span>` : ''}
</li>`;
}

function materialMini(m) {
  return `<a class="material-mini" href="/materials/${m.id}">
  <span class="material-mini__icon">${m.kindIcon || '📎'}</span>
  <span class="material-mini__body">
    <span class="material-mini__title" title="${escapeHtml(m.title)}">${escapeHtml(m.title)}</span>
    <span class="material-mini__meta">${escapeHtml(m.course_name || '未归类')} · ${escapeHtml(m.created_at?.slice(5, 10) || '')}</span>
  </span>
</a>`;
}
