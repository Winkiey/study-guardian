/**
 * JSON API 路由。
 *
 * 约定：
 *   - 所有接口都要登录（除了 auth 相关）
 *   - 出错统一返回 { error: '中文说明' }，HTTP 状态码有意义
 *   - 成功返回具体数据，前端拿去做局部刷新
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  HttpError,
  badRequest,
  notFound,
  readJson,
  readBodyAuto,
  sendJson,
  unauthorized,
} from '../lib/http.js';
import config from '../config.js';
import { all, get, run } from '../db/index.js';
import { changePassword, clearSessionCookie, currentUser, passwordProblem, requireUser, revokeCalendarTokens, revokeOtherSessions, schoolIsVerified, setSessionCookie, updateProfile, verifyPassword } from '../lib/auth.js';
import { SCHOOL_NAMES, isKnownSchool, schoolPlace } from '../data/schools.js';
import {
  AVATAR_MAX_BYTES, avatarExtOf, avatarMime, avatarPath, removeAvatar, saveAvatar,
} from '../lib/avatar.js';
import { canViewAvatar, publishBlocker } from '../lib/community.js';
import fs from 'node:fs';
import { deleteAccount } from '../lib/account.js';
import * as courses from '../lib/courses.js';
import * as assignments from '../lib/assignments.js';
import * as materials from '../lib/materials.js';
import {
  DEFAULT_MATERIAL_CATEGORY,
  MATERIAL_CATEGORIES,
  isKnownCategory,
} from '../lib/materials.js';
import * as notify from '../lib/notify/index.js';
import {
  getSettings,
  setSettings,
  settingDefaults,
  getPeriodSchedule,
  savePeriodSchedule,
  clearPeriodSchedule,
  hasCustomPeriodSchedule,
  DEFAULT_PERIOD_SCHEDULE,
} from '../lib/settings.js';
import { detectKind, normalizeExt, sanitizeFilename } from '../lib/files.js';
import { runOnce, schedulerStatus } from '../lib/scheduler.js';
import { parseIcsTimetable, importCourses } from '../lib/import/ics-import.js';
import { parseCourseCsv } from '../lib/import/csv.js';
import { buildCalendar, exportStats, subscriptionUrl } from '../lib/export/ics-export.js';
import { resetConverterCache } from '../lib/convert.js';

/** 包装处理器：统一登录校验与错误处理 */
function guard(handler) {
  return async (ctx) => {
    ctx.user = requireUser(ctx.req);
    return handler(ctx);
  };
}

/** 取整数参数，非法时报 400 */
function intParam(ctx, name) {
  const raw = ctx.params[name];
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) throw badRequest(`参数 ${name} 不合法`);
  return n;
}

/** 取字符串字段，带长度限制 */
function str(value, maxLength = 2000) {
  if (value === null || value === undefined) return '';
  return String(value).slice(0, maxLength);
}

/**
 * 判断 'YYYY-MM-DD' 是不是星期一。
 *
 * 学期起始日必须是周一——课表的周次全部基于「第 1 周周一」推算，
 * 填成别的星期会让所有课的周次整体偏移，而且不容易发现。
 * 用本地时间解析，避免 new Date('YYYY-MM-DD') 按 UTC 解释导致差一天。
 */
function isMonday(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr));
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getDay() === 1;
}

/**
 * 解析学分 / 学时这类数字字段。
 *
 * 关键点：填了非数字时要**报错**，不能静默当成空值。
 * 之前的实现是 `Number('abc')` → NaN → 存成 null，
 * 用户看到的现象就是「明明填了、也保存了，但值没变」——很难排查。
 *
 * @returns {number|null|undefined} undefined 表示请求里没带这个字段（保持原值不变）
 */
function parseAmountField(value, label, max) {
  if (value === undefined) return undefined;
  if (value === null) return null;

  const s = String(value).trim();
  if (!s) return null;

  // 全角数字转半角，并容忍「3学分」这种带单位的写法
  const normalized = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

  // 负号不在数字正则里，不显式拦住的话「-1」会被当成「1」——
  // 静默把负数变成正数，比直接报错更糟
  if (normalized.includes('-')) {
    throw badRequest(`${label}「${s}」不能是负数`);
  }

  const m = /(\d+(?:\.\d+)?)/.exec(normalized);
  if (!m) throw badRequest(`${label}「${s}」不是数字，请填例如 3 或 3.5`);

  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0 || n > max) {
    throw badRequest(`${label}「${s}」超出合理范围（0 ~ ${max}）`);
  }
  return n;
}

/** 从请求体里取出并校验学分 / 学时字段 */
function withAmountFields(body) {
  return {
    ...body,
    credits: parseAmountField(body.credits, '学分', 30),
    hours: parseAmountField(body.hours, '学时', 2000),
  };
}

/** 资料分类的参数名，报错时说清楚 */
const CATEGORY_LABEL_TEXT = '分类';

/**
 * 校验资料分类。
 *
 * 空值当成「没填」，用默认分类；填了但不认识就**报错**，不要静默改成默认值 ——
 * 那会让用户以为自己选的生效了（和学分那个坑同一类）。
 */
function normalizeCategory(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  if (!isKnownCategory(raw)) {
    throw badRequest(
      `${CATEGORY_LABEL_TEXT}「${raw}」不存在。可选：${MATERIAL_CATEGORIES.map((c) => c.key).join(' / ')}`,
    );
  }
  return raw;
}

export function registerApi(router) {
  // ==========================================================
  // 课程
  // ==========================================================

  router.post('/api/courses', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const name = str(body.name, 200).trim();
    if (!name) throw badRequest('课程名称不能为空');

    const existing = courses.findCourseByName(ctx.user.id, name);
    if (existing) throw badRequest(`已经有一门叫「${name}」的课程了`);

    const term = courses.getActiveTerm(ctx.user.id);
    const id = courses.createCourse(ctx.user.id, {
      ...withAmountFields(body),
      name,
      termId: body.termId || term?.id || null,
    });

    sendJson(ctx.res, { ok: true, course: courses.getCourseDetail(ctx.user.id, id) }, 201);
  }));

  router.get('/api/courses', guard(async (ctx) => {
    sendJson(ctx.res, { courses: courses.listCourses(ctx.user.id) });
  }));

  router.get('/api/courses/:id', guard(async (ctx) => {
    const course = courses.getCourseDetail(ctx.user.id, intParam(ctx, 'id'));
    if (!course) throw notFound('课程不存在');
    sendJson(ctx.res, { course });
  }));

  router.patch('/api/courses/:id', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const id = intParam(ctx, 'id');
    if (!courses.getCourseDetail(ctx.user.id, id)) throw notFound('课程不存在');

    courses.updateCourse(ctx.user.id, id, withAmountFields(body));
    sendJson(ctx.res, { ok: true, course: courses.getCourseDetail(ctx.user.id, id) });
  }));

  /**
   * 批量设置学分 / 学时。
   *
   * 校验策略：**所有条目全部校验通过之后，才进事务写库**。
   * 任何一条不合法就整体拒绝，绝不留下「改了一半」的结果——
   * 这是这个功能最容易出 bug 的地方。
   *
   * 返回体里带上最新的课程列表，前端可以直接核对，
   * 不用再发一次请求。
   */
  router.post('/api/courses/batch-credits', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (!rawItems.length) throw badRequest('没有选择任何课程');
    if (rawItems.length > 300) {
      throw badRequest(`一次最多修改 300 门课程，当前提交了 ${rawItems.length} 门`);
    }

    const seen = new Set();
    const items = [];

    for (const raw of rawItems) {
      const id = Number.parseInt(raw?.id, 10);
      if (!Number.isFinite(id) || id <= 0) {
        throw badRequest('课程编号不合法（本次没有修改任何课程）');
      }

      if (seen.has(id)) {
        throw badRequest(`课程编号 ${id} 重复提交，请刷新页面后重试（本次没有修改任何课程）`);
      }
      seen.add(id);

      // 归属校验：拿不到就说明不存在或不属于当前用户
      const course = courses.getCourseDetail(ctx.user.id, id);
      if (!course) {
        throw badRequest(`课程编号 ${id} 不存在或不属于你（本次没有修改任何课程）`);
      }

      if (!('credits' in raw)) {
        throw badRequest(`「${course.name}」缺少学分值（本次没有修改任何课程）`);
      }

      let credits;
      let hours;
      try {
        credits = parseAmountField(raw.credits, '学分', 30);
        // 学时是可选的：请求里没带这个字段就保持原值，带了才改
        hours = ('hours' in raw) ? parseAmountField(raw.hours, '学时', 2000) : undefined;
      } catch (err) {
        throw badRequest(`「${course.name}」${err.message}（本次没有修改任何课程）`);
      }

      items.push({ id, credits, hours });
    }

    const changed = courses.batchUpdateCourseAmounts(ctx.user.id, items);

    sendJson(ctx.res, {
      ok: true,
      changed,
      courses: courses.listCourses(ctx.user.id).map((c) => ({
        id: c.id,
        name: c.name,
        credits: c.credits,
        hours: c.hours,
      })),
    });
  }));

  router.delete('/api/courses/:id', guard(async (ctx) => {
    const ok = courses.deleteCourse(ctx.user.id, intParam(ctx, 'id'));
    if (!ok) throw notFound('课程不存在');
    sendJson(ctx.res, { ok: true });
  }));

  router.put('/api/courses/:id/sessions', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const id = intParam(ctx, 'id');
    if (!courses.getCourseDetail(ctx.user.id, id)) throw notFound('课程不存在');

    const list = Array.isArray(body.sessions) ? body.sessions : [];
    for (const s of list) {
      const weekday = Number(s.weekday);
      if (!Number.isFinite(weekday) || weekday < 1 || weekday > 7) {
        throw badRequest('星期必须是 1-7 之间的数字');
      }
      if (!/^\d{1,2}:\d{2}$/.test(String(s.startTime)) || !/^\d{1,2}:\d{2}$/.test(String(s.endTime))) {
        throw badRequest('上课时间格式应为 HH:MM');
      }
      // 浏览器端也会拦，但服务端必须自己校验一遍——接口是可以被直接调用的
      if (String(s.startTime) >= String(s.endTime)) {
        throw badRequest(`结束时间（${s.endTime}）必须晚于开始时间（${s.startTime}）`);
      }
      const weeks = String(s.weeks || '').trim();
      if (weeks && !/^[\d,，\-\s单双周第]+$/.test(weeks)) {
        throw badRequest(`周次「${weeks}」格式不对，应该像 1-16、1-16单、1-8,10-16 这样`);
      }
    }

    courses.replaceSessions(id, list);
    sendJson(ctx.res, { ok: true, sessions: courses.listSessions(id) });
  }));

  router.put('/api/courses/:id/grades', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const id = intParam(ctx, 'id');
    if (!courses.getCourseDetail(ctx.user.id, id)) throw notFound('课程不存在');

    const items = Array.isArray(body.items) ? body.items : [];
    const totalWeight = items.reduce((sum, i) => sum + (Number(i.weight) || 0), 0);
    if (totalWeight > 100.5) {
      throw badRequest(`权重合计 ${totalWeight}%，超过了 100%`);
    }

    courses.saveGradeItems(id, items);
    sendJson(ctx.res, { ok: true, gradeItems: courses.listGradeItems(id) });
  }));

  // ==========================================================
  // 作业
  // ==========================================================

  router.post('/api/assignments', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const title = str(body.title, 200).trim();
    if (!title) throw badRequest('作业标题不能为空');

    const result = assignments.createAssignment(ctx.user.id, { ...body, title });
    sendJson(ctx.res, { ok: true, assignment: assignments.getAssignment(ctx.user.id, result) }, 201);
  }));

  router.get('/api/assignments/:id', guard(async (ctx) => {
    const assignment = assignments.getAssignment(ctx.user.id, intParam(ctx, 'id'));
    if (!assignment) throw notFound('作业不存在');
    sendJson(ctx.res, { assignment });
  }));

  router.patch('/api/assignments/:id', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const id = intParam(ctx, 'id');
    const assignment = assignments.updateAssignment(ctx.user.id, id, body);
    sendJson(ctx.res, { ok: true, assignment });
  }));

  router.delete('/api/assignments/:id', guard(async (ctx) => {
    const ok = assignments.deleteAssignment(ctx.user.id, intParam(ctx, 'id'));
    if (!ok) throw notFound('作业不存在');
    sendJson(ctx.res, { ok: true });
  }));

  // ==========================================================
  // 资料
  // ==========================================================

  router.post('/api/materials', guard(async (ctx) => {
    const parsed = await readBodyAuto(ctx.req);
    if (parsed.type !== 'multipart') throw badRequest('上传必须使用 multipart/form-data');

    const file = parsed.data.files.find((f) => f.field === 'file') || parsed.data.files[0];
    if (!file || !file.data?.length) throw badRequest('没有收到文件');

    if (file.data.length > config.maxUploadBytes) {
      throw new HttpError(413, `文件超过大小限制（${Math.round(config.maxUploadBytes / 1024 / 1024)}MB）`);
    }

    const originalName = sanitizeFilename(file.filename);
    if (!originalName || originalName === 'unnamed') throw badRequest('文件名不合法');

    const meta = parsed.data.fields;
    const material = await materials.createMaterialFromUpload(ctx.user.id, file, {
      title: meta.title,
      courseId: meta.courseId,
      category: normalizeCategory(meta.category),
      description: meta.description,
      week: meta.week,
      tags: meta.tags,
      source: meta.source,
    });

    // 预览生成（Office 转 PDF）可能要十几秒，所以不阻塞响应。
    // 前端会看到 preview_status = 'pending'，刷新后变成 ready 或 failed。
    //
    // 用 schedulePreview 而不是直接 buildPreview：它会**排队**，
    // 同时只跑 config.previewConcurrency 个转换。连传几个课件时，
    // 不排队就等于同时起好几个 LibreOffice，小内存服务器会被打爆
    // （详见 materials.js 里那段说明）。它自己也吞掉异常，不会变成未捕获拒绝。
    materials.schedulePreview(material.id);

    sendJson(ctx.res, { ok: true, material }, 201);
  }));

  router.get('/api/materials/:id', guard(async (ctx) => {
    const material = materials.getMaterial(ctx.user.id, intParam(ctx, 'id'));
    if (!material) throw notFound('资料不存在');
    sendJson(ctx.res, { material });
  }));

  router.get('/api/materials/:id/status', guard(async (ctx) => {
    const material = materials.getMaterial(ctx.user.id, intParam(ctx, 'id'));
    if (!material) throw notFound('资料不存在');
    sendJson(ctx.res, {
      status: material.preview_status,
      error: material.preview_error,
      hasPdf: Boolean(material.pdf_name),
      previewMode: material.previewMode,
    });
  }));

  router.patch('/api/materials/:id', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const id = intParam(ctx, 'id');

    // 分类要校验：改资料时下拉框里只可能给出合法值，但直接调接口什么都能传。
    // 放进去一个不认识的分类，那份资料就会从所有筛选标签里消失（只在「全部」里出现），
    // 而且不报错。
    if (body && body.category !== undefined) {
      const category = normalizeCategory(body.category);
      body.category = category === undefined ? DEFAULT_MATERIAL_CATEGORY : category;
    }

    // ⚠️ 改成「公开」时要先有昵称 —— 社区里认人靠昵称+头像，没昵称的话
    //    同学看到的是「（没填昵称）」+ 问号头像，不知道是谁给的。
    //    收回（published=0）永远允许，不受这一条限制。
    if (publishedWanted(body)) {
      // 社区下线时直接拒绝公开（收回 published=0 不受限 —— 那不是「公开」动作）
      if (!config.enableCommunity) throw badRequest('校友社区已下线，不能把资料设为公开');
      const blocked = publishBlocker(ctx.user.id);
      if (blocked) throw badRequest(blocked);
    }

    materials.updateMaterial(ctx.user.id, id, body);
    sendJson(ctx.res, { ok: true, material: materials.getMaterial(ctx.user.id, id) });
  }));

  router.delete('/api/materials/:id', guard(async (ctx) => {
    const ok = await materials.deleteMaterial(ctx.user.id, intParam(ctx, 'id'));
    if (!ok) throw notFound('资料不存在');
    sendJson(ctx.res, { ok: true });
  }));

  router.post('/api/materials/:id/rebuild', guard(async (ctx) => {
    const id = intParam(ctx, 'id');
    resetConverterCache();
    const result = await materials.rebuildPreview(ctx.user.id, id);
    sendJson(ctx.res, { ok: true, result });
  }));

  // ==========================================================
  // 通知渠道
  // ==========================================================

  router.get('/api/channels/catalog', guard(async (ctx) => {
    sendJson(ctx.res, { channels: notify.channelCatalog() });
  }));

  router.get('/api/channels', guard(async (ctx) => {
    const list = notify.listChannels(ctx.user.id);
    sendJson(ctx.res, {
      channels: list.map((c) => ({
        ...c,
        config: notify.maskConfig(c.config),
        def: undefined,
      })),
    });
  }));

  router.post('/api/channels', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    if (!body.type) throw badRequest('缺少渠道类型');

    // 先试发一条，配置错了立刻能发现（但允许用户选择跳过）
    if (body.verify !== false) {
      const test = await notify.testChannelConfig(body.type, body.config || {});
      if (!test.ok) {
        throw badRequest(`配置验证失败：${test.detail}。请检查填写是否正确。`);
      }
    }

    const id = notify.createChannel(ctx.user.id, {
      type: body.type,
      name: body.name,
      config: body.config,
      enabled: body.enabled !== false,
      isDefault: Boolean(body.isDefault),
    });
    sendJson(ctx.res, { ok: true, id }, 201);
  }));

  router.patch('/api/channels/:id', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    notify.updateChannel(ctx.user.id, intParam(ctx, 'id'), {
      type: body.type,
      name: body.name,
      config: body.config,
      enabled: body.enabled,
      isDefault: body.isDefault,
    });
    sendJson(ctx.res, { ok: true });
  }));

  router.delete('/api/channels/:id', guard(async (ctx) => {
    const ok = notify.deleteChannel(ctx.user.id, intParam(ctx, 'id'));
    if (!ok) throw notFound('渠道不存在');
    sendJson(ctx.res, { ok: true });
  }));

  /** 用当前表单里的配置测试（还没保存时也能测） */
  router.post('/api/channels/test', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    if (!body.type) throw badRequest('缺少渠道类型');
    const result = await notify.testChannelConfig(body.type, body.config || {});
    // 不管成功失败都把规范化之后的配置回给前端。用户可能粘的是整段 Bark
    // 网址，我们把它拆成了「服务器地址 + Key」——如果失败时不回，表单里
    // 还留着那段网址，用户改完 Key 再测一次又会重走一遍同样的困惑。
    if (!result.ok) throw new HttpError(400, result.detail, { config: result.config });
    sendJson(ctx.res, { ok: true, detail: result.detail, config: result.config });
  }));

  /** 测试已保存的某个渠道 */
  router.post('/api/channels/:id/test', guard(async (ctx) => {
    const id = intParam(ctx, 'id');
    const channel = notify.listChannels(ctx.user.id).find((c) => c.id === id);
    if (!channel) throw notFound('渠道不存在');

    const result = await notify.testChannelConfig(channel.type, channel.config);
    notify.logNotify(ctx.user.id, null, channel.type, '测试消息', result.ok, result.detail);

    if (!result.ok) throw new HttpError(400, result.detail);
    sendJson(ctx.res, { ok: true, detail: result.detail, config: result.config });
  }));

  /** 给所有渠道各发一条 */
  router.post('/api/channels/test-all', guard(async (ctx) => {
    const channels = notify.listChannels(ctx.user.id).filter((c) => c.enabled);
    if (!channels.length) throw badRequest('还没有启用任何渠道');

    const results = [];
    for (const channel of channels) {
      const result = await notify.testChannelConfig(channel.type, channel.config);
      notify.logNotify(ctx.user.id, null, channel.type, '测试消息', result.ok, result.detail);
      results.push({
        type: channel.type,
        channelName: channel.name || channel.type,
        ok: result.ok,
        detail: result.detail,
      });
    }
    sendJson(ctx.res, { results });
  }));

  // ==========================================================
  // 学期
  // ==========================================================

  router.get('/api/terms', guard(async (ctx) => {
    sendJson(ctx.res, { terms: courses.listTerms(ctx.user.id) });
  }));

  router.post('/api/terms', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const name = str(body.name, 100).trim();
    if (!name) throw badRequest('学期名称不能为空');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate))) {
      throw badRequest('第一周周一必须是 YYYY-MM-DD 格式的日期');
    }
    if (!isMonday(body.startDate)) {
      throw badRequest('「第一周周一」必须是星期一，请检查日期');
    }

    const id = courses.createTerm(ctx.user.id, {
      name,
      startDate: body.startDate,
      weekCount: Number(body.weekCount) || 18,
      isActive: Boolean(body.isActive),
    });
    sendJson(ctx.res, { ok: true, id }, 201);
  }));

  router.patch('/api/terms/:id', guard(async (ctx) => {
    const body = await readJson(ctx.req);

    // 单独校验改动的字段，避免把没传的字段也当非法值拦下来
    if (body.name !== undefined && !String(body.name).trim()) {
      throw badRequest('学期名称不能为空');
    }
    if (body.startDate !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate))) {
        throw badRequest('第一周周一必须是 YYYY-MM-DD 格式的日期');
      }
      // 起始日不是周一时，整个课表的周次都会偏，这里直接拦住
      if (!isMonday(body.startDate)) {
        throw badRequest('「第一周周一」必须是星期一。填成别的星期会让所有课的周次整体偏移。');
      }
    }
    if (body.weekCount !== undefined) {
      const n = Number(body.weekCount);
      if (!Number.isFinite(n) || n < 1 || n > 30) {
        throw badRequest('总周数应在 1 到 30 之间');
      }
    }

    courses.updateTerm(ctx.user.id, intParam(ctx, 'id'), {
      name: body.name,
      startDate: body.startDate,
      weekCount: body.weekCount,
      isActive: body.isActive,
    });
    sendJson(ctx.res, {
      ok: true,
      terms: courses.listTerms(ctx.user.id),
      // 让前端能立刻提示「改完之后现在是第几周」
      progress: courses.activeTermProgress(ctx.user.id),
    });
  }));

  router.delete('/api/terms/:id', guard(async (ctx) => {
    // 删别人的 / 删不存在的学期时，SQL 一行都影响不到（WHERE 里带了 user_id）。
    // 以前这里无论如何都回 200，客户端会以为「删成功了」，刷新才发现还在；
    // 现在如实回 404。
    if (!courses.deleteTerm(ctx.user.id, intParam(ctx, 'id'))) {
      throw notFound('学期不存在');
    }
    sendJson(ctx.res, { ok: true });
  }));

  // ==========================================================
  // 设置 / 账号
  // ==========================================================

  router.post('/api/settings', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const allowed = new Set(Object.keys(settingDefaults()));

    const patch = {};
    for (const [key, value] of Object.entries(body)) {
      if (!allowed.has(key)) continue;
      // 作息表是结构化数据，有自己的专用接口（/api/periods），这里跳过
      if (key === 'period_schedule') continue;
      patch[key] = str(value, 500);
    }

    // 校验每日简报时间格式
    if (patch.daily_digest_time && !/^\d{2}:\d{2}$/.test(patch.daily_digest_time)) {
      throw badRequest('简报时间格式应为 HH:MM');
    }
    // 校验默认提醒提前量
    if (patch.default_remind_offsets) {
      const parts = patch.default_remind_offsets.split(',').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) {
        if (!/^\d+$/.test(p) || Number(p) <= 0) {
          throw badRequest('提醒提前量必须是正整数分钟数，用英文逗号分隔，例如 1440,120');
        }
      }
    }

    setSettings(ctx.user.id, patch);
    sendJson(ctx.res, { ok: true, settings: getSettings(ctx.user.id, settingDefaults()) });
  }));

  // ==========================================================
  // 作息时间表
  //
  // 「第 3-4 节」是几点到几点，每个学校都不一样，
  // 所以这份映射由用户自己维护，导入和课表渲染都用它。
  // ==========================================================

  router.get('/api/periods', guard(async (ctx) => {
    sendJson(ctx.res, {
      periods: getPeriodSchedule(ctx.user.id),
      defaults: DEFAULT_PERIOD_SCHEDULE,
      isCustom: hasCustomPeriodSchedule(ctx.user.id),
    });
  }));

  router.post('/api/periods', guard(async (ctx) => {
    const body = await readJson(ctx.req);

    // 传 null 或空数组 = 恢复默认
    if (body.periods === null || (Array.isArray(body.periods) && body.periods.length === 0)) {
      clearPeriodSchedule(ctx.user.id);
      sendJson(ctx.res, { ok: true, periods: DEFAULT_PERIOD_SCHEDULE, isCustom: false });
      return;
    }

    try {
      const saved = savePeriodSchedule(ctx.user.id, body.periods);
      // savePeriodSchedule 在「内容其实等于默认值」时也会清空设置，这里如实回报
      sendJson(ctx.res, {
        ok: true,
        periods: saved,
        isCustom: hasCustomPeriodSchedule(ctx.user.id),
      });
    } catch (err) {
      throw badRequest(err.message);
    }
  }));

  /**
   * 学校名补全。
   *
   * 为什么走接口、而不是把 3013 个校名塞进注册页：
   * 那样要给**首屏**加约 120KB 的 HTML，和「登录页要更轻」的目标直接冲突。
   * 按需取的话每次请求只有几百字节。
   *
   * 匹配规则：**前缀优先，其次包含**。前缀优先是因为用户打「东北」时想要的是
   * 「东北财经大学」「东北大学」这些，而不是名字中间恰好有「东北」的学校。
   *
   * 不需要登录：注册页就要用，那时候还没有账号。
   */
  router.get('/api/schools', async (ctx) => {
    const q = String(ctx.url.searchParams.get('q') || '').trim();
    // ⚠️ 空查询返回空数组。不过滤就返回全部的话，等于白送一个
    //    「一次拿走 3013 条」的爬取接口。
    if (!q) return sendJson(ctx.res, { schools: [], exact: false });

    const prefix = [];
    const contains = [];
    for (const name of SCHOOL_NAMES) {
      if (name.startsWith(q)) {
        prefix.push(name);
        // 前缀命中已经够填满一屏了，就别再往后扫 3000 条
        if (prefix.length >= 20) break;
      } else if (name.includes(q)) {
        contains.push(name);
      }
    }
    const schools = [...prefix, ...contains].slice(0, 20)
      .map((name) => ({ name, place: schoolPlace(name) }));

    return sendJson(ctx.res, { schools, exact: isKnownSchool(q) });
  });

  /**
   * 保存个人资料。
   *
   * 单一来源是 users 表 —— 以前「称呼」和「学校」同时存在于设置里，
   * 而设置页那两个输入框其实是死的（前端 skip 掉、接口又不存在）。
   */
  router.post('/api/profile', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    let saved;
    try {
      saved = updateProfile(ctx.user.id, {
        displayName: body.displayName,
        school: body.school,
        college: body.college,
        major: body.major,
      });
    } catch (err) {
      // 「学校不在名单里」这类原因是**说给用户听的**，回 400 而不是 500
      throw badRequest(err.message);
    }
    sendJson(ctx.res, {
      ok: true,
      profile: saved,
      // 顺便告诉前端学校是否已在名单里：不在名单的人不参与社区，
      // 这件事要在界面上说清楚，而不是让他填完才发现什么都看不到
      schoolVerified: schoolIsVerified(saved.school),
    });
  }));

  /**
   * 上传 / 删除头像。
   *
   * 校验全在 src/lib/avatar.js 里（看文件头，不信扩展名和 MIME）。
   */
  router.post('/api/avatar', guard(async (ctx) => {
    const parsed = await readBodyAuto(ctx.req, { multipart: AVATAR_MAX_BYTES + 64 * 1024 });
    const file = parsed.type === 'multipart' ? parsed.data?.files?.[0] : null;
    if (!file?.data?.length) throw badRequest('没有收到图片');

    let info;
    try {
      info = saveAvatar(ctx.user.id, file.data);
    } catch (err) {
      // 类型不对、太大、像素超标都是**说给用户听**的原因，回 400
      throw badRequest(err.message);
    }
    sendJson(ctx.res, {
      ok: true,
      width: info.width,
      height: info.height,
      // 顺带把地址给出去：前端想不刷新页面就换掉 <img> 时要用它
      url: `/avatar/${ctx.user.id}`,
    });
  }));

  router.delete('/api/avatar', guard(async (ctx) => {
    removeAvatar(ctx.user.id);
    sendJson(ctx.res, { ok: true });
  }));

  /**
   * 取头像图片。
   *
   * 授权规则是用户拍板的：**自己 或 同校**。
   * 判断走 src/lib/community.js 的 canViewAvatar —— 不在别处再写一遍，
   * 那种散落的判断早晚会漏掉一个条件。
   *
   * 不存在的头像回 404 而不是 500：前端会先看 hasAvatar 再决定要不要
   * 请求这个地址，所以 404 基本只会出现在「刚删掉但页面还没刷新」时。
   */
  router.get('/avatar/:userId', async (ctx) => {
    const ownerId = Number(ctx.params.userId);
    if (!Number.isInteger(ownerId) || ownerId <= 0) throw notFound('没有这个头像');

    // ⚠️ 这里**不能用 guard()**：guard 要求登录，而未登录时应该回 401 而不是
    //    让「别人的头像存在与否」通过错误信息泄露出去。所以手动判一下，
    //    未登录统一 401，不区分「用户不存在」和「没有头像」。
    const viewer = currentUser(ctx.req);
    if (!viewer) throw unauthorized('请先登录');
    if (!canViewAvatar(viewer.id, ownerId)) throw notFound('没有这个头像');

    const ext = avatarExtOf(ownerId);
    if (!ext) throw notFound('没有这个头像');
    const file = avatarPath(ownerId, ext);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      throw notFound('没有这个头像');
    }
    if (!stat.isFile()) throw notFound('没有这个头像');

    ctx.res.writeHead(200, {
      'Content-Type': avatarMime(ext),
      'Content-Length': stat.size,
      // 头像可能随时被换掉，所以不缓存太久；ETag 靠 mtime，换了就变
      'Cache-Control': 'private, max-age=60, must-revalidate',
      ETag: `"av${ownerId}-${stat.mtimeMs.toString(36)}"`,
    });
    ctx.res.end(fs.readFileSync(file));
  });

  /**
   * 批量设置「公开给同校」。
   *
   * 作用范围是**当前筛选条件**（分类 / 课程），不是整个资料库 ——
   * 见 materials.js 里 setPublishedBulk 的说明：一刀切全公开是这一批里
   * 最容易出事的按钮。
   *
   * 走的还是 materials 那一层，所以 `WHERE user_id = ?` 是硬约束：
   * 这个接口一次影响一片，漏了归属判断就等于任何登录用户都能
   * 公开/取消公开**别人**的资料。
   */
  /**
   * 请求里是不是在要求「设为公开」。
   *
   * 表单、JSON、checkbox 三处的写法都不一样：`1` / `'1'` / `'on'` / `true` /
   * `'true'` / `'yes'`，所以只有一处判断标准 —— 单份编辑和批量公开都调它。
   * 分开写的话，早晚会出现「单份编辑放行了、批量那边拦住了」这种对不上的
   * 情况，而用户看到的是"有时候能公开有时候不能"。
   */
  const publishedWanted = (body) => ['1', 'true', 'on', 'yes', 1, true].includes(
    typeof body?.published === 'string' ? body.published.trim().toLowerCase() : body?.published,
  );

  router.post('/api/materials/publish', guard(async (ctx) => {
    // 社区下线时整条接口 404（页面上也没有入口了）
    if (!config.enableCommunity) throw notFound('校友社区已下线');
    const body = await readJson(ctx.req);
    const published = publishedWanted(body) ? 1 : 0;

    // 同一条前置条件：公开之前得先有昵称（收回不受限）。
    // 规则本身在 community.js 的 publishBlocker 里，这里只负责拦。
    if (published) {
      const blocked = publishBlocker(ctx.user.id);
      if (blocked) throw badRequest(blocked);
    }

    const scope = {};
    if (body?.courseId) scope.courseId = Number(body.courseId);
    // 分类要过一遍白名单：直接调接口什么都能传。
    // normalizeCategory 对不认识的值会**抛 400**（不是悄悄替换成默认分类）——
    // 这里就是要它抛：传一个不存在的分类时，匹配不到任何行、返回"改了 0 份"，
    // 用户会以为成功了，而实际上是"什么也没干"。宁可报错。
    if (body?.category) scope.category = normalizeCategory(body.category);

    const changed = materials.setPublishedBulk(ctx.user.id, { published, ...scope });
    sendJson(ctx.res, { ok: true, changed, published });
  }));

  router.post('/api/password', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const user = get('SELECT * FROM users WHERE id = ?', ctx.user.id);
    if (!verifyPassword(body.currentPassword || '', user.password_hash)) {
      throw badRequest('当前密码不正确');
    }
    // 走 auth.js 里那一条规则，不在这里重写一遍长度判断：
    // 两处各写一份迟早会不一致，而「页面说要 8 位、服务端只查 6 位」
    // 这种错位不会报任何错，只会让规则形同虚设。
    const badPassword = passwordProblem(body.newPassword);
    if (badPassword) throw badRequest(badPassword.replace('密码', '新密码'));
    changePassword(ctx.user.id, body.newPassword);

    // ⚠️ 改密码会把 session_version +1（同时踢掉其他设备、作废日历链接），
    // 所以**当前这台设备必须立刻换一张新 Cookie** ——
    // 手里那张是旧计数的，下一秒就成了废票，用户会莫名其妙被登出。
    setSessionCookie(ctx.res, ctx.user.id);

    sendJson(ctx.res, { ok: true, revokedOtherSessions: true });
  }));

  /**
   * 退出其他所有设备。
   *
   * 场景：在图书馆/网吧/同学电脑上登过，忘了退。这里一下就把那些会话作废，
   * 当前这台不受影响（紧接着给自己重发一张新计数的 Cookie）。
   */
  router.post('/api/sessions/revoke-others', guard(async (ctx) => {
    revokeOtherSessions(ctx.user.id);
    setSessionCookie(ctx.res, ctx.user.id);
    sendJson(ctx.res, { ok: true });
  }));

  /**
   * 重新生成日历订阅链接。
   *
   * 场景：链接被截图 / 投屏 / 粘到群里了，或者以前用同学手机加过订阅。
   * 点一下，**以前所有链接立刻失效**（回 403），设置页显示一条新的。
   * 只影响自己，不会像换密钥那样把所有人踢下线。
   */
  router.post('/api/calendar/regenerate', guard(async (ctx) => {
    revokeCalendarTokens(ctx.user.id);
    sendJson(ctx.res, { ok: true });
  }));

  /**
   * 注销账号。
   *
   * 要两道确认，缺一不可：
   *   1. 密码 —— 证明是本人（比如手机被同学拿去玩的时候挡住他）
   *   2. 把用户名原样敲一遍 —— 证明不是手滑。这个操作**没有回收站**，
   *      课表、作业、课件、发送历史会一起没掉，所以不能让一次误点就生效。
   *
   * 用 POST 而不是 DELETE：删除是要立刻生效、不可重复的操作，
   * 而 DELETE 在浏览器/代理这条链路上被重试、被预取的坑更多，
   * 而且本项目整体就是表单 + fetch 的风格，不为一处破例。
   */
  router.post('/api/account/delete', guard(async (ctx) => {
    const body = await readJson(ctx.req);
    const user = get('SELECT * FROM users WHERE id = ?', ctx.user.id);
    if (!user) throw unauthorized('登录状态已失效，请重新登录');

    if (!verifyPassword(body.password || '', user.password_hash)) {
      throw badRequest('密码不正确');
    }

    const typed = String(body.confirmUsername ?? '').trim();
    if (typed !== user.username) {
      // 把期望的用户名回显出来：这里的目的不是考验记忆，
      // 而是逼人确认「我要删的就是这个账号」，所以不该让人靠猜。
      throw badRequest(`请原样输入你的用户名「${user.username}」以确认`);
    }

    const result = await deleteAccount(ctx.user.id);

    // 账号都没了，会话必须立刻失效，否则浏览器还揣着一条指向已删用户的 Cookie，
    // 下一次请求会走进「有令牌但查不到用户」的半登录状态。
    clearSessionCookie(ctx.res);

    sendJson(ctx.res, {
      ok: true,
      username: result.username,
      removedFiles: result.removedFiles,
      counts: result.counts,
    });
  }));

  // ==========================================================
  // 导入
  // ==========================================================

  /** ICS 导入（返回解析结果供确认，不直接写库） */
  router.post('/api/import/ics', guard(async (ctx) => {
    const parsed = await readBodyAuto(ctx.req);
    let text = '';

    if (parsed.type === 'multipart') {
      const file = parsed.data.files[0];
      if (!file) throw badRequest('没有收到文件');
      text = file.data.toString('utf8');
    } else if (parsed.type === 'json') {
      text = str(parsed.data.text, 5_000_000);
    } else if (parsed.type === 'raw') {
      text = parsed.data.toString('utf8');
    }

    if (!text.includes('BEGIN:VCALENDAR')) {
      throw badRequest('这不是一个合法的 .ics 日历文件（缺少 BEGIN:VCALENDAR）');
    }

    const result = parseIcsTimetable(text);
    sendJson(ctx.res, { ok: true, parsed: result, source: 'ics' });
  }));

  /** CSV/粘贴文本导入 */
  router.post('/api/import/csv', guard(async (ctx) => {
    const parsed = await readBodyAuto(ctx.req);
    let text = '';

    if (parsed.type === 'multipart') {
      const file = parsed.data.files[0];
      if (file) text = decodeAny(file.data);
      if (!text && parsed.data.fields.text) text = parsed.data.fields.text;
    } else if (parsed.type === 'json') {
      text = str(parsed.data.text, 5_000_000);
    } else {
      text = parsed.data.toString('utf8');
    }

    if (!text.trim()) throw badRequest('没有收到任何表格内容');

    const result = parseCourseCsv(text, { periods: getPeriodSchedule(ctx.user.id) });
    sendJson(ctx.res, { ok: true, parsed: result, source: 'csv' });
  }));

  /** 确认导入（把预览过的数据真正写库） */
  router.post('/api/import/confirm', guard(async (ctx) => {
    const body = await readJson(ctx.req, 5 * 1024 * 1024);
    const payload = body.payload;
    if (!payload?.courses?.length) throw badRequest('没有要导入的课程');

    let termId = null;
    if (body.termId === 'new' || !body.termId) {
      const name = str(body.termName, 100).trim()
        || courses.guessTermName(body.termStart || new Date().toISOString().slice(0, 10));
      const start = /^\d{4}-\d{2}-\d{2}$/.test(body.termStart || '')
        ? body.termStart
        : new Date().toISOString().slice(0, 10);
      termId = courses.createTerm(ctx.user.id, {
        name,
        startDate: start,
        weekCount: 18,
        isActive: true,
      });
    } else {
      termId = Number(body.termId);
    }

    const result = importCourses(ctx.user.id, payload, termId, {
      onConflict: body.onConflict || 'skip',
    });

    sendJson(ctx.res, { ok: true, result, termId });
  }));

  // ==========================================================
  // 调度器 / 日历 / 杂项
  // ==========================================================

  router.post('/api/scheduler/run', guard(async (ctx) => {
    const result = await runOnce();
    sendJson(ctx.res, { ok: true, result, status: schedulerStatus() });
  }));

  router.get('/api/scheduler/status', guard(async (ctx) => {
    sendJson(ctx.res, { status: schedulerStatus() });
  }));

  router.get('/api/calendar/stats', guard(async (ctx) => {
    sendJson(ctx.res, { stats: exportStats(ctx.user.id) });
  }));

  /** 预览日历内容（前 50 行），方便用户确认导出正确 */
  router.get('/api/calendar/preview', guard(async (ctx) => {
    const { ics, eventCount, calendarName } = buildCalendar(ctx.user.id, {});
    sendJson(ctx.res, {
      calendarName,
      eventCount,
      preview: ics.split('\r\n').slice(0, 50).join('\n'),
    });
  }));

  // 这里原来有一个 POST /api/open-path：在文件管理器里打开服务器上的数据目录。
  // 已经删掉了，两个原因：
  //   1. 它只对「服务跑在自己电脑上」那套用法有意义。部署到云服务器之后，
  //      点了什么都不会发生 —— 无头 Linux 上 xdg-open 无处可开。
  //      设置页上那个按钮也一并去掉了（那属于运维，不属于用户界面）。
  //   2. 它会 spawn 一个进程，而守卫只是普通的登录校验 ——
  //      多用户场景下，等于**任何注册用户**都能让服务器去起一个程序。
  //      这个功能对用户没有任何价值，留着就只是多一处可以拿来搞事的入口。

  return router;
}

/**
 * 文本文件解码：UTF-8 优先，失败退回 GB18030。
 * 教务系统导出的 CSV 经常是 GBK。
 */
function decodeAny(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buffer);
    } catch {
      return buffer.toString('utf8');
    }
  }
}
