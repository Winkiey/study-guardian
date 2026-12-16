/**
 * 资料库页面与在线预览页。
 *
 * 预览是「点开课件就能看」的落地环节，按类型走不同渲染路径：
 *   pdf    → <iframe> 交给浏览器自带的 PDF 阅读器（零成本，效果好）
 *   image  → <img>
 *   video  → <video>，支持进度条拖动（后端已实现 Range 请求）
 *   audio  → <audio>
 *   text   → <pre>，文本在服务端已读好，直接内嵌
 *   office → 转 PDF 成功走 pdf 路径；失败则渲染抽取出来的文本（网页版预览）
 *   other  → 提示下载
 */

import { escapeHtml } from '../../lib/http.js';
import { icon, pageHeader, card, emptyState, badge, nl2br } from '../layout.js';
import {
  DEFAULT_MATERIAL_CATEGORY,
  MATERIAL_CATEGORIES,
  categoryLabel,
} from '../../lib/materials.js';

// ============================================================
// 资料库列表
// ============================================================

// 分类的筛选标签「全部 + 各分类」。
//
// 从 MATERIAL_CATEGORIES 生成，**不要在这里另抄一份**：以前这里手写了一份，
// 结果它和上传/编辑表单的下拉框都漏了「教材」，而 lib 里那份有 ——
// 于是出现「老数据里显示成教材，但选不了也筛不出来」的半截状态。
const CATEGORY_TABS = [
  { value: '', label: '全部' },
  ...MATERIAL_CATEGORIES.map((c) => ({ value: c.key, label: c.label })),
];

/** 分类下拉框的选项（上传表单和编辑表单共用） */
function categoryOptions(selected) {
  return MATERIAL_CATEGORIES.map(
    (c) => `<option value="${escapeHtml(c.key)}"${c.key === selected ? ' selected' : ''}>${escapeHtml(c.label)}</option>`,
  ).join('');
}

export function materialsPage({
  user, materials, courses, stats, filters, storage,
  uploadFormTemplate = '', editFormTemplate = '', schoolVerified = false, hasNickname = true,
  // 社区下线时（ENABLE_COMMUNITY 关着，默认就是关的）所有「公开给同校」的入口都不渲染：
  // 学校未验证的横幅、每人公开了几份的徽标、底部的批量公开条 ——
  // 代码全留着，重新打开社区时这一项传 true 就原样回来。
  communityEnabled = true,
}) {
  // 「作用于哪些」的一句话说明。批量按钮最怕的是用户不知道自己会改到多少东西，
  // 所以把范围用文字摊开：是全部，还是某个分类 / 某门课。
  const scopeParts = [];
  if (filters.category) {
    const def = MATERIAL_CATEGORIES.find((c) => c.key === filters.category);
    scopeParts.push(`「${def ? def.label : filters.category}」分类`);
  }
  if (filters.courseId) {
    const course = (courses || []).find((c) => String(c.id) === String(filters.courseId));
    scopeParts.push(course ? `「${course.name}」这门课` : '当前课程');
  }
  const scopeLabel = scopeParts.length ? `（${scopeParts.join(' + ')}）` : '（全部）';

  // ⚠️ 学校没从名单里选过的人，勾了「公开给同校」是**谁也看不到**的：
  //    可见性要求双方学校都有效（community.js 的 sameSchool 对空/未验证直接 false），
  //    所以这不是"可能看不到"，是确定看不到。
  //    这件事必须在用户**动手的地方**就说清楚 —— 见下面三处：
  //    列表顶部的横幅、行上的徽标、批量条上的说明。
  //    （auth.js 的 normalizeProfile 注释里早就写了「前端要把这一点说清楚」，
  //      这里就是补上那一句。）
  const publishedHere = materials.filter((m) => m.published).length;
  const showSchoolWarning = !schoolVerified;

  // ⚠️ 从列表点进某一份资料时，把**当前的筛选**一起带上。
  //    不带的话详情页的「返回」只能回 /materials（全部课程）——
  //    用户按课程筛过之后再点开一份资料，返回就把筛选丢了。
  //    只在**真的筛过**时才加参数：没筛的时候 URL 保持干净，
  //    而那时候返回目标本来就是 /materials。
  const listQuery = new URLSearchParams();
  if (filters.keyword) listQuery.set('q', filters.keyword);
  if (filters.category) listQuery.set('category', filters.category);
  if (filters.courseId) listQuery.set('courseId', String(filters.courseId));
  const listUrl = listQuery.toString() ? `/materials?${listQuery.toString()}` : '/materials';
  const backQuery = listUrl === '/materials' ? '' : `?back=${encodeURIComponent(listUrl)}`;

  const body = `
${pageHeader({
    title: '资料库',
    // 一份也没有的时候不要说「0 份文件 · 共 0 B」——
    // 「0 B」是给程序员看的字节单位，对空库来说既别扭又没信息量。
    subtitle: stats.total ? `${stats.total} 份 · 共 ${stats.totalLabel}` : '',
    actions: `<button type="button" class="btn btn--primary" data-upload-material>${icon('upload', 17)}<span>上传资料</span></button>`,
  })}

${communityEnabled && showSchoolWarning && publishedHere ? `
<div class="notice notice--warn" data-school-publish-warning>
  <div class="notice__icon">${icon('alert', 18)}</div>
  <div class="notice__body">
    <strong>你标了「同校可见」的资料，现在谁也看不到</strong>
    <p>
      这一屏里有 <strong>${publishedHere} 份</strong>是公开状态，但你的学校还没有
      <strong>从名单里选过</strong> —— 校友社区是按学校分的，校名对不上名单就没有"同校"可言，
      所以同学那边一份都看不到。
    </p>
    <p class="small">
      去<a href="/settings#system">设置 → 账号 → 个人资料</a>里，从下拉候选里挑一所学校保存。
      已经公开的这几份<strong>会立刻生效</strong>，不用重新勾一遍。
    </p>
  </div>
</div>` : ''}

<div class="toolbar">
  <form class="search" method="get" action="/materials" role="search">
    ${icon('search', 17)}
    <input class="search__input" type="search" name="q" value="${escapeHtml(filters.keyword || '')}" placeholder="搜索标题、说明、标签，甚至课件正文…">
    ${filters.category ? `<input type="hidden" name="category" value="${escapeHtml(filters.category)}">` : ''}
    ${filters.courseId ? `<input type="hidden" name="courseId" value="${escapeHtml(String(filters.courseId))}">` : ''}
  </form>
  <form class="inline-form" method="get" action="/materials">
    ${filters.keyword ? `<input type="hidden" name="q" value="${escapeHtml(filters.keyword)}">` : ''}
    <select class="input input--sm" name="courseId" onchange="this.form.submit()">
      <option value="">全部课程</option>
      ${courses.map((c) => `<option value="${c.id}"${String(filters.courseId) === String(c.id) ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
    </select>
  </form>
</div>

<div class="filter-tabs">
  ${CATEGORY_TABS.map((tab) => {
    const params = new URLSearchParams();
    if (tab.value) params.set('category', tab.value);
    if (filters.courseId) params.set('courseId', filters.courseId);
    if (filters.keyword) params.set('q', filters.keyword);
    const qs = params.toString();
    // 数字要按**分类**统计。以前这里查的是 stats.byKind（按文件类型统计的
    // ppt/pdf/…），拿它去比对分类键 courseware/assignment/… 永远匹配不上，
    // 于是标签上的数字一个都没显示出来，而且不报任何错。
    const count = tab.value === ''
      ? stats.total
      : (stats.byCategory?.find((k) => k.category === tab.value)?.count || 0);
    // is-active 管外观，aria-current 管读屏 —— 两者必须同源
    const active = filters.category === tab.value;
    return `<a class="filter-tab${active ? ' is-active' : ''}"${active ? ' aria-current="page"' : ''} href="/materials${qs ? `?${qs}` : ''}">${escapeHtml(tab.label)}${count ? ` <span class="tab-count">${count}</span>` : ''}</a>`;
  }).join('')}
</div>

${materials.length === 0
      ? emptyState({
        // 这一处直接挂在页面 h1 下面，标题层级要接 h2（默认的 h3 会跳级）
        level: 2,
        icon: 'folder',
        title: filters.keyword ? '没有找到匹配的资料' : '资料库还是空的',
        description: filters.keyword
          ? '试试别的关键词。标题、说明、标签和资料正文都会被搜索。'
          : '把老师发的课件传上来，之后不管在哪台设备上都能直接打开看，不用再翻微信/QQ 聊天记录。',
        action: `<button type="button" class="btn btn--primary" data-upload-material>${icon('upload', 17)}<span>上传资料</span></button>`,
      })
      : `<ul class="material-list">${materials.map((m) => materialRow(m, schoolVerified, backQuery, communityEnabled)).join('')}</ul>

${/* 批量公开（社区下线时不渲染）。作用范围是**当前筛选**（分类/课程），
     不是整个资料库 —— 资料库里常混着老师发的东西、带答案的、自己整理的笔记，
     一刀切全公开是这一屏里最容易出事的按钮。所以文案里明确写出
     「这一屏的 N 份」，并在点下去时再确认一次。 */ ''}
${communityEnabled ? `
<div class="bulk-bar" data-bulk-publish
     data-category="${escapeHtml(filters.category || '')}"
     data-course-id="${escapeHtml(String(filters.courseId || ''))}">
  <div class="bulk-bar__text">
    <strong>批量设置公开</strong>
    <span class="muted small">
      作用于<strong>这一屏的 ${materials.length} 份</strong>${scopeLabel}
      —— 想只公开某几份，先用上面的筛选缩到那一类。
    </span>
    ${/* 学校没选过时，这一排按钮点下去同样不会有任何人看到。
         不写这一句的话，「全部公开」看起来是个生效的操作。 */ ''}
    ${!schoolVerified ? `<span class="field__help" data-bulk-school-warning>
      ⚠️ 你的学校还没从名单里选过，<strong>现在公开谁也看不到</strong> ——
      先去<a href="/settings#system">设置</a>里选一所学校。
    </span>` : ''}
    ${!hasNickname ? `<span class="field__help" data-bulk-nickname-warning>
      ⚠️ 你还没起昵称，<strong>「全部公开」会被拒绝</strong> ——
      社区里只显示昵称和头像。先去<a href="/settings#system">设置</a>里填一个。
    </span>` : ''}
  </div>
  <div class="btn-row">
    <button type="button" class="btn btn--outline btn--sm" data-bulk-set="1">
      ${icon('users', 15)}<span>全部公开</span>
    </button>
    <button type="button" class="btn btn--outline btn--sm" data-bulk-set="0">
      <span>全部取消公开</span>
    </button>
  </div>
</div>
` : ''}`}

${storage?.lowSpace ? `
<div class="notice notice--warn mt-lg">
  <div class="notice__icon">${icon('alert', 18)}</div>
  <div class="notice__body">
    <strong>磁盘空间不多了</strong>
    <p>资料库已占用 ${escapeHtml(stats.totalLabel)}。建议清理一些不再需要的文件。</p>
  </div>
</div>` : ''}

${uploadFormTemplate}
${editFormTemplate}
`;

  return { title: '资料库', active: 'materials', body };
}

/**
 * 一行资料。
 *
 * 为什么不用卡片：卡片墙每份占 210px 宽 + 130px 高的预览区，一屏放不下几份。
 * 而翻课件时真正要做的是「在一堆文件里找到那一份」—— 靠文件名和课程，
 * 不是缩略图。列表一行一份，信息还更全（课程、类型、大小、更新时间都在）。
 *
 * ⚠️ 操作按钮放在 `<a>` **外面**：交互元素不能嵌套。放里面的话点「删除」
 * 会同时触发「打开这份资料」，键盘和读屏也会乱。
 */
function materialRow(m, schoolVerified = true, backQuery = '', communityEnabled = true) {
  // 分类（课件/作业/其他）和文件类型（演示文稿/PDF…）是**两回事**：
  // 前者是筛选用的维度，后者是"这是什么文件"。两个都有用，都放上。
  const metaParts = [m.categoryLabel, m.kindLabel, m.sizeLabel, m.updated_at?.slice(5, 10)]
    .filter(Boolean)
    .map((x) => escapeHtml(String(x)));

  // 公开徽标要说**实话**：学校没从名单里选过时，标成「同校可见」是假的
  //（sameSchool 对未验证的校名直接返回 false，同学一份都看不到）。
  // 所以那时候画一个黄色警告徽标，而不是一个让人安心的蓝色徽标。
  // 社区下线时整个不画 —— 公开这件事现在不存在。
  const publishedBadge = !communityEnabled || !m.published ? ''
    : schoolVerified
      ? `<span class="badge badge--primary" title="同校同学能看到并下载这份资料">${icon('users', 12)} 同校可见</span>`
      : `<span class="badge badge--warn" title="你的学校还没从名单里选过，现在谁也看不到这份资料。去设置里选一所学校就会立刻生效。">${icon('alert', 12)} 还没人能看到</span>`;

  return `<li class="material-row" data-material="${m.id}">
  <a class="material-row__link" href="/materials/${m.id}${backQuery}">
    <span class="material-row__icon">${m.kindIcon}</span>
    <span class="material-row__body">
      <span class="material-row__title" title="${escapeHtml(m.original_name)}">${escapeHtml(m.title)}</span>
      <span class="material-row__meta">
        ${m.course_name
      ? `<span class="dot" style="--dot-color:${escapeHtml(m.course_color || '#3a63e8')}"></span>${escapeHtml(m.course_name)}`
      : '未归类'}
        ${/* 这一段在手机上会被 CSS 藏掉（.material-row__meta-extra）：
             屏幕太窄，硬挤成两行反而更难扫。详情页里都有。 */ ''}
        <span class="material-row__meta-extra"> · ${metaParts.join(' · ')}</span>
      </span>
    </span>
    ${m.hasPdf ? '<span class="badge badge--success">PDF</span>' : ''}
    ${publishedBadge}
  </a>
  <span class="material-row__actions">
    <button type="button" class="btn btn--ghost btn--sm" data-edit-material="${m.id}"
            aria-label="编辑「${escapeHtml(m.title)}」的课程归属等信息">${icon('edit', 15)}<span>编辑</span></button>
    <button type="button" class="btn btn--ghost btn--sm btn--icon" data-delete-material="${m.id}"
            data-title="${escapeHtml(m.title)}" title="删除" aria-label="删除「${escapeHtml(m.title)}」">${icon('trash', 15)}</button>
  </span>
</li>`;
}

// ============================================================
// 预览页
// ============================================================

export function materialPreviewPage({
  user, material, siblings, textContent, officeData, editFormTemplate = '',
  isOwner = true, backHref = '/materials', backLabel = '返回资料库',
}) {
  // 预览有缺憾时要如实告诉用户，并且给一个「重新转换」的入口。
  //
  // 三种情况：
  //   failed          彻底失败
  //   slides + 有错误  图片只导出的一部分（PowerPoint 中途崩了）
  //   office          还是文字版（压根没转成 PDF/图片）
  //
  // 注意：文字版降级时 preview_status 仍然是 ready（文字确实抽出来了），
  // 所以以前这些情况全都不会显示重试按钮 —— 用户修好环境也无路可走，
  // 只能删掉重传。现在只要还处于降级状态就一直留着这个入口。
  const rebuildNotice = material.preview_status === 'failed'
    ? {
      title: '预览未完全生成',
      body: material.preview_error || '转换过程出了点问题。',
    }
    : material.previewMode === 'slides' && material.preview_error
      ? {
        title: '预览不完整',
        body: material.preview_error,
      }
      : material.previewMode === 'office'
        ? {
          title: '这个文件还是文字版预览',
          body: material.preview_error
            || '它还没能转换成 PDF，所以下面是抽取出来的文字和结构，没有原始排版。',
        }
        : null;
  const body = `
${pageHeader({
    title: material.title,
    subtitle: `${escapeHtml(material.original_name)} · ${escapeHtml(material.kindLabel)} · ${escapeHtml(material.sizeLabel)}`,
    // 看别人的资料时，面包屑的第一格应该是「校友社区」而不是「资料库」——
    // 点「资料库」会回到自己那堆文件，和眼前这份毫无关系，等于把人带丢。
    // 本人的话，第一格跟随「返回」的目标（筛过课程时就是那一屏）。
    breadcrumb: isOwner
      ? `<a href="${escapeHtml(backHref)}">资料库</a> ${icon('chevronRight', 12)} ${escapeHtml(material.title)}`
      : `<a href="/community">校友社区</a> ${icon('chevronRight', 12)} ${escapeHtml(material.title)}`,
    back: { href: backHref, label: backLabel },
    actions: `
      <a class="btn btn--outline btn--sm" href="/materials/${material.id}/raw?download=1">${icon('download', 16)}<span>下载原件</span></a>
      ${material.pdf_name ? `<a class="btn btn--outline btn--sm" href="/materials/${material.id}/pdf?download=1">${icon('download', 16)}<span>下载 PDF</span></a>` : ''}
      ${/* 编辑只有本人能用 —— 后端所有改资料的接口都带 user_id 校验，
           同校同学点了只会失败。摆在别人面前等于在骗人，所以直接不渲染。 */ ''}
      ${isOwner ? `<button type="button" class="btn btn--outline btn--sm" data-edit-material="${material.id}">${icon('edit', 16)}<span>编辑</span></button>` : ''}
      ${material.canPreview
        // 默认 hidden：这个按钮要 JavaScript 才管用，没有 JS 时不该摆一个按不动的按钮。
        // app.js 的 initMaterialViewer() 会把它显示出来。
        ? `<button type="button" class="btn btn--outline btn--sm" data-viewer-fullscreen hidden>${icon('expand', 16)}<span>全屏</span></button>`
        : ''}`,
  })}

<div class="preview-layout">
  <div class="preview-main" data-preview-main>
    ${renderPreview(material, textContent, officeData)}
    <button type="button" class="viewer-exit" data-viewer-exit>
      ${icon('compress', 15)}<span>退出全屏</span>
    </button>
  </div>

  <aside class="preview-side">
    ${card({
    title: '资料信息',
    body: `<dl class="kv">
      <dt>所属课程</dt><dd>${material.course_name ? `<a href="/courses/${material.course_id}">${escapeHtml(material.course_name)}</a>` : '<span class="muted">未归类</span>'}</dd>
      <dt>分类</dt><dd>${escapeHtml(categoryLabel(material.category))}</dd>
      ${material.week ? `<dt>周次</dt><dd>第 ${material.week} 周</dd>` : ''}
      ${material.slide_count ? `<dt>页数</dt><dd>${material.slide_count} 页</dd>` : ''}
      ${material.source ? `<dt>来源</dt><dd>${escapeHtml(material.source)}</dd>` : ''}
      <dt>文件类型</dt><dd>${escapeHtml(material.kindLabel)}</dd>
      <dt>大小</dt><dd>${escapeHtml(material.sizeLabel)}</dd>
      <dt>上传时间</dt><dd>${escapeHtml(material.created_at || '')}</dd>
      ${material.tags ? `<dt>标签</dt><dd>${material.tags.split(',').map((t) => `<span class="tag">${escapeHtml(t.trim())}</span>`).join('')}</dd>` : ''}
    </dl>
    ${material.description ? `<div class="prose mt-sm">${nl2br(material.description)}</div>` : ''}`,
  })}

    ${rebuildNotice ? `
      <div class="notice notice--warn notice--compact">
        <div class="notice__icon">${icon('alert', 16)}</div>
        <div class="notice__body">
          <strong>${escapeHtml(rebuildNotice.title)}</strong>
          <p class="small">${escapeHtml(rebuildNotice.body)}</p>
          ${isOwner ? `<button type="button" class="btn btn--outline btn--sm" data-rebuild-preview="${material.id}">${icon('refresh', 14)}<span>重新转换</span></button>` : ''}
        </div>
      </div>` : ''}

    ${siblings.length ? card({
      title: '同课程资料',
      body: `<ul class="side-list">${siblings.map((s) => `
        <li><a href="/materials/${s.id}"><span class="side-list__icon">${s.kindIcon}</span><span>${escapeHtml(s.title)}</span></a></li>`).join('')}</ul>`,
    }) : ''}
  </aside>
</div>

${editFormTemplate}
`;

  return { title: material.title, active: 'materials', body, wide: true };
}

/** 依据类型选择预览组件 */
function renderPreview(material, textContent, officeData) {
  const mode = material.previewMode;

  if (mode === 'pdf') {
    // 用 <iframe> 交给浏览器内置的 PDF 阅读器：
    // 支持缩放、翻页、全文检索、打印，而且零 JavaScript 依赖。
    //
    // 但 iPhone / iPad 上的 Safari 是例外：内嵌 PDF 它只渲染第一页，
    // 而且**不给滚动**（不是「没加载完」，就是苹果的限制）。
    // 用户看到的是一份「只有一页的课件」，很容易以为是文件坏了。
    //
    // 所以这里额外准备一块提示，由 app.js 认出 iOS 之后再显示。
    // 默认带 hidden 属性：桌面浏览器不需要这条提示，
    // 而「隐藏」这件事靠的是 app.css 基础层那条 [hidden] { display: none !important } ——
    // 单靠 hidden 属性是不够的，作者样式里任何 display 都会盖掉浏览器默认的 display: none。
    return `<div class="viewer viewer--pdf">
  <div class="viewer__notice" data-ios-pdf-notice hidden>
    <div class="viewer__notice-icon">${icon('alert', 16)}</div>
    <div class="viewer__notice-body">
      <strong>在 iPhone / iPad 上，这里只会显示第一页</strong>
      <p>这是苹果 Safari 对网页内嵌 PDF 的限制，跟文件本身没关系。想看完整内容和翻页，请用下面的按钮打开 —— 会交给系统自带的 PDF 阅读器，缩放、翻页、搜索都正常。</p>
      <a class="btn btn--primary btn--sm" href="/materials/${material.id}/pdf" target="_blank" rel="noopener">${icon('external', 14)}<span>在新标签页打开</span></a>
    </div>
  </div>
  <iframe class="viewer__frame" src="/materials/${material.id}/pdf#view=FitH" title="${escapeHtml(material.title)}"></iframe>
  <div class="viewer__fallback">
    如果你的浏览器没有显示上面的内容，<a href="/materials/${material.id}/pdf" target="_blank" rel="noopener">点此在新标签页打开</a>
    或 <a href="/materials/${material.id}/pdf?download=1">下载 PDF</a>。
  </div>
</div>`;
  }

  if (mode === 'slides') {
    const count = material.slideImageCount || material.slide_count || 0;
    const pages = Array.from({ length: count }, (_, i) => i + 1);
    return `<div class="viewer viewer--slides">
  <div class="viewer__hint">
    共 ${count} 页，每页都是原始排版。点任意一页可以放大翻看。
  </div>
  <ol class="slide-deck"
      data-slide-deck
      data-slide-base="/materials/${material.id}/slide"
      data-slide-total="${count}">
    ${pages.map((n) => `<li class="slide-deck__item">
      <a class="slide-deck__link" href="/materials/${material.id}/slide/${n}"
         data-slide-viewer="${n}" target="_blank" rel="noopener">
        <img class="slide-deck__img" src="/materials/${material.id}/slide/${n}"
             alt="第 ${n} 页" loading="${n <= 2 ? 'eager' : 'lazy'}" decoding="async">
      </a>
      <span class="slide-deck__no">${n}</span>
    </li>`).join('')}
  </ol>
  <div class="viewer__fallback">
    图片是逐页导出的，因此不支持 PDF 那样的全文检索。想要原样文件请
    <a href="/materials/${material.id}/raw?download=1">下载原件</a>。
  </div>
</div>`;
  }

  if (mode === 'image') {
    return `<div class="viewer viewer--image">
  <a href="/materials/${material.id}/raw" target="_blank" rel="noopener" title="点击查看原图">
    <img src="/materials/${material.id}/raw" alt="${escapeHtml(material.title)}">
  </a>
</div>`;
  }

  if (mode === 'video') {
    return `<div class="viewer viewer--media">
  <video src="/materials/${material.id}/raw" controls preload="metadata" playsinline></video>
</div>`;
  }

  if (mode === 'audio') {
    return `<div class="viewer viewer--media">
  <audio src="/materials/${material.id}/raw" controls preload="metadata"></audio>
</div>`;
  }

  if (mode === 'text') {
    return `<div class="viewer viewer--text">
  <pre class="text-view">${escapeHtml(textContent || '（文件是空的）')}</pre>
</div>`;
  }

  if (mode === 'office') {
    return renderOfficePreview(material, officeData, textContent);
  }

  return emptyState({
    icon: 'folder',
    title: '这个格式无法在网页里预览',
    description: `${escapeHtml(material.kindLabel)}文件需要下载后用本地软件打开。`,
    action: `<a class="btn btn--primary" href="/materials/${material.id}/raw?download=1">${icon('download', 17)}<span>下载文件</span></a>`,
  });
}

/**
 * 网页版 Office 预览：PPT 按页渲染，Word 按段落渲染。
 */
function renderOfficePreview(material, officeData, textContent) {
  const banner = `
<div class="notice notice--info notice--compact">
  <div class="notice__icon">${icon('alert', 16)}</div>
  <div class="notice__body">
    <strong>这是网页版预览</strong>
    <p class="small">
      本机没有可用的 Office 转换器，所以这里显示的是从文件里提取出来的文字内容，<strong>排版和图片不会显示</strong>。
      想要看到和原件一模一样的效果，请 <a href="/materials/${material.id}/raw?download=1">下载原件</a>，
      或在设置页检查转换器配置。
    </p>
  </div>
</div>`;

  if (officeData?.slides?.length) {
    return `${banner}
<div class="slides">
  ${officeData.slides.map((slide) => {
    // office.js 的 texts 里包含标题形状的文字，这里要去重，
    // 否则预览页会把标题显示两遍
    const title = String(slide.title || '').trim();
    const bodyTexts = (slide.texts || [])
      .map((t) => String(t || '').trim())
      .filter((t) => t && t !== title);

    return `
    <section class="slide">
      <div class="slide__num">第 ${slide.index} 页</div>
      ${title ? `<h3 class="slide__title">${escapeHtml(title)}</h3>` : ''}
      <div class="slide__body">
        ${bodyTexts.map((t) => `<p>${escapeHtml(t)}</p>`).join('') || '<p class="muted">（这一页没有文字内容）</p>'}
      </div>
      ${slide.notes ? `<div class="slide__notes"><strong>讲者备注：</strong>${escapeHtml(slide.notes)}</div>` : ''}
    </section>`;
  }).join('')}
</div>`;
  }

  if (officeData?.blocks?.length) {
    return `${banner}
<div class="doc-view">
  ${officeData.blocks.map((block) => {
    if (block.type === 'heading') {
      const level = Math.min(Number(block.level) || 1, 4);
      return `<h${level + 1} class="doc-view__heading">${escapeHtml(block.text)}</h${level + 1}>`;
    }
    if (block.type === 'table') {
      return `<table class="table table--compact">${(block.rows || []).map((row, i) => `
        <tr>${row.map((cell) => (i === 0 ? `<th>${escapeHtml(cell)}</th>` : `<td>${escapeHtml(cell)}</td>`)).join('')}</tr>`).join('')}</table>`;
    }
    if (block.type === 'listItem') {
      // office.js 给出了 ordered 字段（来自 word/numbering.xml 的编号格式判断）
      const marker = block.ordered === false ? '•' : '1.';
      return `<p class="doc-view__li">${marker} ${escapeHtml(block.text)}</p>`;
    }
    return block.text ? `<p class="doc-view__p">${escapeHtml(block.text)}</p>` : '';
  }).join('')}
</div>`;
  }

  if (officeData?.sheets?.length) {
    return `${banner}
<div class="sheet-view">
  ${officeData.sheets.map((sheet) => `
    <section class="sheet">
      <h3 class="sheet__name">${escapeHtml(sheet.name)}</h3>
      <div class="sheet__scroll">
        <table class="table table--compact table--grid">
          ${(sheet.rows || []).slice(0, 300).map((row, i) => `
            <tr>${row.map((cell) => (i === 0 ? `<th>${escapeHtml(cell)}</th>` : `<td>${escapeHtml(cell)}</td>`)).join('')}</tr>`).join('')}
        </table>
      </div>
      ${(sheet.rows || []).length > 300 ? '<p class="muted small">只显示前 300 行。</p>' : ''}
    </section>`).join('')}
</div>`;
  }

  // 完全抽不出结构，退回纯文本
  return `${banner}
<div class="viewer viewer--text">
  <pre class="text-view">${escapeHtml(textContent || '（没有提取到可显示的内容，请下载原件查看）')}</pre>
</div>`;
}

// ============================================================
// 上传表单模板
// ============================================================

export function renderUploadForm({ courses, maxUploadMB, currentCourseId }) {
  return `<template id="upload-form-template">
  <form class="form" data-upload-form enctype="multipart/form-data">
    <div class="dropzone" data-dropzone>
      <div class="dropzone__icon">${icon('upload', 28)}</div>
      <p class="dropzone__title">把文件拖到这里，或点击选择</p>
      <p class="dropzone__hint">支持 PDF、PPT、Word、Excel、图片、音视频、文本和压缩包，单个文件最大 ${maxUploadMB} MB</p>
      <input type="file" name="files" multiple class="dropzone__input" data-file-input hidden>
      <button type="button" class="btn btn--outline btn--sm" data-browse>选择文件</button>
    </div>

    <div class="file-queue" data-file-queue hidden></div>

    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="uf_course">归属课程</label>
        <select id="uf_course" class="input" name="courseId">
          <option value="">暂不归类</option>
          ${courses.map((c) => `<option value="${c.id}"${String(currentCourseId) === String(c.id) ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="uf_category">分类</label>
        <select id="uf_category" class="input" name="category">
          ${categoryOptions(DEFAULT_MATERIAL_CATEGORY)}
        </select>
      </div>
      <div class="field field--narrow">
        <label class="field__label" for="uf_week">周次</label>
        <input id="uf_week" class="input" type="number" name="week" min="1" max="30" placeholder="如 5">
      </div>
    </div>

    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="uf_source">来源</label>
        <input id="uf_source" class="input" name="source" placeholder="例如：老师课堂发布 / 学习通 / 教材配套">
      </div>
      <div class="field field--grow">
        <label class="field__label" for="uf_tags">标签</label>
        <input id="uf_tags" class="input" name="tags" placeholder="用逗号分隔，如：重点,期末复习">
      </div>
    </div>

    <p class="field__help">标题默认取文件名，上传后可以逐个修改。</p>

    <div class="form__actions">
      <button type="button" class="btn btn--ghost" data-modal-close>取消</button>
      <button type="submit" class="btn btn--primary" data-submit disabled>${icon('upload', 16)}<span>开始上传</span></button>
    </div>
  </form>
</template>`;
}

// ============================================================
// 编辑资料表单
// ============================================================

export function renderMaterialEditForm({
  courses,
  schoolVerified = true,
  hasNickname = true,
  // 社区下线时，编辑表单里那个「公开给同校同学」的勾选格整个不渲染。
  // 数据里的 published 字段原样保留；重新上线时会一起回来。
  communityEnabled = true,
}) {
  return `<template id="material-edit-template">
  <form class="form" data-material-edit-form>
    <input type="hidden" name="id">
    <div class="field">
      <label class="field__label" for="me_title">标题<span class="field__req">*</span></label>
      <input id="me_title" class="input" name="title" required>
    </div>
    <div class="form__row">
      <div class="field field--grow">
        <label class="field__label" for="me_course">归属课程</label>
        <select id="me_course" class="input" name="courseId">
          <option value="">暂不归类</option>
          ${courses.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="me_category">分类</label>
        <select id="me_category" class="input" name="category">
          ${categoryOptions(DEFAULT_MATERIAL_CATEGORY)}
        </select>
      </div>
      <div class="field field--narrow">
        <label class="field__label" for="me_week">周次</label>
        <input id="me_week" class="input" type="number" name="week" min="1" max="30">
      </div>
    </div>
    <div class="field">
      <label class="field__label" for="me_tags">标签</label>
      <input id="me_tags" class="input" name="tags" placeholder="用逗号分隔">
    </div>
    <div class="field">
      <label class="field__label" for="me_desc">说明</label>
      <textarea id="me_desc" class="input input--area" name="description" rows="3"></textarea>
    </div>
    ${communityEnabled ? `
    ${/* ⚠️ 默认**不勾**，而且是每份资料单独设。
         用户在需求里就说清了：有些资料不适合公开（老师的东西、带答案的、
         自己整理的笔记），所以不能给一个"整个资料库一刀切"的开关。 */ ''}
    <div class="field">
      <label class="checkbox-row">
        <input type="checkbox" name="published" value="1" id="me_published">
        <span>
          <strong>公开给同校同学</strong>
          <span class="field__help">
            勾上之后，<strong>和你同一所学校</strong>的同学能在校友社区里看到这份资料，
            也能下载原文件。别的学校的人看不到，没登录的人更看不到。
            默认不公开，每份资料单独设。
          </span>
          ${/* ⚠️ 学校没从名单里选过时，这个开关勾了是**确定无效**的
               （sameSchool 对未验证的校名直接 false），必须在勾之前就说清楚，
                不能等用户勾完、发现没人看得到才明白。
                注意这里**不禁用**开关：先勾上、以后选好学校就立刻生效，
                是个合理的用法（"先整理、后公开"），只是不能让人以为现在就可见。 */ ''}
          ${!schoolVerified ? `<span class="field__help field__help--warn" data-pub-school-warning>
            ⚠️ 你的学校还没<strong>从名单里选过</strong>，所以现在勾上<strong>谁也看不到</strong>。
            去<a href="/settings#system">设置 → 个人资料</a>里选一所学校，
            已经勾上的会立刻生效 —— 不用回来重勾。
          </span>` : ''}
          ${/* ⚠️ 没昵称时**直接不给公开**（服务端 publishBlocker 会拦）。
               和上面学校那条不一样：学校那条只警告，这条是硬拦 ——
               因为没昵称坏掉的是**别人**看到的东西（同学看到
               「（没填昵称）」+ 问号头像，不知道是谁给的），
               而学校没选只影响"你自己暂时没生效"。 */ ''}
          ${!hasNickname ? `<span class="field__help field__help--warn" data-pub-nickname-warning>
            ⚠️ 你还没起昵称，所以<strong>现在还不能公开</strong> ——
            社区里只显示昵称和头像，没有昵称的话同学不知道这份东西是谁给的。
            去<a href="/settings#system">设置 → 个人资料</a>里填一个（一个字段的事）。
          </span>` : ''}
        </span>
      </label>
    </div>
` : ''}
    <div class="form__actions">
      <button type="button" class="btn btn--ghost" data-modal-close>取消</button>
      <button type="submit" class="btn btn--primary">保存</button>
    </div>
  </form>
</template>`;
}
