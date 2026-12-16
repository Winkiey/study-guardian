/**
 * 作业管理。
 *
 * 与提醒的联动：任何一次对作业的增删改，都会顺带重建它的待发提醒
 * （见 syncAssignmentReminders），保证「改了 DDL，提醒也跟着改」。
 */

import { all, get, run } from '../db/index.js';
import { notFound } from './http.js';
import { humanizeDistance, nowStr, todayStr, urgencyOf } from './datetime.js';
import { syncAssignmentReminders } from './scheduler.js';

export const STATUS_LABELS = {
  todo: '未开始',
  doing: '进行中',
  done: '已完成',
};

export const PRIORITY_LABELS = {
  0: '低',
  1: '中',
  2: '高',
};

const URGENCY_LABELS = {
  overdue: '已过期',
  urgent: '紧急',
  soon: '临近',
  normal: '正常',
  none: '无期限',
};

export { URGENCY_LABELS };

/**
 * 作业列表。
 * @param {object} opts { courseId, status, keyword, includeDone, overdue, limit }
 */
export function listAssignments(userId, opts = {}) {
  const where = ['a.user_id = ?'];
  const params = [userId];

  if (opts.courseId) {
    where.push('a.course_id = ?');
    params.push(Number(opts.courseId));
  }
  // 作业页和考试页各看各的：/assignments 只列作业，/exams 只列考试。
  // 老数据的 kind 由 v11 迁移补成了 'homework'，所以 `kind != 'exam'` 不会漏掉它们。
  if (opts.kind === 'exam') {
    where.push("a.kind = 'exam'");
  } else if (opts.kind === 'homework') {
    where.push("a.kind != 'exam'");
  }
  // 「已逾期」是一个**派生**状态，不是 status 列里的值（那一列只有
  // todo / doing / done），所以不能用 status = 'overdue' 去查。
  // 判定口径和页面上的「已过期」统计卡保持一致：没做完 + 有截止时间 + 时间已过。
  // 两边口径要是不一样，会出现「卡片说 3 条、点进去只有 2 条」这种对不上的情况。
  if (opts.overdue) {
    where.push("a.status != 'done' AND a.due_at IS NOT NULL AND a.due_at < ?");
    params.push(nowStr());
  } else if (opts.status) {
    where.push('a.status = ?');
    params.push(opts.status);
  } else if (!opts.includeDone) {
    where.push("a.status != 'done'");
  }
  if (opts.keyword) {
    where.push('(a.title LIKE ? OR a.description LIKE ?)');
    const like = `%${opts.keyword}%`;
    params.push(like, like);
  }

  const rows = all(
    `SELECT a.*, c.name AS course_name, c.color AS course_color,
            m.title AS material_title, m.kind AS material_kind
       FROM assignments a
       LEFT JOIN courses c ON c.id = a.course_id
       LEFT JOIN materials m ON m.id = a.material_id
      WHERE ${where.join(' AND ')}
      ORDER BY
        CASE WHEN a.due_at IS NULL THEN 1 ELSE 0 END,
        a.due_at ASC,
        a.priority DESC`,
    ...params,
  );

  return rows.map(decorateAssignment);
}

/** 补上展示字段 */
export function decorateAssignment(row) {
  if (!row) return row;
  const urgency = urgencyOf(row.due_at);
  const isExam = row.kind === 'exam';
  return {
    ...row,
    isExam,
    kindLabel: isExam ? '考试' : '作业',
    statusLabel: STATUS_LABELS[row.status] || row.status,
    priorityLabel: PRIORITY_LABELS[row.priority] ?? '中',
    urgency,
    urgencyLabel: URGENCY_LABELS[urgency] || '',
    dueLabel: row.due_at ? row.due_at.slice(0, 16).replace('T', ' ') : '无截止时间',
    dueDistance: row.due_at ? humanizeDistance(row.due_at) : '',
    isOverdue: urgency === 'overdue' && row.status !== 'done',
    // 考试的时间点是**开考**，作业的是**截止** —— 同一个字段，
    // 在界面上必须说成不同的话，否则「明天截止」会让人以为还有一整天。
    dueWord: isExam ? '开考' : '截止',
    offsetsList: String(row.remind_offsets || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export function getAssignment(userId, id) {
  const row = get(
    `SELECT a.*, c.name AS course_name, c.color AS course_color,
            m.title AS material_title, m.kind AS material_kind
       FROM assignments a
       LEFT JOIN courses c ON c.id = a.course_id
       LEFT JOIN materials m ON m.id = a.material_id
      WHERE a.id = ? AND a.user_id = ?`,
    id,
    userId,
  );
  if (!row) return null;

  const decorated = decorateAssignment(row);
  decorated.reminders = all(
    'SELECT * FROM reminders WHERE assignment_id = ? ORDER BY fire_at',
    id,
  );
  return decorated;
}

/**
 * 考试默认的提醒节奏：提前一周、提前一天、**当天早上**。
 *
 * 和作业不一样，是有道理的：作业是"还有多久要交"，越近越有用；
 * 考试是"到点就得坐在考场里"，提前一周是为了留复习时间，
 * 当天早上是为了别睡过头 / 别忘带证件。三件事的用处各不相同。
 *
 * ⚠️ 'morning' 不是分钟数（见 scheduler.js 的 MORNING_TOKEN）：
 *    早 7 点对 8 点的考试是提前 60 分钟，对下午 2 点的是 420 分钟 ——
 *    同一个意思，分钟数却跟着考试时间变，所以只能是一个记号。
 */
export const EXAM_REMIND_OFFSETS = '10080,1440,morning';
/** 作业默认（沿用原来的，不动） */
export const HOMEWORK_REMIND_OFFSETS = '1440,120';

export function createAssignment(userId, data) {
  const kind = data.kind === 'exam' ? 'exam' : 'homework';
  const { lastInsertRowid } = run(
    `INSERT INTO assignments
       (user_id, course_id, title, description, due_at, status, priority, progress,
        full_score, weight, material_id, remind_offsets, notify_channels,
        kind, location, exam_format, exam_scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId,
    data.courseId ? Number(data.courseId) : null,
    String(data.title || '').trim(),
    data.description || '',
    normalizeDueAt(data.dueAt),
    data.status || 'todo',
    Number(data.priority ?? 1),
    Number(data.progress ?? 0),
    toNumberOrNull(data.fullScore) ?? 100,
    toNumberOrNull(data.weight),
    data.materialId ? Number(data.materialId) : null,
    // 没点名提前量时按类型给默认值：考试的节奏和作业不一样
    data.remindOffsets ?? (kind === 'exam' ? EXAM_REMIND_OFFSETS : HOMEWORK_REMIND_OFFSETS),
    data.notifyChannels || '',
    kind,
    String(data.location || '').trim(),
    String(data.examFormat || '').trim(),
    String(data.examScope || '').trim(),
  );

  syncAssignmentReminders(lastInsertRowid);
  return lastInsertRowid;
}

export function updateAssignment(userId, id, data) {
  const row = get('SELECT * FROM assignments WHERE id = ? AND user_id = ?', id, userId);
  // 别人家的作业、或者根本不存在的 id，都该回 404，而不是让接口报 500
  if (!row) throw notFound('作业不存在');

  const nextStatus = data.status ?? row.status;
  // 状态变成 done 时记录完成时间，改回 todo 时清掉
  let submittedAt = row.submitted_at;
  if (data.submittedAt !== undefined) submittedAt = data.submittedAt || null;
  else if (nextStatus === 'done' && row.status !== 'done') submittedAt = nowStr();
  else if (nextStatus !== 'done' && row.status === 'done') submittedAt = null;

  const progress = data.progress !== undefined
    ? Number(data.progress)
    : (nextStatus === 'done' ? 100 : row.progress);

  run(
    `UPDATE assignments SET
       course_id = ?, title = ?, description = ?, due_at = ?, status = ?, priority = ?,
       progress = ?, submitted_at = ?, score = ?, full_score = ?, weight = ?,
       material_id = ?, remind_offsets = ?, notify_channels = ?,
       kind = ?, location = ?, exam_format = ?, exam_scope = ?,
       updated_at = datetime('now','localtime')
     WHERE id = ? AND user_id = ?`,
    data.courseId === undefined ? row.course_id : (data.courseId ? Number(data.courseId) : null),
    data.title ?? row.title,
    data.description ?? row.description,
    data.dueAt === undefined ? row.due_at : normalizeDueAt(data.dueAt),
    nextStatus,
    data.priority === undefined ? row.priority : Number(data.priority),
    Math.min(100, Math.max(0, Number.isFinite(progress) ? progress : row.progress)),
    submittedAt,
    data.score === undefined ? row.score : toNumberOrNull(data.score),
    data.fullScore === undefined ? row.full_score : toNumberOrNull(data.fullScore),
    data.weight === undefined ? row.weight : toNumberOrNull(data.weight),
    data.materialId === undefined ? row.material_id : (data.materialId ? Number(data.materialId) : null),
    data.remindOffsets ?? row.remind_offsets,
    data.notifyChannels ?? row.notify_channels,
    data.kind === undefined ? row.kind : (data.kind === 'exam' ? 'exam' : 'homework'),
    data.location === undefined ? row.location : String(data.location || '').trim(),
    data.examFormat === undefined ? row.exam_format : String(data.examFormat || '').trim(),
    data.examScope === undefined ? row.exam_scope : String(data.examScope || '').trim(),
    id,
    userId,
  );

  syncAssignmentReminders(id);
  return getAssignment(userId, id);
}

export function deleteAssignment(userId, id) {
  const row = get('SELECT id FROM assignments WHERE id = ? AND user_id = ?', id, userId);
  if (!row) return false;
  // reminders 表有 ON DELETE CASCADE
  run('DELETE FROM assignments WHERE id = ? AND user_id = ?', id, userId);
  return true;
}

/** 快捷切换状态 */
export function setAssignmentStatus(userId, id, status) {
  if (!STATUS_LABELS[status]) throw new Error('未知的作业状态');
  return updateAssignment(userId, id, { status });
}

/** 把 'YYYY-MM-DDTHH:MM' 或 'YYYY-MM-DD HH:MM' 统一成存储格式 */
function normalizeDueAt(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  // datetime-local 输入框给的是 'YYYY-MM-DDTHH:MM'
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
  if (m) return `${m[1]} ${m[2]}`;
  // 只给了日期，默认当天 23:59 截止（更符合「当天交」的直觉）
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 23:59`;
  return null;
}

function toNumberOrNull(value) {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// ============================================================
// 视图分组
// ============================================================

/**
 * 按紧急程度分成四组，作业页用分组展示，一眼看到该先做哪个。
 */
export function groupByUrgency(list) {
  const groups = {
    overdue: [],
    urgent: [],
    soon: [],
    normal: [],
    none: [],
  };
  for (const item of list) {
    const key = groups[item.urgency] ? item.urgency : 'none';
    groups[key].push(item);
  }
  return groups;
}

/**
 * 仪表盘用的统计。
 *
 * `pendingExams` / `pendingHomework` 是把 `pending` **拆开**的两个数：
 * 界面上要写「作业 3 · 考试 1」，而不是一个混在一起的总数。
 * 为什么要拆：这两件事的紧迫感不一样 —— 作业晚交还有商量的余地，
 * 考试到点就进考场。合成一个数的时候，一条考试会被淹没在三份作业里。
 *
 * ⚠️ 两个拆出来的数**加起来必须等于 pending**。这是它们的全部意义 ——
 *    对不上的话界面上的两个数就是错的，而且不会有任何报错。
 *    所以两个 SUM 的条件和 pending 的完全一致（status != 'done'），
 *    只多一个 kind 判断（缺 kind 列的老数据默认 'homework'，归到作业那边）。
 */
export function assignmentStats(userId, kind = '') {
  const today = todayStr();
  // kind 可选：不传 = 全部（总览页、导航角标用），
  // 传 'homework' / 'exam' = 只统计那一类（作业页、考试页各自的统计卡用）。
  const kindSql = kind === 'exam'
    ? " AND kind = 'exam'"
    : (kind === 'homework' ? " AND kind != 'exam'" : '');
  const row = get(
    `SELECT
       SUM(CASE WHEN status != 'done' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN status != 'done' AND kind = 'exam' THEN 1 ELSE 0 END) AS pendingExams,
       SUM(CASE WHEN status != 'done' AND kind != 'exam' THEN 1 ELSE 0 END) AS pendingHomework,
       SUM(CASE WHEN status != 'done' AND due_at IS NOT NULL AND date(due_at) < date(?) THEN 1 ELSE 0 END) AS overdue,
       SUM(CASE WHEN status != 'done' AND date(due_at) = date(?) THEN 1 ELSE 0 END) AS dueToday,
       SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
     FROM assignments WHERE user_id = ?${kindSql}`,
    today,
    today,
    userId,
  );

  return {
    pending: Number(row?.pending || 0),
    pendingExams: Number(row?.pendingExams || 0),
    pendingHomework: Number(row?.pendingHomework || 0),
    overdue: Number(row?.overdue || 0),
    dueToday: Number(row?.dueToday || 0),
    done: Number(row?.done || 0),
  };
}

/** 未来 N 天内到期的作业，仪表盘和每日简报都用 */
export function upcomingAssignments(userId, days = 7, limit = 20) {
  const horizon = `${todayStr()} 23:59`;
  const rows = all(
    `SELECT a.*, c.name AS course_name, c.color AS course_color
       FROM assignments a
       LEFT JOIN courses c ON c.id = a.course_id
      WHERE a.user_id = ?
        AND a.status != 'done'
        AND a.due_at IS NOT NULL
        AND date(a.due_at) <= date(?, '+' || ? || ' days')
        AND date(a.due_at) >= date('now','localtime','-30 days')
      ORDER BY a.due_at ASC
      LIMIT ?`,
    userId,
    horizon,
    Number(days) || 7,
    Number(limit) || 20,
  );
  return rows.map(decorateAssignment);
}

/**
 * 把「成绩构成」和「作业得分」关联起来：
 * 作业若填了 weight（占总评比例）和 score，就能算进平时成绩的参考值。
 */
export function assignmentScoreSummary(userId, courseId) {
  const row = get(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN score IS NOT NULL THEN 1 ELSE 0 END) AS scored,
       SUM(CASE WHEN score IS NOT NULL AND full_score > 0 THEN score / full_score * 100 ELSE 0 END) AS sumRatio
     FROM assignments WHERE user_id = ? AND course_id = ?`,
    userId,
    courseId,
  );
  const scored = Number(row?.scored || 0);
  return {
    total: Number(row?.total || 0),
    scored,
    average: scored > 0 ? Math.round((Number(row.sumRatio) / scored) * 100) / 100 : null,
  };
}
