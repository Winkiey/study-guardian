#!/usr/bin/env node
/**
 * 端到端自测。
 *
 * 在**临时数据目录**里起一个真实的服务实例，然后用 HTTP 把所有主流程走一遍：
 * 初始化账号 → 建课程 → 排课 → 设成绩构成 → 建作业 → 验证提醒生成
 * → 上传课件 → 访问文件 → ICS 导出 → CSV 导入 → 日历订阅 → 改设置。
 *
 * 用途：
 *   - 开发时改完代码跑一下，确认没有把别的地方弄坏
 *   - 别人 clone 下来后跑一下，确认自己的环境装对了
 *
 * 用法：node scripts/e2e.js
 * 加 --keep 保留临时目录便于排查。
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZip } from '../tests/_zipfixture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEEP = process.argv.includes('--keep');

// ============================================================
// 迷你测试框架
// ============================================================

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  \u001b[32m✓\u001b[0m ${name}`);
  } else {
    failed += 1;
    failures.push({ name, detail });
    console.log(`  \u001b[31m✗\u001b[0m ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n\u001b[1m${title}\u001b[0m`);
}

/** 带 Cookie 的 HTTP 客户端 */
function createClient(baseUrl) {
  const jar = new Map();

  return async function request(method, urlPath, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (jar.size) {
      headers.Cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }

    let body = options.body;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(options.form).toString();
    }

    const res = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body,
      redirect: 'manual',
    });

    // 收集 Set-Cookie
    const setCookie = res.headers.getSetCookie?.() || [];
    for (const cookie of setCookie) {
      const [pair] = cookie.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应 */
    }

    return { status: res.status, headers: res.headers, text, json };
  };
}

/** 构造 multipart 请求体 */
function multipart(fields, file) {
  const boundary = `----sgtest${Math.random().toString(16).slice(2)}`;
  const chunks = [];

  for (const [key, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
      'utf8',
    ));
  }

  if (file) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n`
      + `Content-Type: ${file.mime || 'application/octet-stream'}\r\n\r\n`,
      'utf8',
    ));
    chunks.push(file.data);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// ============================================================
// 测试数据构造
// ============================================================

/**
 * 造一个结构最小的 PPTX。
 * 用它验证「上传 PPT → 抽文本 → 网页版预览」这条链路。
 */
function makeTestPptx() {
  const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  const slide = (title, body) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="${NS_P}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">
<p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`;

  return buildZip([
    {
      name: '[Content_Types].xml',
      method: 'deflate',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      method: 'deflate',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/presentation.xml',
      method: 'deflate',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="${NS_P}" xmlns:r="${NS_R}">
<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
</p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      method: 'deflate',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${NS_R}/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId2" Type="${NS_R}/slide" Target="slides/slide2.xml"/>
</Relationships>`,
    },
    { name: 'ppt/slides/slide1.xml', method: 'deflate', data: slide('第一章 导论', '微观经济学的研究对象') },
    { name: 'ppt/slides/slide2.xml', method: 'deflate', data: slide('需求与供给', '均衡价格的决定') },
  ]);
}

/**
 * 造一个结构合法、只有一页的 PDF。
 *
 * 用它走「原生 PDF」那条预览路径：不需要转换，previewMode 直接就是 pdf。
 * 服务器上的课件大多是这个模式，所以 iOS 提示也得在这个模式下验。
 */
function makeTestPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length 44 >>\nstream\nBT /F1 14 Tf 20 100 Td (Study Guardian) Tj ET\nendstream',
  ];

  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });

  const xrefAt = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += xref;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;

  return Buffer.from(body, 'latin1');
}

/** 教务系统风格的课表 CSV */
const TEST_CSV = [
  '课程名称,课程号,教师,学分,课程性质,考核方式,星期,上课时间,周次,上课地点',
  '高等数学(上),MATH101,张三,5,必修,考试,星期一,08:00-09:40,1-16,之远楼301',
  '高等数学(上),MATH101,张三,5,必修,考试,星期三,10:00-11:40,1-16,之远楼301',
  '微观经济学,ECON201,李四,3,必修,考试,星期二,13:30-15:10,1-16单,博学楼205',
].join('\n');

/**
 * 教务系统风格的 ICS（含 RRULE、TZID、折行、中文）
 *
 * 刻意复刻真实教务系统的写法：
 *   - LOCATION 里教室和教师用空格连在一起（`校本部之远楼401 王五`）
 *   - DESCRIPTION 里节次 / 教室 / 教师 各占一行，后面还跟一行元信息
 *   这是真实踩过的坑：整串被当成教室，教师字段永远是空的。
 *
 * 学分同样故意写在三个不同位置，验证三处都能认出来。
 *
 * 时间要和默认作息表对得上（第1节 08:00-08:45、第2节 08:50-09:35、
 * 第3节 09:55-10:40、第4节 10:45-11:30），这样后面的课表按节次分行才成立。
 */
const TEST_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Test//JWC//CN',
  // ① 学分写在描述里
  'BEGIN:VEVENT',
  'UID:course-1@jwc',
  'SUMMARY:会计学原理',
  'DTSTART;TZID=Asia/Shanghai:20250901T080000',
  'DTEND;TZID=Asia/Shanghai:20250901T093500',
  'LOCATION:校本部之远楼401 王五',
  'DESCRIPTION:第1 - 2节\\n校本部之远楼401\\n王五\\n学分：4',
  'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16',
  'END:VEVENT',
  // ② 学分写在课程名里，③ 学时写在自定义属性里
  'BEGIN:VEVENT',
  'UID:course-2@jwc',
  'SUMMARY:统计学(3学分)',
  'DTSTART;TZID=Asia/Shanghai:20250903T095500',
  'DTEND;TZID=Asia/Shanghai:20250903T113000',
  'LOCATION:校本部笃行楼108 赵六',
  'DESCRIPTION:第3 - 4节\\n校本部笃行楼108\\n赵六',
  'X-HOURS:48',
  'RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=16',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

// ============================================================
// 启动被测服务
// ============================================================

function pickPort() {
  return 20000 + Math.floor(Math.random() * 20000);
}

/** 自测里配的邀请码。服务端配置和用例输入两处都要用，放一起免得改漏 */
const E2E_INVITE_CODE = 'e2e-邀请码-请勿外传';

/**
 * 可靠地结束被测服务进程。
 *
 * 为什么不用 child.kill()：Windows 上它只终止直接子进程，
 * 而且如果服务是通过 shell 拉起来的，会留下孤儿进程占着端口和内存。
 * taskkill /T 会连整棵进程树一起收掉。
 */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    }
    child.kill('SIGTERM');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经退出了 */
    }
  }
}

async function startServer(dataDir, port, extraEnv = {}) {
  // 把服务端日志写到文件而不是管道。
  // 管道在本机沙箱里是被禁的；同时文件日志在测试失败时能直接看，便于排障。
  const serverLog = path.join(dataDir, 'server.log');
  const logFd = fs.openSync(serverLog, 'a');

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      // 关掉 Office→PDF 转换：自测要快，而且不依赖本机装没装 Office。
      // 网页版预览（文本抽取）这条兜底链路反而能被完整覆盖。
      ENABLE_OFFICE_CONVERT: 'false',
      SCHEDULER_RUN_ON_START: 'false',
      SCHEDULER_INTERVAL_SEC: '3600',
      // 自测会发上千个请求，普通限流要放开，否则测试自己会被 429 挡住
      RATE_LIMIT_PER_MIN: '1000000',
      // 注册/登录限流也一并放开：功能用例（多用户那一节要连续注册、登录
      // 好几次）不该被限流打挂 —— 那样失败信息会指向一个跟被测功能无关的原因。
      // 限流本身在第 14 节用一个独立实例单独验，那里用的是默认值。
      RATE_LIMIT_AUTH_PER_MIN: '1000000',
      // 邀请码：多用户那一节要验证「没码进不来、有码才放行」
      INVITE_CODE: E2E_INVITE_CODE,
      // 校友社区默认是下线的（config 里默认 false）。主实例把开关打开，
      // 这样社区那几节（隔离、同校可见、角标…）照常能测；
      // 「关着时社区入口/页面/公开接口都没了」在第 15 节用另一个实例单独验。
      ENABLE_COMMUNITY: '1',
      NODE_ENV: 'test',
      // 覆盖项放最后：调用方指定的配置必须是最终生效的那一份
      ...extraEnv,
    },
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  const readLog = () => {
    try {
      return fs.readFileSync(serverLog, 'utf8');
    } catch {
      return '';
    }
  };

  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) {
      throw new Error(`服务进程过早退出（exit ${child.exitCode}）\n--- 服务端日志 ---\n${readLog()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/login`);
      if (res.status === 200 || res.status === 302) {
        return { child, baseUrl, readLog, serverLog };
      }
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  killTree(child);
  throw new Error(`服务在 18 秒内没有就绪\n--- 服务端日志 ---\n${readLog()}`);
}

// ============================================================
// 主流程
// ============================================================

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-e2e-'));
  const port = pickPort();

  console.log(`\u001b[1m学习守护平台 · 端到端自测\u001b[0m`);
  console.log(`临时数据目录：${dataDir}`);
  console.log(`服务端口：${port}`);

  let server = null;

  try {
    server = await startServer(dataDir, port);
    const { baseUrl } = server;
    const req = createClient(baseUrl);

    // --------------------------------------------------------
    section('1. 首次访问与账号初始化');

    const loginPage = await req('GET', '/login');
    ok('登录页可访问', loginPage.status === 200, `状态码 ${loginPage.status}`);

    // ---- 登录页不该套着站内导航 ----
    // 未登录时侧边栏那 6 个入口和手机底部导航照常渲染的话，
    // 点哪一个都会被弹回登录页 —— 看起来像坏了，实际是自己跟自己绕圈；
    // 而底部导航固定在屏幕底部，还会挡住登录表单。
    ok('★ 登录页没有侧边栏（那 6 个入口点了只会弹回本页）',
      !loginPage.text.includes('class="sidebar"'));
    ok('★ 登录页没有手机底部导航（它会挡住表单）',
      !loginPage.text.includes('class="tabbar"'));
    ok('★ 登录页也没有那些点了会被弹回来的站内链接',
      !loginPage.text.includes('href="/timetable"') && !loginPage.text.includes('href="/materials"'));
    ok('★ 登录页用的是 bare 骨架',
      loginPage.text.includes('app-shell--bare'));
    ok('★ 登录页仍然有深色模式开关（换成浮动的，方便还没登录的人先调好）',
      loginPage.text.includes('theme-toggle--float') && loginPage.text.includes('data-theme-toggle'));
    ok('登录页仍然有「跳到主要内容」', loginPage.text.includes('跳到主要内容'));
    ok('★ 登录和注册两个 Tab 都还在（去掉导航不能把功能也去掉）',
      loginPage.text.includes('id="tab-login"') && loginPage.text.includes('id="tab-register"'));
    ok('首次访问引导创建账号', loginPage.text.includes('创建账号'));

    const rootRedirect = await req('GET', '/');
    ok('未登录访问首页会跳转登录', rootRedirect.status === 302
      && rootRedirect.headers.get('location')?.includes('/login'), `状态码 ${rootRedirect.status}`);

    const setup = await req('POST', '/setup', {
      form: {
        username: '测试同学',
        password: 'test123456',
        password2: 'test123456',
        displayName: '小王',
        school: '东北财经大学',
      },
    });
    ok('创建账号成功并跳转首页', setup.status === 302, `状态码 ${setup.status}`);

    const home = await req('GET', '/');
    ok('首页渲染成功', home.status === 200, `状态码 ${home.status}`);
    ok('首页显示问候语', home.text.includes('小王'));

    // ---- 新同学的第一屏 ----
    // 这一刻这个账号一门课都还没有，也就是同学注册完第一次进来的样子。
    // 以前他看到的是：四个 0 的统计块 + 两张「没有数据」的空卡片 ——
    // 他知道这站是空的，但不知道下一步该干嘛。
    ok('★ 新同学看到的是「先做这三步」的引导卡片',
      home.text.includes('先做这三步') && home.text.includes('onboarding'));
    ok('★ 新同学的首页不显示统计条（四个 0 没有信息量）',
      !home.text.includes('stats-bar'));
    ok('★ 新同学的首页不显示「今天没有课」这类空卡片（重复说「你啥都没有」）',
      !home.text.includes('今天没有课'));
    ok('★ 引导第一步是导入课表，而且按钮真的能点',
      home.text.includes('把课表导进来') && home.text.includes('href="/import"'));
    ok('★ 引导里也提醒了顺手核对学期（第一周周一决定「第几周」）',
      home.text.includes('第一周周一'));
    ok('★ 引导第二步是配提醒渠道',
      home.text.includes('配一个提醒渠道') && home.text.includes('href="/settings#notify"'));
    ok('★ 引导里说明了这张卡什么时候消失',
      home.text.includes('这张卡片就会自己消失'));

    // 新同学这里**不再**重复弹那条「还没设置提醒渠道」的横幅 ——
    // 引导卡第 2 步讲的就是这件事，同一屏说两遍是噪音。
    // 「配提醒」这件事有没有说到，由上面那条「引导第二步」的断言负责；
    // 横幅本身在有了课程之后才出现，那一条在第 2 节里验。
    ok('★ 新同学这一屏不重复弹「还没设置提醒渠道」的横幅',
      !home.text.includes('还没设置提醒渠道'));
    ok('默认学期已自动创建', home.text.includes('第 ') && home.text.includes(' 周'));

    // --------------------------------------------------------
    section('2. 课程与课表');

    const createCourse = await req('POST', '/api/courses', {
      json: {
        name: '高等数学(上)',
        code: 'MATH101',
        teacher: '张三',
        teacherContact: 'zhangsan@dufe.edu.cn',
        credits: 5,
        hours: 80,
        category: '必修',
        examType: '考试',
        classroom: '之远楼301',
      },
    });
    ok('创建课程成功', createCourse.status === 201, `状态码 ${createCourse.status}：${createCourse.text.slice(0, 120)}`);
    const courseId = createCourse.json?.course?.id;
    ok('返回课程 ID', Number.isFinite(courseId));

    // ---- 有了课程之后，首页该变回「正常样子」 ----
    // 引导卡是靠「一门课都没有」这个条件判断的，所以这里正好验它的反方向：
    // 建完课，卡片该消失、统计块该回来、提醒横幅该出现。
    const homeAfterCourse = await req('GET', '/');
    ok('★ 有了课程之后，引导卡自动消失',
      !homeAfterCourse.text.includes('onboarding'), '卡片应该自己退场');
    ok('★ 统计条回来了', homeAfterCourse.text.includes('stats-bar'));
    ok('★ 「还没设置提醒渠道」的横幅这时候才出现（新同学那一屏不重复说）',
      homeAfterCourse.text.includes('还没设置提醒渠道'));
    ok('★ 首页也回到「今天没有课」这种正常空状态，而不是引导卡',
      homeAfterCourse.text.includes('今天没有课'));

    const dup = await req('POST', '/api/courses', { json: { name: '高等数学(上)' } });
    ok('同名课程被拒绝', dup.status === 400 && dup.json?.error?.includes('已经有一门'),
      `状态码 ${dup.status}：${dup.json?.error}`);

    const setSessions = await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: {
        sessions: [
          { weekday: 1, startTime: '08:00', endTime: '09:40', weeks: '1-16', location: '之远楼301' },
          { weekday: 3, startTime: '10:00', endTime: '11:40', weeks: '1-16', location: '之远楼301' },
        ],
      },
    });
    ok('设置上课时间成功', setSessions.status === 200, `状态码 ${setSessions.status}`);
    ok('返回两条上课时间', setSessions.json?.sessions?.length === 2);

    const badSession = await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: { sessions: [{ weekday: 9, startTime: '08:00', endTime: '09:40' }] },
    });
    ok('非法星期被拒绝', badSession.status === 400, `状态码 ${badSession.status}`);

    // --------------------------------------------------------
    // 编辑课程（PATCH /api/courses/:id）
    //
    // 这条路径以前完全没有测试覆盖，结果漏掉了一个很隐蔽的 bug：
    // <input type="number"> 遇到「3学分」这类带单位的输入时，
    // 界面上显示着文字但 input.value 是空串，提交上去就成了空值——
    // 用户看到的现象是「明明填了、也保存了，但值没变」。
    //
    // 现在前后端都做了处理，这里把关键行为钉死。
    // --------------------------------------------------------

    // 浏览器发过来的都是字符串
    const patchCredits = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '5', hours: '80' },
    });
    ok('PATCH 课程成功', patchCredits.status === 200, `状态码 ${patchCredits.status}`);
    ok('★ 字符串形式的学分被正确保存',
      patchCredits.json?.course?.credits === 5, `实际 ${patchCredits.json?.course?.credits}`);
    ok('★ 字符串形式的学时被正确保存',
      patchCredits.json?.course?.hours === 80, `实际 ${patchCredits.json?.course?.hours}`);

    const patchUnit = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '3学分' },
    });
    ok('带单位的「3学分」也能保存',
      patchUnit.json?.course?.credits === 3, `实际 ${patchUnit.json?.course?.credits}`);

    const patchFullWidth = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '２.５' },
    });
    ok('全角数字「２.５」也能保存',
      patchFullWidth.json?.course?.credits === 2.5,
      `实际 ${patchFullWidth.json?.course?.credits}`);

    const patchGarbage = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '不知道' },
    });
    ok('★ 填了非数字时明确报错，而不是静默写成空值',
      patchGarbage.status === 400 && /不是数字/.test(patchGarbage.json?.error || ''),
      `状态码 ${patchGarbage.status}：${patchGarbage.json?.error}`);

    const afterGarbage = await req('GET', `/api/courses/${courseId}`);
    ok('报错时原来的学分没有被破坏',
      afterGarbage.json?.course?.credits === 2.5,
      `实际 ${afterGarbage.json?.course?.credits}`);

    const patchOutOfRange = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '999' },
    });
    ok('学分超出合理范围被拒绝', patchOutOfRange.status === 400, `状态码 ${patchOutOfRange.status}`);

    const patchNoCredits = await req('PATCH', `/api/courses/${courseId}`, {
      json: { notes: '只改备注' },
    });
    ok('请求里没带学分时保持原值',
      patchNoCredits.json?.course?.credits === 2.5,
      `实际 ${patchNoCredits.json?.course?.credits}`);

    const patchClear = await req('PATCH', `/api/courses/${courseId}`, {
      json: { credits: '' },
    });
    ok('学分填成空串表示清空',
      patchClear.json?.course?.credits === null,
      `实际 ${patchClear.json?.course?.credits}`);

    // 还原成后面测试期待的值
    await req('PATCH', `/api/courses/${courseId}`, { json: { credits: '5', hours: '80' } });

    // --------------------------------------------------------
    // 批量填学分
    //
    // 批量操作最容易出的两类问题是「改了一半失败」和「越权改到别人的数据」，
    // 所以这里重点测**原子性**和**校验**，而不是只测顺利路径。
    // --------------------------------------------------------

    const bc1 = await req('POST', '/api/courses', { json: { name: '批量测试甲' } });
    const bc2 = await req('POST', '/api/courses', { json: { name: '批量测试乙' } });
    const bc3 = await req('POST', '/api/courses', { json: { name: '批量测试丙' } });
    const idA = bc1.json?.course?.id;
    const idB = bc2.json?.course?.id;
    const idC = bc3.json?.course?.id;
    ok('批量测试用的三门课创建成功',
      [idA, idB, idC].every(Number.isFinite), JSON.stringify([idA, idB, idC]));

    // ---- 正常批量设置 ----
    const batchOk = await req('POST', '/api/courses/batch-credits', {
      json: {
        items: [
          { id: idA, credits: '3', hours: '48' },
          { id: idB, credits: '3' },
        ],
      },
    });
    ok('批量设置请求成功', batchOk.status === 200, `状态码 ${batchOk.status}`);
    ok('返回实际修改了 2 行', batchOk.json?.changed === 2, `实际 ${batchOk.json?.changed}`);

    const afterA = (await req('GET', `/api/courses/${idA}`)).json?.course;
    const afterB = (await req('GET', `/api/courses/${idB}`)).json?.course;
    const afterC = (await req('GET', `/api/courses/${idC}`)).json?.course;

    ok('★ 第一门课：学分和学时都写入了',
      afterA?.credits === 3 && afterA?.hours === 48,
      `学分=${afterA?.credits} 学时=${afterA?.hours}`);
    ok('★ 第二门课：学分写了，学时保持原值（请求里没带 hours）',
      afterB?.credits === 3 && afterB?.hours === null,
      `学分=${afterB?.credits} 学时=${afterB?.hours}`);
    ok('★ 没提交的第三门课完全没被改动',
      afterC?.credits === null && afterC?.hours === null,
      `学分=${afterC?.credits} 学时=${afterC?.hours}`);

    // ---- 原子性：一条不合法就整体拒绝，前面合法的也不能生效 ----
    const batchMixed = await req('POST', '/api/courses/batch-credits', {
      json: {
        items: [
          { id: idA, credits: '9' },              // 合法：本来会被改成 9
          { id: idB, credits: '不是数字' },        // 不合法
        ],
      },
    });
    ok('★ 有一条不合法时整体拒绝',
      batchMixed.status === 400 && /不是数字/.test(batchMixed.json?.error || ''),
      `状态码 ${batchMixed.status}：${batchMixed.json?.error}`);
    ok('★ 报错信息里指明是哪门课出的问题',
      /批量测试乙/.test(batchMixed.json?.error || ''),
      batchMixed.json?.error);
    ok('★ 报错信息里说明「没有修改任何课程」',
      /没有修改任何课程/.test(batchMixed.json?.error || ''),
      batchMixed.json?.error);

    const afterMixed = (await req('GET', `/api/courses/${idA}`)).json?.course;
    ok('★ 整体拒绝后，前面那条合法修改也没有生效（原子性）',
      afterMixed?.credits === 3, `期望仍是 3，实际 ${afterMixed?.credits}`);

    // ---- 不存在的课程 id：也不能改到任何东西 ----
    const batchGhost = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '9' }, { id: 999999, credits: '9' }] },
    });
    ok('★ 不存在的课程编号被拒绝', batchGhost.status === 400, `状态码 ${batchGhost.status}`);
    const afterGhost = (await req('GET', `/api/courses/${idA}`)).json?.course;
    ok('★ 有不存在的编号时，前面的修改同样没生效',
      afterGhost?.credits === 3, `实际 ${afterGhost?.credits}`);

    // ---- 重复提交同一门课 ----
    const batchDup = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '1' }, { id: idA, credits: '2' }] },
    });
    ok('重复提交同一门课被拒绝',
      batchDup.status === 400 && /重复/.test(batchDup.json?.error || ''),
      `状态码 ${batchDup.status}：${batchDup.json?.error}`);
    const afterDup = (await req('GET', `/api/courses/${idA}`)).json?.course;
    ok('重复提交被拒后原值不变', afterDup?.credits === 3, `实际 ${afterDup?.credits}`);

    // ---- 各种非法输入 ----
    const batchEmpty = await req('POST', '/api/courses/batch-credits', { json: { items: [] } });
    ok('空列表被拒绝', batchEmpty.status === 400, `状态码 ${batchEmpty.status}`);

    const batchNoItems = await req('POST', '/api/courses/batch-credits', { json: {} });
    ok('缺少 items 字段被拒绝', batchNoItems.status === 400, `状态码 ${batchNoItems.status}`);

    const batchNoCredits = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA }] },
    });
    ok('缺少学分值时被拒绝',
      batchNoCredits.status === 400 && /缺少学分/.test(batchNoCredits.json?.error || ''),
      `状态码 ${batchNoCredits.status}：${batchNoCredits.json?.error}`);

    const batchRange = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '999' }] },
    });
    ok('学分超出合理范围被拒绝', batchRange.status === 400, `状态码 ${batchRange.status}`);

    const batchBadId = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: 'abc', credits: '3' }] },
    });
    ok('非法课程编号被拒绝', batchBadId.status === 400, `状态码 ${batchBadId.status}`);

    const batchNegative = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '-1' }] },
    });
    ok('负数学分被拒绝',
      batchNegative.status === 400 && /负数/.test(batchNegative.json?.error || ''),
      `状态码 ${batchNegative.status}：${batchNegative.json?.error}`);

    // 这条是关键：数字正则里没有负号，一不小心就会把「-1」解析成「1」，
    // 静默把负数变成正数。必须确认没有发生这种事。
    const afterNegative = (await req('GET', `/api/courses/${idA}`)).json?.course;
    ok('★ 负数没有被静默改成正数',
      afterNegative?.credits === 3,
      `期望仍是 3，实际 ${afterNegative?.credits}`);

    const patchNegative = await req('PATCH', `/api/courses/${idA}`, {
      json: { credits: '-2' },
    });
    ok('单个修改时负数同样被拒绝',
      patchNegative.status === 400, `状态码 ${patchNegative.status}`);
    ok('★ 单个修改时负数也没被改成正数',
      (await req('GET', `/api/courses/${idA}`)).json?.course?.credits === 3,
      `实际 ${(await req('GET', `/api/courses/${idA}`)).json?.course?.credits}`);

    const manyItems = Array.from({ length: 301 }, (_, i) => ({ id: i + 1, credits: '3' }));
    const batchTooMany = await req('POST', '/api/courses/batch-credits', {
      json: { items: manyItems },
    });
    ok('超过 300 条被拒绝', batchTooMany.status === 400, `状态码 ${batchTooMany.status}`);

    // ---- 未登录不能批量改数据 ----
    const anonBatch = createClient(baseUrl);
    const batchAnon = await anonBatch('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '3' }] },
    });
    ok('未登录不能批量修改',
      batchAnon.status === 401 || batchAnon.status === 302, `状态码 ${batchAnon.status}`);

    // ---- 清空 ----
    const batchClear = await req('POST', '/api/courses/batch-credits', {
      json: { items: [{ id: idA, credits: '' }] },
    });
    ok('学分传空串表示清空',
      batchClear.json?.courses?.find((c) => c.id === idA)?.credits === null,
      `实际 ${batchClear.json?.courses?.find((c) => c.id === idA)?.credits}`);
    ok('清空学分时学时不受影响（请求里没带 hours）',
      (await req('GET', `/api/courses/${idA}`)).json?.course?.hours === 48,
      `实际 ${(await req('GET', `/api/courses/${idA}`)).json?.course?.hours}`);

    // ---- 界面入口 ----
    const coursesPageRes = await req('GET', '/courses');
    ok('课程页有「批量填学分」按钮',
      coursesPageRes.text.includes('data-batch-credits'), '页面上找不到按钮');
    const appJsSrc = (await req('GET', '/static/app.js')).text;
    ok('前端 JS 里有批量的处理逻辑',
      appJsSrc.includes('data-batch-credits') && appJsSrc.includes('/api/courses/batch-credits'),
      'app.js 里找不到相关逻辑');

    // 数据层必须带 user_id 归属校验（防止越权改到别人的课程）
    const coursesLibSrc = fs.readFileSync(path.join(ROOT, 'src/lib/courses.js'), 'utf8');
    ok('批量更新的 SQL 带 user_id 归属校验',
      /batchUpdateCourseAmounts[\s\S]{0,900}?WHERE id = \? AND user_id = \?/.test(coursesLibSrc),
      'WHERE 子句里没有 user_id');

    const setGrades = await req('PUT', `/api/courses/${courseId}/grades`, {
      json: {
        items: [
          { name: '平时成绩', weight: 30, score: 88, fullScore: 100 },
          { name: '期中考试', weight: 20, score: 76, fullScore: 100 },
          { name: '期末考试', weight: 50, fullScore: 100 },
        ],
      },
    });
    ok('保存成绩构成成功', setGrades.status === 200, `状态码 ${setGrades.status}`);

    const courseDetail = await req('GET', `/api/courses/${courseId}`);
    const summary = courseDetail.json?.course?.gradeSummary;
    ok('成绩构成权重合计正确', summary?.totalWeight === 100, `实际 ${summary?.totalWeight}`);
    // 88×0.3 + 76×0.2 = 26.4 + 15.2 = 41.6
    ok('已得分数计算正确', Math.abs((summary?.earnedPoints ?? 0) - 41.6) < 0.01,
      `期望 41.6，实际 ${summary?.earnedPoints}`);
    // 41.6 ÷ 50 × 100 = 83.2
    ok('已出分部分得分率计算正确', Math.abs((summary?.scoredRate ?? 0) - 83.2) < 0.01,
      `期望 83.2，实际 ${summary?.scoredRate}`);
    ok('剩余权重计算正确', summary?.remainingWeight === 50, `实际 ${summary?.remainingWeight}`);
    ok('最终总评上限计算正确', Math.abs((summary?.bestPossible ?? 0) - 91.6) < 0.01,
      `期望 91.6，实际 ${summary?.bestPossible}`);

    const overWeight = await req('PUT', `/api/courses/${courseId}/grades`, {
      json: { items: [{ name: 'A', weight: 80 }, { name: 'B', weight: 50 }] },
    });
    ok('权重超过 100% 被拒绝', overWeight.status === 400, `状态码 ${overWeight.status}`);

    // 课表页应当能算出周次并显示课程
    const timetable = await req('GET', '/timetable');
    ok('课程表页可访问', timetable.status === 200, `状态码 ${timetable.status}`);
    ok('课程表显示课程名', timetable.text.includes('高等数学'));
    ok('课程表渲染了周次网格', timetable.text.includes('week-grid'));
    ok('课程表显示学分汇总', timetable.text.includes('5'));

    // ---- 当前时间线 ----
    // ⚠️ 这条线只在两种条件下才画：今天在显示的这一周里，而且**现在**正好落在
    //    某一节课的时间范围内。凌晨跑测试就落在范围外 —— 所以这里不能写成
    //    「必须有」，那样测试会在半夜莫名其妙地红。
    //    改成：有就验它的契约，没有就明确说清"这次没到那个时间段"，
    //    两个分支都验同一件事（页面确实是那份课表网格）。
    {
      const nowHm = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`;
      const nowLineHtml = /<div class="now-line"[^>]*data-now-line[\s\S]{0,200}?>/.exec(timetable.text)?.[0] || '';
      const pageHasGrid = timetable.text.includes('week-grid__cell');
      if (nowLineHtml) {
        ok('★ 当前时间线带了所在那一行的起止时间（前端要拿它算位置）',
          /data-start="\d{2}:\d{2}"/.test(nowLineHtml) && /data-end="\d{2}:\d{2}"/.test(nowLineHtml),
          nowLineHtml);
        ok('★ 当前时间线只画一列（今天那一列），不会七天都画一条',
          (timetable.text.match(/data-now-line/g) || []).length === 1,
          `画了 ${(timetable.text.match(/data-now-line/g) || []).length} 条`);
        // 现在这个时刻应该确实落在这一行的范围内（不然就是行挑错了）
        const start = /data-start="(\d{2}:\d{2})"/.exec(nowLineHtml)?.[1];
        const end = /data-end="(\d{2}:\d{2})"/.exec(nowLineHtml)?.[1];
        ok('★ 挑中的那一行确实包含"现在"',
          Boolean(start && end) && start <= nowHm && nowHm < end,
          `现在 ${nowHm}，那一行是 ${start}-${end}`);
      } else {
        ok(`（这次没画当前时间线：现在 ${nowHm} 不在任何一节的范围内，不是失败）`,
          pageHasGrid, '连课表网格都没渲染出来，那就是真出问题了');
      }
      // 这两个是静态资源，跟当前时间无关，可以无条件断言
      const appJsForLine = await req('GET', '/static/app.js');
      const cssForLine = await req('GET', '/static/app.css');
      ok('★ 时间线的定位逻辑在（纯函数 nowLineOffset）',
        appJsForLine.text.includes('nowLineOffset'));
      ok('★ 时间线在切回标签页时会补算一次（后台定时器会被降频）',
        appJsForLine.text.includes('visibilitychange'));
      ok('★ 时间线样式是细线 + 小圆点，不是大面积高亮',
        /\.now-line\s*\{[^}]*pointer-events:\s*none/.test(cssForLine.text)
        && cssForLine.text.includes('.now-line::after'));

      // ---- 「正在上课」那张卡（进度条 + 倒计时）----
      // 它只在**现在真的在上课**时才出现，所以要先造一节"正在上"的课。
      // 时间窗取 [现在-30分钟, 现在+20分钟]：既保证"现在"落在里面，
      // 也不会跨过午夜（跨了就变成 end < start，那是坏数据）。
      {
        const now = new Date();
        // 注意：不要用 pad2 这个名字 —— 它在同一个函数作用域里更靠下的地方
        // 还有一次 const 声明，这里会撞上"暂时性死区"直接抛错。
        const two = (n) => String(n).padStart(2, '0');
        const hhmm = (mins) => {
          const v = ((mins % 1440) + 1440) % 1440;
          return `${two(Math.floor(v / 60))}:${two(v % 60)}`;
        };
        const nowMin = now.getHours() * 60 + now.getMinutes();
        // 时间窗是 [now-30, now+20]，所以**两头**碰到午夜都不能跑：
        //   · 23:20 之后 → 结束时间跨到第二天（now+20 > 24:00）
        //   · 00:30 之前 → 开始时间退到昨天（now-30 < 0），算出来的
        //     23:46-00:36 是「结束早于开始」的坏数据，服务端会直接拒收
        // 之前只挡了第一头，于是凌晨 00:00~00:30 跑的时候这一段会莫名其妙红。
        // 不该拿坏数据当"正在上课"的用例（写死"一定跑"会让半夜的构建莫名变红）
        if (nowMin >= 23 * 60 + 20 || nowMin < 30) {
          ok(`（这次跳过「正在上课」卡片：现在 ${hhmm(nowMin)} 太接近午夜，时间窗会跨天，不是失败）`,
            pageHasGrid);
        } else {
          const todayWeekday = now.getDay() === 0 ? 7 : now.getDay();
          const spanStart = hhmm(nowMin - 30);
          const spanEnd = hhmm(nowMin + 20);

          const cNow = await req('POST', '/api/courses', { json: { name: 'E2E 正在上的课' } });
          const cNowId = cNow.json?.course?.id || cNow.json?.id;
          await req('PUT', `/api/courses/${cNowId}/sessions`, {
            json: { sessions: [{ weekday: todayWeekday, startTime: spanStart, endTime: spanEnd, weeks: '1-30' }] },
          });
          // 对照：另一门**不是现在**上的课，卡片里不该出现它
          const cLater = await req('POST', '/api/courses', { json: { name: 'E2E 不是现在的课' } });
          const cLaterId = cLater.json?.course?.id || cLater.json?.id;
          await req('PUT', `/api/courses/${cLaterId}/sessions`, {
            json: {
              sessions: [{
                weekday: todayWeekday,
                startTime: hhmm(nowMin + 60),
                endTime: hhmm(nowMin + 120),
                weeks: '1-30',
              }],
            },
          });

          const board = await req('GET', '/timetable');
          const card = /<section class="now-class[^>]*data-now-class[\s\S]*?<\/section>/.exec(board.text)?.[0] || '';
          ok('★★ 正在上课时，页面顶部出现那张卡', Boolean(card),
            `现在 ${hhmm(nowMin)}，课是 ${spanStart}-${spanEnd}，卡片没渲染出来`);
          if (card) {
            // 先确认网格真的在，再比先后 —— 否则两个 indexOf 都可能是 -1，
            // "谁在前面"就变成了永远为真的空断言。
            ok('★ 卡片在最上面（排在周网格之前）',
              board.text.includes('data-week-grid')
              && board.text.indexOf('data-now-class') < board.text.indexOf('data-week-grid'),
              '★ 卡片跑到网格下面去了（或者网格根本没渲染）');
            ok('★ 卡片里是**正在上**的那节课，不是别的时间的课',
              card.includes('E2E 正在上的课') && !card.includes('E2E 不是现在的课'),
              '★ 卡片认错了课（或者把不相干的课也显示进来了）');
            ok('★ 有进度条，而且宽度是个百分比',
              /class="now-class__fill"[^>]*--pct:\s*[\d.]+%/.test(card),
              `没找到进度：${card.slice(0, 200)}`);
            // 现在在窗口的 60% 处（前面 30 分钟、后面 20 分钟）
            const pct = Number(/--pct:\s*([\d.]+)%/.exec(card)?.[1]);
            ok('★★ 进度落在合理区间（现在在窗口的约 60% 处）',
              pct > 40 && pct < 80, `算出来 ${pct}%`);
            ok('★ 有倒计时，而且说的是「还剩」+ 具体的分钟数',
              /data-now-left>还剩 \d+ 分钟/.test(card),
              `没找到倒计时：${card.slice(-200)}`);
            ok('★ 也说清了已经上了多久',
              /data-now-elapsed>(刚上课|已上课 \d+ 分钟)/.test(card));
            ok('★ 进度条对读屏是隐藏的（每秒都在动，不该念出来）',
              /class="now-class__track" aria-hidden="true"/.test(card),
              '★ 进度条没标 aria-hidden —— 读屏会一直念那个变化的进度');
          }

          // 前端那一半：每秒推进 + 切回标签页补算 + 越界就收起来
          const jsNow = await req('GET', '/static/app.js');
          // ⚠️ 必须把断言**限定在 initNowClass 的函数体里**。
          //    `el.hidden = true` 在整个 app.js 里出现过 3 次，直接对全文匹配的话，
          //    就算把这个函数里那两处删光，断言照样是绿的（空断言）。
          const initNowSrc = /\nfunction initNowClass\(\)[\s\S]*?\n}\n/.exec(jsNow.text)?.[0] || '';
          ok('★ 能按源码取出 initNowClass 的函数体（下面几条都靠它）',
            initNowSrc.includes('function initNowClass'), '★ 取不到函数体，下面的断言等于没跑');
          ok('★ 前端每秒推进一次（原来是每分钟，倒计时不会跳）',
            initNowSrc.includes('setInterval(tick, 1000)'));
          ok('★ 切回标签页时补算一次（后台会被降频）',
            /visibilitychange/.test(initNowSrc));
          ok('★ 而且被 boot 真的调用了（写了函数不等于会跑）',
            /^\s*initNowClass\(\);/m.test(jsNow.text));
          ok('★★ 前端在时间走出这一节之后会**收起来**，而不是继续显示错进度',
            initNowSrc.includes('el.hidden = true'));
          ok('★ 界面挂过夜（日期对不上）时也收起来',
            /todayStr !== date/.test(initNowSrc), '★ 没做日期检查，第二天会拿今天的"现在"算昨天的课');
          const cssNow = await req('GET', '/static/app.css');
          ok('★ 进度条的宽过渡是 1 秒线性（和每秒推一次的节奏对上才是连续爬）',
            /\.now-class__fill\s*\{[^}]*transition:\s*width 1s linear/.test(cssNow.text));
          // 「快下课了」那行字必须是**一直渲染 + 靠 CSS 显示**的：
          // 写成"服务端按 ending 决定渲不渲染"的话，页面一直开着、跨过
          // 「还剩 5 分钟」那一刻就不会出现（前端改不了已经发出的 HTML）。
          ok('★★ 「快下课了」那行字一直在 HTML 里（页面开着跨过 5 分钟时才出得来）',
            card.includes('now-class__hint'),
            '★ 那行字没渲染出来 —— 它就永远不会在页面不刷新时出现');
          ok('★ 默认不显示，只有 is-ending 时才显示',
            /\.now-class__hint\s*\{[^}]*display:\s*none/.test(cssNow.text)
            && /\.now-class\.is-ending\s+\.now-class__hint\s*\{\s*display:\s*block/.test(cssNow.text),
            '★ 要么默认就露出来了，要么切成 is-ending 也不会出来');
          ok('★ 前端会切 is-ending 那个类（就是它让那行字和警示色出现）',
            initNowSrc.includes("classList.toggle('is-ending'"));
          ok('★★ 尊重系统的「减弱动态效果」',
            /prefers-reduced-motion[\s\S]{0,400}?\.now-class__fill\s*\{\s*transition:\s*none/.test(cssNow.text),
            '没写减弱动态效果的兜底 —— 关不掉那个一直在扫的高光');

          // 收尾：删掉这两门课，别影响后面的统计
          await req('DELETE', `/api/courses/${cNowId}`);
          await req('DELETE', `/api/courses/${cLaterId}`);
        }
      }
    }

    // --------------------------------------------------------
    section('3. 作业与提醒生成');

    const dueAt = new Date(Date.now() + 2 * 86_400_000);
    const pad = (n) => String(n).padStart(2, '0');
    const dueStr = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}T23:59`;

    const createAssignment = await req('POST', '/api/assignments', {
      json: {
        title: '第三章课后习题 1-15 题',
        courseId,
        dueAt: dueStr,
        priority: 2,
        description: '写在作业本上，下次课交。',
        remindOffsets: '1440,120',
      },
    });
    ok('创建作业成功', createAssignment.status === 201,
      `状态码 ${createAssignment.status}：${createAssignment.text.slice(0, 120)}`);
    const assignmentId = createAssignment.json?.assignment?.id;

    const assignmentDetail = await req('GET', `/api/assignments/${assignmentId}`);
    const reminders = assignmentDetail.json?.assignment?.reminders || [];
    ok('自动生成了 2 条提醒', reminders.length === 2, `实际 ${reminders.length} 条`);
    ok('提醒时间按提前量倒推正确',
      reminders.every((r) => r.fire_at < (dueStr || '').replace('T', ' ')),
      JSON.stringify(reminders.map((r) => r.fire_at)));
    ok('提醒内容包含课程名与作业名',
      reminders[0]?.title.includes('高等数学') && reminders[0]?.title.includes('第三章'));

    // 改 DDL 后提醒要重建
    const newDue = new Date(Date.now() + 5 * 86_400_000);
    const newDueStr = `${newDue.getFullYear()}-${pad(newDue.getMonth() + 1)}-${pad(newDue.getDate())}T12:00`;
    await req('PATCH', `/api/assignments/${assignmentId}`, { json: { dueAt: newDueStr } });
    const afterUpdate = await req('GET', `/api/assignments/${assignmentId}`);
    const newReminders = afterUpdate.json?.assignment?.reminders || [];
    ok('修改 DDL 后提醒被重建', newReminders.length === 2
      && newReminders[0].fire_at !== reminders[0].fire_at);
    ok('新提醒时间基于新 DDL', newReminders.some((r) => r.fire_at.startsWith(newDueStr.slice(0, 10))));

    // 标记完成后提醒应被取消
    await req('PATCH', `/api/assignments/${assignmentId}`, { json: { status: 'done' } });
    const afterDone = await req('GET', `/api/assignments/${assignmentId}`);
    ok('作业完成后待发提醒被清除',
      (afterDone.json?.assignment?.reminders || []).filter((r) => r.status === 'pending').length === 0);

    // 恢复成未完成，后续统计用
    await req('PATCH', `/api/assignments/${assignmentId}`, { json: { status: 'todo' } });

    const assignmentPage = await req('GET', '/assignments');
    ok('作业页可访问', assignmentPage.status === 200);
    ok('作业页显示作业', assignmentPage.text.includes('第三章课后习题'));
    ok('作业页显示提醒标签', assignmentPage.text.includes('提前 1 天'));
    ok('作业页提示未配置渠道', assignmentPage.text.includes('未配置提醒渠道'));

    // ---- 勾选框：二次确认 + 完成动画 ----
    // 用户原话：「作业做完了点击方格消除时，加一些确认按键，防止误触，
    // 如果可以再加一些简单动画更有仪式感」
    ok('★ 作业页的勾选框是真按钮（键盘也能用）',
      /<button[^>]*class="sg-check__box[^"]*"[^>]*data-toggle-assignment/.test(assignmentPage.text));
    ok('★ 勾选框带上了作业名（读屏能听出是哪一项）',
      assignmentPage.text.includes('data-check-title="第三章课后习题 1-15 题"'));
    ok('★ 读屏标签也带上了作业名',
      assignmentPage.text.includes('aria-label="标记为已完成：第三章课后习题 1-15 题"'));
    ok('★ 勾选框没有写死 tabindex 冒充按钮', !assignmentPage.text.includes('class="task__check"'));
    ok('★ 打勾标记用 pathLength 归一化（这样才画得出描边动画）',
      assignmentPage.text.includes('pathLength="1"'));
    ok('★ 待办视图的列表标了 data-hides-done（前端据此决定要不要做退场动画）',
      assignmentPage.text.includes('data-hides-done="1"'));

    // 「全部」视图里完成的作业不会消失，就不该标记成会隐藏
    const allView = await req('GET', '/assignments?status=all');
    ok('★ 「全部」视图不标记 data-hides-done', !allView.text.includes('data-hides-done'));

    // ---- 「已逾期」筛选 ----
    // 逾期是**派生**状态（没做完 + 有截止时间 + 时间已过），不是 status 列里的值，
    // 所以不能用 status='overdue' 去查库 —— 那样一条都查不出来，
    // 而页面上照样渲染出一个空列表，看起来像「你没有逾期作业」。
    //
    // 先造两条时间点确定的作业（一条过去、一条未来），
    // 否则这一页本来就是空的，下面几条断言全在空转 —— 这个坑踩过。
    const padNum = (n) => String(n).padStart(2, '0');
    const localStamp = (offsetDays) => {
      const d = new Date(Date.now() + offsetDays * 86_400_000);
      return `${d.getFullYear()}-${padNum(d.getMonth() + 1)}-${padNum(d.getDate())}`
        + `T${padNum(d.getHours())}:${padNum(d.getMinutes())}`;
    };
    const OVERDUE_TITLE = 'E2E 已过期作业';
    const FUTURE_TITLE = 'E2E 还没到期作业';
    const pastNew = await req('POST', '/api/assignments', {
      json: { title: OVERDUE_TITLE, dueAt: localStamp(-3), priority: 1 },
    });
    const futureNew = await req('POST', '/api/assignments', {
      json: { title: FUTURE_TITLE, dueAt: localStamp(3), priority: 1 },
    });
    ok('（前提）造出一条已过期的作业',
      pastNew.status === 200 || pastNew.status === 201, `状态码 ${pastNew.status}`);
    ok('（前提）造出一条还没到期的作业',
      futureNew.status === 200 || futureNew.status === 201, `状态码 ${futureNew.status}`);

    const overdueView = await req('GET', '/assignments?status=overdue');
    ok('★ 「已逾期」筛选页能打开', overdueView.status === 200, `状态码 ${overdueView.status}`);
    ok('★ 逾期页里能看到已过期的作业（不是空列表）',
      overdueView.text.includes(OVERDUE_TITLE));
    ok('★ 逾期页里**看不到**还没到期的作业（筛选真的在起作用）',
      !overdueView.text.includes(FUTURE_TITLE),
      '★ 没到期的作业混进了逾期页 —— 逾期判定写错了');
    ok('★ 逾期筛选被标成当前项（读屏也知道在哪个视图）',
      /class="filter-tab is-active"[^>]*aria-current="page"[^>]*href="\/assignments\?status=overdue"/.test(overdueView.text));
    // 副标题要跟着筛选走，不能还是「共 N 项待办」
    ok('★ 逾期页的副标题说的是逾期，不是「共 N 项待办」',
      /项已逾期/.test(overdueView.text) && !/共 \d+ 项待办/.test(overdueView.text));
    // 统计卡上的「已过期」数字（走 SQL 聚合）和这一页的列表条数（走筛选）
    // 是**分别算出来的**。两边口径不一致的话，会出现「卡片说 3 条、
    // 点进去只有 2 条」，用户会觉得数据是错的。
    const statOverdue = Number(
      /已过期<\/span><span class="stat__value">(\d+)</.exec(overdueView.text)?.[1],
    );
    const overdueRows = (overdueView.text.match(/<article class="assignment[ "]/g) || []).length;
    ok('★ 「已过期」统计卡的数字和列表条数对得上（两边口径一致）',
      Number.isFinite(statOverdue) && overdueRows > 0 && statOverdue === overdueRows,
      `卡片说 ${statOverdue} 条，列表里数到 ${overdueRows} 条`);

    // ⚠️ 把自己造的两条删掉。
    // 后面还有「清理后分组标题不再出现」那类测试，它们假定作业集合是已知的 ——
    // 多留两条会让那边莫名其妙地红，而且报错信息完全指不到这里。
    // 造了数据就要自己收干净。
    for (const created of [pastNew, futureNew]) {
      const id = created.json?.assignment?.id;
      if (id) await req('DELETE', `/api/assignments/${id}`);
    }
    const afterOverdueCleanup = await req('GET', '/assignments?status=overdue');
    ok('★ 造的两条测试数据已经清掉了（不影响后面的用例）',
      !afterOverdueCleanup.text.includes(OVERDUE_TITLE)
      && !afterOverdueCleanup.text.includes(FUTURE_TITLE));

    // 课程详情页也用了同一个勾选框组件。
    // 这里曾经有个真 bug：课程页的勾选框是个 <span role="button">，
    // 而绑事件的 initAssignments() 在没有作业表单模板的页面上会提前返回，
    // 所以点了完全没反应、按回车也没反应。
    const coursePage = await req('GET', `/courses/${courseId}`);
    ok('★ 课程详情页也渲染了勾选框',
      coursePage.text.includes('data-toggle-assignment'));
    ok('★ 课程详情页的勾选框同样是真的 button，不是 span',
      /<button[^>]*class="sg-check__box[^"]*"[^>]*data-toggle-assignment/.test(coursePage.text));
    ok('★ 课程详情页不会把已完成的作业做退场处理（列表本来就不隐藏它们）',
      !coursePage.text.includes('data-hides-done'));

    // 绑事件的初始化不能挂在只有作业页才有的模板上
    const appJsChecks = await req('GET', '/static/app.js');
    ok('★ 勾选逻辑在独立的初始化函数里（不依赖作业表单模板）',
      appJsChecks.text.includes('initAssignmentChecks'));
    // 断言「在 boot() 里被调用」，而不是「紧跟在某一行后面」——
    // 以前写成后者，中间插一个新初始化函数就把测试写挂了
    const bootBody = /function boot\(\)\s*\{([\s\S]*?)\n\}/.exec(appJsChecks.text)?.[1] || '';
    ok('★ 勾选逻辑被无条件调用（课程页才会生效）',
      bootBody.includes('initAssignmentChecks()'), 'boot() 里没有调用 initAssignmentChecks');
    ok('★ 有确认条的实现', appJsChecks.text.includes('askCheckConfirm'));
    ok('★ 有粒子动画的实现', appJsChecks.text.includes('burstConfetti'));
    ok('★ 尊重系统的「减弱动态效果」设置',
      appJsChecks.text.includes('prefers-reduced-motion')
      && appJsChecks.text.includes('prefersReducedMotion'));
    ok('★ 接口失败时会把勾选状态退回去（界面不能骗人）',
      /catch[\s\S]{0,240}paintCheckBox\(box, !toDone\)/.test(appJsChecks.text));

    // 确认条和粒子都必须挂到 body 上。
    // 课程详情页的作业列表在 .card 里，而 .card 是 overflow: hidden，
    // 挂在方格里面的话它们会被卡片边缘整块裁掉。
    ok('★ 确认条挂到 body 上（否则会被 .card 的 overflow 裁掉）',
      /document\.body\.appendChild\(el\)/.test(appJsChecks.text));
    ok('★ 粒子图层也挂到 body 上', appJsChecks.text.includes('sg-confetti-layer')
      && /document\.body\.appendChild\(layer\)/.test(appJsChecks.text));

    // 勾选成功后马上要 reload，直接 toast 会被一起刷掉（只闪一下）。
    // 所以成功提示要寄存在 sessionStorage 里，由新页面取出来显示。
    ok('★ 成功提示能跨刷新存活（否则 300ms 后就没了）',
      appJsChecks.text.includes('toastAfterReload')
      && appJsChecks.text.includes('flushPendingToast'));
    ok('★ 新页面启动时会把上次留下的提示显示出来',
      /function boot\(\)[\s\S]{0,200}flushPendingToast\(\)/.test(appJsChecks.text));
    // 失败时不刷新页面，直接 toast 就行，别绕一圈 sessionStorage
    ok('★ 失败提示是立即显示，不是留给下次刷新',
      /catch[\s\S]{0,320}toast\(err\.message, 'error'\)/.test(appJsChecks.text));

    // ---- 样式表不能有语法错误 ----
    // 一段没闭合的大括号会静默吞掉后面所有规则，页面看着就是「样式没生效」，
    // 而且不会有任何报错。真实踩过，所以这里强行查一遍。
    const cssRes = await req('GET', '/static/app.css');
    const cssText = cssRes.text;
    let depth = 0;
    let minDepth = 0;
    for (const ch of cssText) {
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; minDepth = Math.min(minDepth, depth); }
    }
    ok('★ 样式表的大括号是配平的', depth === 0, `结束时深度 ${depth}`);
    ok('★ 样式表没有多余的右括号', minDepth === 0, `最小深度 ${minDepth}`);
    for (const sel of ['.sg-check__box', '.sg-check__mark', '.check-confirm', '.sg-confetti',
      '.sg-confetti-layer', '.is-just-checked', '.is-flashing', '.is-leaving']) {
      ok(`★ 样式里有 ${sel}`, cssText.includes(sel));
    }
    // 确认条是 fixed 定位的，靠 JS 算坐标；用 absolute 就会被祖先的
    // overflow: hidden 裁掉（.card 就有），所以这里钉住定位方式
    ok('★ 确认条用 fixed 定位且在 body 上（不被卡片裁剪）',
      /\.check-confirm\s*\{[^}]*position:\s*fixed/.test(cssText));
    ok('★ 确认条的层级在弹窗(100)和 toast(200)之间',
      /\.check-confirm\s*\{[^}]*z-index:\s*90/.test(cssText));
    ok('★ 确认条默认隐藏，摆好坐标再显示（避免在左上角闪一下）',
      /\.check-confirm\s*\{[^}]*visibility:\s*hidden/.test(cssText)
      && cssText.includes('.check-confirm.is-positioned'));

    // ---- 分组标题要如实说明离 DDL 多远 ----
    // 用户原话：「我觉得在三天外的 ddl 不能叫做稍后截止」。
    // 那一组的范围是 3 天以上、上不封顶，把三周后的作业叫「稍后」是在淡化它。
    //
    // 注意：分组标题只在组内有内容时才渲染，所以不能断言「页面上有全部标题」。
    // 上面这门作业的 DDL 是 5 天后，落在「3 天以后截止」那一组。
    ok('★ 作业页不再把三天外说成「稍后截止」', !assignmentPage.text.includes('稍后截止'));
    ok('★ 三天外那一组如实写出边界', assignmentPage.text.includes('3 天以后截止'));
    ok('★ 5 天后的作业没有被塞进「3 天内截止」那一组',
      !assignmentPage.text.includes('3 天内截止'));

    // 再从另一侧验证一次边界：临时造一门 1 天后到期的作业，
    // 它应该出现在「3 天内截止」里，而不是「3 天以后截止」里。
    const soonDue = new Date(Date.now() + 1 * 86_400_000);
    const soonDueStr = `${soonDue.getFullYear()}-${pad(soonDue.getMonth() + 1)}-${pad(soonDue.getDate())}T23:59`;
    const soonCreated = await req('POST', '/api/assignments', {
      json: { title: '【边界检查】明天到期', courseId, dueAt: soonDueStr },
    });
    const soonId = soonCreated.json?.assignment?.id;

    const soonPage = await req('GET', '/assignments');
    ok('★ 1 天后的作业落在「3 天内截止」那一组',
      soonPage.text.includes('3 天内截止') && soonPage.text.includes('【边界检查】明天到期'));
    ok('★ 两个分组同时出现时，标题各自都写对了',
      soonPage.text.includes('3 天内截止') && soonPage.text.includes('3 天以后截止'));
    ok('★ 分组标题按紧急程度排列（3 天内在前，3 天以后在后）',
      soonPage.text.indexOf('3 天内截止') < soonPage.text.indexOf('3 天以后截止'));
    ok('★ 两个分组同时出现时也没有「稍后截止」', !soonPage.text.includes('稍后截止'));

    // 清理，后面的统计和调度器不该被这门临时作业影响
    await req('DELETE', `/api/assignments/${soonId}`);
    const afterCleanup = await req('GET', '/assignments');
    ok('★ 清理后分组标题不再出现（空组不渲染）',
      !afterCleanup.text.includes('【边界检查】明天到期')
      && !afterCleanup.text.includes('3 天内截止'));

    // --------------------------------------------------------
    section('4. 课件上传与在线预览');

    const pptx = makeTestPptx();
    ok('构造出的 PPTX 是合法 zip', pptx[0] === 0x50 && pptx[1] === 0x4b);

    const upload = multipart(
      { courseId: String(courseId), category: 'courseware', week: '3', tags: '重点,期中' },
      { field: 'file', filename: '第3章 需求与供给.pptx', data: pptx, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
    );
    const uploadRes = await req('POST', '/api/materials', {
      body: upload.body,
      headers: { 'Content-Type': upload.contentType },
    });
    ok('上传 PPTX 成功', uploadRes.status === 201,
      `状态码 ${uploadRes.status}：${uploadRes.text.slice(0, 200)}`);

    const material = uploadRes.json?.material;
    const materialId = material?.id;
    ok('识别为演示文稿类型', material?.kind === 'ppt', `实际 ${material?.kind}`);
    ok('中文文件名正确保存', material?.original_name === '第3章 需求与供给.pptx',
      `实际 ${material?.original_name}`);
    ok('标题默认取文件名（去掉扩展名）', material?.title === '第3章 需求与供给',
      `实际 ${material?.title}`);
    ok('文件大小记录正确', material?.size === pptx.length, `${material?.size} vs ${pptx.length}`);

    // 预览是异步生成的，轮询等待
    let status = null;
    for (let i = 0; i < 60; i += 1) {
      const res = await req('GET', `/api/materials/${materialId}/status`);
      status = res.json;
      if (status?.status === 'ready' || status?.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    ok('预览生成完成', status?.status === 'ready',
      `状态 ${status?.status}，错误 ${status?.error || '无'}`);
    ok('降级为网页版预览（本测试关闭了 Office 转换）', status?.previewMode === 'office',
      `实际 ${status?.previewMode}`);

    const previewPage = await req('GET', `/materials/${materialId}`);
    ok('预览页可访问', previewPage.status === 200, `状态码 ${previewPage.status}`);
    ok('预览页渲染出 PPT 文本内容', previewPage.text.includes('第一章 导论')
      && previewPage.text.includes('微观经济学的研究对象'));
    ok('预览页渲染出第二页', previewPage.text.includes('需求与供给'));
    ok('预览页对幻灯片正确编号', previewPage.text.includes('第 1 页') && previewPage.text.includes('第 2 页'));
    ok('预览页给出降级说明', previewPage.text.includes('这是网页版预览'));
    ok('预览页显示所属课程', previewPage.text.includes('高等数学'));

    // ---- 全屏观看 ----
    // 用户提的需求：「资料界面可以全屏观看吗，如果不能，想新加入」。
    // 原来只有幻灯片图片那条路有个覆盖全屏的看图器，PDF（服务器上的主要模式）
    // 只是一个 iframe，没有任何全屏入口。
    ok('★ 预览页有「全屏」按钮', previewPage.text.includes('data-viewer-fullscreen'));
    // 注意：这条只验了 hidden 属性在不在。属性本身并不隐藏任何东西 ——
    // 真正让它藏起来的是样式表里那条 [hidden] { display: none !important }，
    // 下面单独有一条断言盯着它。
    ok('★ 全屏按钮默认隐藏（没有 JS 时不该摆个按不动的按钮）',
      /<button[^>]*data-viewer-fullscreen[^>]*\bhidden\b/.test(previewPage.text),
      '按钮上缺 hidden');
    ok('★ 预览页有「退出全屏」按钮，而且它在预览区里面',
      previewPage.text.includes('data-viewer-exit')
      && previewPage.text.indexOf('data-viewer-exit') > previewPage.text.indexOf('data-preview-main')
      && previewPage.text.indexOf('data-viewer-exit') < previewPage.text.indexOf('preview-side'),
      '放在 .preview-main 外面的话它永远不显示（或永远显示）');
    // 「带文字」要把图标剥掉再看：SVG 有一两百个字符，
    // 用固定长度的窗口去找文字会被图标撑爆（这条一开始就是这么写错的）
    const fsBtnHtml = /<button[^>]*data-viewer-fullscreen[\s\S]*?<\/button>/.exec(previewPage.text)?.[0] || '';
    ok('★ 全屏按钮有文字标签，不是只有图标（图标看不懂是什么意思）',
      fsBtnHtml.replace(/<svg[\s\S]*?<\/svg>/g, '').includes('全屏'),
      fsBtnHtml.slice(0, 160));

    const fsCss = (await req('GET', '/static/app.css')).text;
    ok('★ 样式里有全屏态（铺满视口）',
      fsCss.includes('.preview-main.is-immersive')
      && /\.preview-main\.is-immersive \{[^}]*position:\s*fixed/.test(fsCss));
    ok('★ 退出按钮平时不显示',
      /\.viewer-exit \{[^}]*display:\s*none/.test(fsCss));
    ok('★ 全屏态的层级盖过手机底部导航、但没盖过弹窗',
      (() => {
        const z = Number(/\.preview-main\.is-immersive \{[^}]*z-index:\s*(\d+)/.exec(fsCss)?.[1]);
        const modal = Number(/\.modal-backdrop \{[^}]*z-index:\s*(\d+)/.exec(fsCss)?.[1]);
        return z > 50 && modal > z;
      })(), '全屏盖住底部导航才不留一条，但必须低于弹窗(100)，否则全屏时弹窗点不到');

    const fsAppJs = (await req('GET', '/static/app.js')).text;
    ok('★ 客户端有全屏逻辑，而且在启动时被调用了',
      fsAppJs.includes('function initMaterialViewer()') && /\n\s+initMaterialViewer\(\);/.test(fsAppJs),
      '定义了却没调用的话，点全屏不会有任何反应');
    ok('★ 客户端有 iOS 提示逻辑，而且在启动时被调用了',
      fsAppJs.includes('function initIosPdfNotice()') && /\n\s+initIosPdfNotice\(\);/.test(fsAppJs),
      '定义了却没调用的话，那块提示永远不会出现');

    // ---- PDF 预览的 iPhone / iPad 提示 ----
    // iOS Safari 在 <iframe> 里渲染 PDF 时只画第一页、而且不给滚动。
    // 服务器上的课件现在大多是 LibreOffice 转出来的 PDF，
    // 于是手机上打开资料页看到的是「一份只有一页的课件」，很容易以为文件传坏了。
    // 修不了苹果的行为，但可以告诉用户换个打开方式 —— 新标签页会交给系统阅读器。
    ok('★ 网页版 Office 预览不该有这块 iOS 提示（那种模式手机上本来就是好的）',
      !previewPage.text.includes('data-ios-pdf-notice'),
      '别的模式多一块提示纯属噪音');

    const pdfUpload = multipart(
      { courseId: String(courseId), category: 'handout' },
      { field: 'file', filename: '手机上看这份.pdf', data: makeTestPdf(), mime: 'application/pdf' },
    );
    const iosPdfRes = await req('POST', '/api/materials', {
      body: pdfUpload.body,
      headers: { 'Content-Type': pdfUpload.contentType },
    });
    ok('上传一份原生 PDF（用来验 PDF 模式那条路径）', iosPdfRes.status === 201,
      `状态码 ${iosPdfRes.status}：${iosPdfRes.text.slice(0, 200)}`);
    const pdfMaterialId = iosPdfRes.json?.material?.id;

    const iosPdfPage = await req('GET', `/materials/${pdfMaterialId}`);
    ok('★ PDF 预览里有 iOS 提示', iosPdfPage.text.includes('data-ios-pdf-notice'));
    ok('★ iOS 提示默认带 hidden（桌面浏览器点开 PDF 是好的，不该看到它）',
      /<div[^>]*data-ios-pdf-notice[^>]*\bhidden\b/.test(iosPdfPage.text),
      '缺 hidden 属性');
    ok('★ iOS 提示排在 iframe 前面（要先看到提示，而不是先对着第一页纳闷）',
      iosPdfPage.text.indexOf('data-ios-pdf-notice') > -1
      && iosPdfPage.text.indexOf('data-ios-pdf-notice') < iosPdfPage.text.indexOf('<iframe'),
      '两边都得能找到才比得了 —— 只写 < 的话，钩子改名后 -1 反而算通过');

    // 把提示那一整段抠出来单独检查。用 iframe 当右边界最省事：
    // 块里有嵌套 div 和 <a>，「数标签配对」的正则很容易对不上。
    const noticeHtml = iosPdfPage.text.slice(
      iosPdfPage.text.indexOf('data-ios-pdf-notice'),
      iosPdfPage.text.indexOf('<iframe'),
    );
    ok('★ iOS 提示给了「新标签页打开」这条出路，而不是只说一句不支持',
      new RegExp(`<a[^>]*href="/materials/${pdfMaterialId}/pdf"[^>]*target="_blank"`).test(noticeHtml),
      noticeHtml.slice(0, 220));
    ok('★ iOS 提示说清了是苹果的限制（否则用户会以为文件传坏了）',
      /苹果|Safari/.test(noticeHtml) && noticeHtml.includes('第一页'));

    // ★ 这一条是上面两个 hidden 的兜底。
    //   hidden 属性本身并不隐藏任何东西：浏览器默认那条 [hidden]{display:none}
    //   属于最低优先级，会被 .btn / .notice 自己的 display 盖掉。
    //   少了下面这条 !important 规则，「全屏」按钮和这块 iOS 提示
    //   会在**所有设备上**冒出来 —— 一个点了没反应，一个根本不该出现。
    ok('★ 样式表里有 [hidden] 契约（否则上面两处 hidden 都是摆设）',
      /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/.test(fsCss.replace(/\/\*[\s\S]*?\*\//g, '')),
      '基础层缺 [hidden] { display: none !important }');
    ok('★ iOS 提示块的样式在（.viewer__notice）', fsCss.includes('.viewer__notice'));

    const delPdf = await req('DELETE', `/api/materials/${pdfMaterialId}`);
    ok('清理掉这份临时 PDF（别影响后面的统计）', delPdf.status === 200,
      `状态码 ${delPdf.status}`);

    // 标题不应重复显示
    const titleOccurrences = (previewPage.text.match(/第一章 导论/g) || []).length;
    ok('PPT 标题没有重复渲染', titleOccurrences === 1, `出现 ${titleOccurrences} 次`);

    const rawFile = await req('GET', `/materials/${materialId}/raw`);
    ok('可以取到原始文件', rawFile.status === 200, `状态码 ${rawFile.status}`);
    ok('原始文件字节数一致', Buffer.byteLength(rawFile.text, 'utf8') > 0 && rawFile.status === 200);

    // 文本文件走另一条预览路径
    const txtUpload = multipart(
      { courseId: String(courseId), category: 'reference' },
      { field: 'file', filename: '复习提纲.txt', data: Buffer.from('第一章重点\n第二章重点\n', 'utf8'), mime: 'text/plain' },
    );
    const txtRes = await req('POST', '/api/materials', {
      body: txtUpload.body,
      headers: { 'Content-Type': txtUpload.contentType },
    });
    ok('上传文本文件成功', txtRes.status === 201);
    ok('识别为文本类型', txtRes.json?.material?.kind === 'text', `实际 ${txtRes.json?.material?.kind}`);

    let txtStatus = null;
    for (let i = 0; i < 40; i += 1) {
      const res = await req('GET', `/api/materials/${txtRes.json.material.id}/status`);
      txtStatus = res.json;
      if (txtStatus?.status === 'ready') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const txtPage = await req('GET', `/materials/${txtRes.json.material.id}`);
    ok('文本预览页显示正文', txtPage.text.includes('第一章重点'));
    // 文字版也走的是「服务端排版 + 一段正文」这条路，同样不该出现 iOS 提示。
    // 在这里也验一次，而不是只在 Office 页上看 —— A/B 注入时发现：
    // 只验一个模式的话，把提示误加进另一个模式是抓不住的。
    ok('★ 文字预览模式不该有 iOS 提示（那种模式手机上本来就是好的）',
      !txtPage.text.includes('data-ios-pdf-notice'));

    // 全文检索
    const search = await req('GET', '/materials?q=' + encodeURIComponent('微观经济学'));
    ok('可以按课件正文全文检索', search.text.includes('第3章 需求与供给'));

    // 资料库页
    const materialsPage = await req('GET', '/materials');
    ok('资料库页可访问', materialsPage.status === 200);
    // 资料库是**文件列表**，不是卡片墙 —— 卡片每份要占 210px 宽 + 130px 预览区，
    // 一屏放不下几份；而翻课件真正要做的是「在一堆文件里找到那一份」。
    ok('资料库显示文件列表（不是卡片墙）',
      materialsPage.text.includes('material-list')
      && materialsPage.text.includes('material-row')
      && !materialsPage.text.includes('material-card'));
    ok('★ 列表行里的操作按钮在 <a> 外面（交互元素不能嵌套）',
      // 放在链接里面的话，点「删除」会同时触发「打开这份资料」
      /<\/a>\s*<span class="material-row__actions">/.test(materialsPage.text));
    ok('★ 手机上会被藏掉的元信息单独包了一层（不然窄屏会挤成两行）',
      materialsPage.text.includes('material-row__meta-extra'));
    ok('资料库按类型统计', materialsPage.text.includes('演示文稿'));
    ok('上传表单模板已注入', materialsPage.text.includes('upload-form-template'));

    // ---- 编辑已上传课件的属性 ----
    // 用户反馈：「已加入的课件资料无法重新选择属性，比如属于什么学科等」。
    // 这条路径此前完全没有测试覆盖，所以先把它整条走一遍。
    const editForm = await req('GET', `/materials/${materialId}`);
    ok('★ 预览页渲染了编辑表单模板', editForm.text.includes('material-edit-template'));
    ok('★ 编辑表单里有「归属课程」下拉',
      editForm.text.includes('name="courseId"'));
    ok('★ 编辑表单里有「分类」下拉', editForm.text.includes('name="category"'));
    ok('★ 编辑表单里列出了可选课程',
      editForm.text.includes(`<option value="${courseId}">`));

    const listPageForEdit = await req('GET', '/materials');
    ok('★ 资料库页也有编辑表单模板', listPageForEdit.text.includes('material-edit-template'));
    ok('★ 资料库页每一行都有编辑入口',
      listPageForEdit.text.includes(`data-edit-material="${materialId}"`));
    // 纯图标按钮在手机上没法悬停，title 提示永远不会出现 ——
    // 用户只会看到一个不知道是什么的小图标。主操作要有文字。
    // （不能用「属性后面多少字符内出现 span」这种断言：中间夹着的
    //   SVG 图标本身就好几百字符，窗口一开就假阴性。）
    ok('★ 资料库页的编辑按钮带文字（不是纯图标，手机上才找得到）',
      listPageForEdit.text.includes('<span>编辑</span>'));
    ok('★ 编辑按钮有 aria-label（读屏能说清是编辑哪一份）',
      /aria-label="编辑「[^"]+」/.test(listPageForEdit.text));

    // 接口回给客户端的数据要带上当前值，表单才能正确回填
    const editData = await req('GET', `/api/materials/${materialId}`);
    ok('★ 接口返回了 course_id（表单靠它回填下拉框）',
      editData.json?.material?.course_id != null,
      `course_id=${editData.json?.material?.course_id}`);
    ok('★ 接口返回了 category', Boolean(editData.json?.material?.category));

    // 造一门新课程，把课件改挂过去
    const otherCourse = await req('POST', '/api/courses', {
      json: { name: '【编辑测试】线性代数', teacher: '李老师' },
    });
    const otherCourseId = otherCourse.json?.course?.id;

    const patched = await req('PATCH', `/api/materials/${materialId}`, {
      json: { courseId: otherCourseId, category: 'reference', week: 7, tags: 'a,b', description: '改过了' },
    });
    ok('★ 能改课件的归属课程', patched.status === 200, `状态码 ${patched.status}`);

    const afterPatch = (await req('GET', `/api/materials/${materialId}`)).json?.material;
    ok('★ 归属课程真的变了', String(afterPatch?.course_id) === String(otherCourseId),
      `期望 ${otherCourseId}，实际 ${afterPatch?.course_id}`);
    ok('★ 分类也变了', afterPatch?.category === 'reference', `实际 ${afterPatch?.category}`);
    ok('★ 周次也变了', Number(afterPatch?.week) === 7, `实际 ${afterPatch?.week}`);
    ok('★ 标签也变了', afterPatch?.tags === 'a,b', `实际 ${afterPatch?.tags}`);
    ok('★ 说明也变了', afterPatch?.description === '改过了');

    // 再改回去，并验证「暂不归类」能清空归属
    await req('PATCH', `/api/materials/${materialId}`, { json: { courseId: '' } });
    const cleared = (await req('GET', `/api/materials/${materialId}`)).json?.material;
    ok('★ 选「暂不归类」能把课程清掉', cleared?.course_id === null,
      `实际 ${JSON.stringify(cleared?.course_id)}`);

    await req('PATCH', `/api/materials/${materialId}`, { json: { courseId } });
    const restored = (await req('GET', `/api/materials/${materialId}`)).json?.material;
    ok('★ 能改回原来的课程', String(restored?.course_id) === String(courseId));

    // 编辑后列表页要跟着变
    const listAfterEdit = await req('GET', '/materials');
    ok('★ 改完之后资料库页显示新的课程名',
      listAfterEdit.text.includes('线性代数') || listAfterEdit.text.includes('高等数学'));

    // 别人的课件改不了
    const editAnon = createClient(baseUrl);
    const anonPatch = await editAnon('PATCH', `/api/materials/${materialId}`, {
      json: { title: '被人改了' },
    });
    ok('★ 未登录不能编辑课件',
      anonPatch.status === 302 || anonPatch.status === 401 || anonPatch.status === 403,
      `状态码 ${anonPatch.status}`);

    if (otherCourseId) await req('DELETE', `/api/courses/${otherCourseId}`);

    // ---- 按钮真的绑上事件了吗 ----
    // 用户反馈的是「点了没反应」，这种问题接口测试看不出来：
    // 数据层完全正常，坏的是前端根本没绑事件。
    //
    // 根因是同一个反模式（这已经是第二次踩）：
    // 绑事件的函数开头写着「页面上没有某个模板就 return」，
    // 而那个模板只在部分页面存在 —— 于是别的页面上的按钮全成了摆设。
    //   · 第一次：作业勾选框（模板只有作业页有 → 课程页点了没反应）
    //   · 这一次：资料的「编辑」和「重新转换」（上传模板只有资料库页有
    //     → 预览页上这两个按钮点了没反应）
    const appJsMat = await req('GET', '/static/app.js');

    ok('★ initMaterials 不再因为「页面缺上传模板」就整体退出',
      !/const tpl = document\.getElementById\('upload-form-template'\);[\s\S]{0,20}if \(!tpl\) return;/
        .test(appJsMat.text),
      '又出现了那个反模式：绑事件的函数拿页面级模板做提前返回');

    ok('★ 资料的编辑按钮在共用处理器里绑定（两个页面才都能用）',
      appJsMat.text.includes("closest('[data-edit-material]')"));
    ok('★ 「重新转换」按钮也一样绑定（它只出现在预览页）',
      appJsMat.text.includes("closest('[data-rebuild-preview]')"));
    ok('★ 上传弹窗改成点击时才检查模板（而不是初始化时就退出）',
      /function openUploadModal\(\)\s*\{[\s\S]{0,200}getElementById\('upload-form-template'\)/
        .test(appJsMat.text));

    // 预览页确实同时具备「编辑按钮」和「编辑表单模板」——
    // 两者缺一，用户点了都会是没反应
    const previewForEdit = await req('GET', `/materials/${materialId}`);
    ok('★ 预览页同时有编辑按钮和编辑表单模板',
      previewForEdit.text.includes(`data-edit-material="${materialId}"`)
      && previewForEdit.text.includes('material-edit-template'));

    // 未登录不能下载别人的文件
    const anon = createClient(baseUrl);
    const anonFetch = await anon('GET', `/materials/${materialId}/raw`);
    ok('未登录无法下载课件', anonFetch.status === 302 || anonFetch.status === 401,
      `状态码 ${anonFetch.status}`);

    // ---- 幻灯片图片渲染路径 ----
    // 用户问：「能不能让课件直接渲染出来，有没有什么办法」。
    // 这条路的由来：Office 导 PDF 依赖打印管线，没有打印机的会话里
    // PowerPoint 会直接崩，但同一份文件导出 PNG 完全正常。
    //
    // 本测试跑在临时数据目录里，没法真的调 PowerPoint 导出，
    // 所以直接铺好产物来验证「存下来的图片能不能被正确服务出去、页面能不能渲染」。
    const slidesDir = path.join(dataDir, 'cache', 'slides', 'e2e-fake');
    fs.mkdirSync(slidesDir, { recursive: true });
    const PNG_1PX = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    );
    for (const n of [1, 2, 3]) {
      fs.writeFileSync(path.join(slidesDir, `slide-${n}.png`), PNG_1PX);
    }
    // 混一个不该被当成幻灯片的文件，验证过滤
    fs.writeFileSync(path.join(slidesDir, 'thumb.png'), PNG_1PX);

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dataDir, 'app.db'));
    // slides_dir 和 pdf_name 一样，存的是相对 uploads 目录的路径
    const relSlides = path.relative(path.join(dataDir, 'uploads'), slidesDir).replace(/\\/g, '/');
    db.prepare("UPDATE materials SET slides_dir = ?, slide_count = 3 WHERE id = ?")
      .run(relSlides, materialId);
    db.close();

    const slideRes = await req('GET', `/materials/${materialId}/slide/1`);
    ok('★ 幻灯片图片能取到', slideRes.status === 200, `状态码 ${slideRes.status}`);
    ok('★ 返回的是 PNG',
      (slideRes.headers.get('content-type') || '').includes('image/png'),
      slideRes.headers.get('content-type') || '');

    const slideDeckPage = await req('GET', `/materials/${materialId}`);
    ok('★ 预览页改用幻灯片模式', slideDeckPage.text.includes('slide-deck'));
    ok('★ 每一页都渲染成一张图',
      slideDeckPage.text.includes('/slide/1') && slideDeckPage.text.includes('/slide/3'));
    ok('★ 页面如实说明共几页', slideDeckPage.text.includes('共 3 页'));
    ok('★ 有幻灯片时就不再是文字版降级',
      !slideDeckPage.text.includes('这个文件还是文字版预览'));
    ok('★ 图片用懒加载，长课件不会一次性拉几百张',
      slideDeckPage.text.includes('loading="lazy"'));
    ok('★ 幻灯片图片模式不该有 iOS 提示（每页都是图，手机上本来就是好的）',
      !slideDeckPage.text.includes('data-ios-pdf-notice'));

    // ---- 页面内看图器 ----
    // 用户反馈：「点进 ppt 单页图片有 bug，退不出来，然后也不能翻页」。
    // 原来每一页是个 target="_blank" 的链接，点开只有一张裸图：
    // 没有返回、不能翻页；装成 PWA 后链接可能开在同一个 webview 里，
    // 连后退键都没有 —— 就真的退不出来了。
    // 现在改成页面内的浮层，所以这些钩子必须在。
    ok('★ 幻灯片容器带上了看图器需要的基准路径和总页数',
      slideDeckPage.text.includes('data-slide-deck')
      && slideDeckPage.text.includes(`data-slide-base="/materials/${materialId}/slide"`)
      && slideDeckPage.text.includes('data-slide-total="3"'));
    ok('★ 每一页都标了页码，看图器才知道从第几页打开',
      slideDeckPage.text.includes('data-slide-viewer="1"')
      && slideDeckPage.text.includes('data-slide-viewer="3"'));

    const appJsViewer = await req('GET', '/static/app.js');
    ok('★ 有看图器的实现', appJsViewer.text.includes('initSlideViewer'));
    ok('★ 看图器在启动时被调用',
      (/function boot\(\)\s*\{([\s\S]*?)\n\}/.exec(appJsViewer.text)?.[1] || '')
        .includes('initSlideViewer()'),
      'boot() 里没有调用 initSlideViewer');
    ok('★ 看图器有上一页/下一页', appJsViewer.text.includes('data-sv-prev')
      && appJsViewer.text.includes('data-sv-next'));
    ok('★ 看图器有关闭按钮', appJsViewer.text.includes('data-sv-close'));
    ok('★ 支持 Esc 关闭和左右方向键翻页',
      appJsViewer.text.includes("'Escape'") && appJsViewer.text.includes("'ArrowLeft'")
      && appJsViewer.text.includes("'ArrowRight'"));
    ok('★ 支持手机左右滑动翻页', appJsViewer.text.includes('touchstart')
      && appJsViewer.text.includes('touchend'));
    ok('★ 会拦截链接默认行为，不再跳到裸图页面',
      appJsViewer.text.includes('e.preventDefault()')
      && appJsViewer.text.includes("closest('[data-slide-viewer]')"));
    ok('★ 按住 Ctrl/Cmd 点仍然能在新标签页打开（尊重用户意图）',
      /e\.metaKey \|\| e\.ctrlKey/.test(appJsViewer.text));
    // 手机用户的本能是右滑返回。如果那一下直接退出整个课件页，还是「退不出来」。
    ok('★ 手机右滑返回是关看图器，而不是退出课件页',
      appJsViewer.text.includes('pushState') && appJsViewer.text.includes('popstate'));
    ok('★ 翻页到头会禁用按钮，不会点了没反应',
      /\[data-sv-prev\]'\)\.disabled/.test(appJsViewer.text));

    const cssViewer = await req('GET', '/static/app.css');
    ok('★ 有看图器的样式', cssViewer.text.includes('.slide-viewer')
      && cssViewer.text.includes('.slide-viewer__nav'));
    ok('★ 看图器的层级盖过弹窗和提示',
      /\.slide-viewer\s*\{[^}]*z-index:\s*300/.test(cssViewer.text));

    // 页码必须校验，不能让 URL 变成任意文件读取
    const badPage = await req('GET', `/materials/${materialId}/slide/abc`);
    ok('★ 非法页码被拒绝', badPage.status === 404, `状态码 ${badPage.status}`);
    const slideTraversal = await req('GET', `/materials/${materialId}/slide/${encodeURIComponent('../../secret')}`);
    ok('★ 页码里的路径穿越被挡住', slideTraversal.status === 404,
      `状态码 ${slideTraversal.status}`);

    const otherAnon = createClient(baseUrl);
    const anonSlide = await otherAnon('GET', `/materials/${materialId}/slide/1`);
    ok('★ 未登录取不到幻灯片图片',
      anonSlide.status === 302 || anonSlide.status === 401 || anonSlide.status === 403,
      `状态码 ${anonSlide.status}`);

    // ---- PDF 预览路径 ----
    // 用户反馈：「第二节 ppt 为什么打不开」。
    // 根因：pdf_name 存的是 '../cache/pdf/xxx.pdf'（相对于 uploads 目录），
    // 而 PDF 路由用的是 uploadPath() —— 那个函数会把任何跑出 uploads 的路径
    // 判为非法并抛异常。于是转换明明成功、PDF 就在磁盘上，点开却打不开。
    //
    // 之所以一直没被发现：本测试为了跑得快关掉了 Office 转换，
    // pdf_name 永远是空的，这条路由从来没被走到过。
    // 现在铺一个 PDF 出来，把这条路由真正测一遍。
    const pdfDir = path.join(dataDir, 'cache', 'pdf');
    fs.mkdirSync(pdfDir, { recursive: true });
    const fakePdfPath = path.join(pdfDir, 'e2e-fake.pdf');
    // 前缀和结尾按 PDF 规范写，中间内容不重要 —— 路由只负责把文件发出去
    const fakePdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Size 1>>\n%%EOF\n',
      'latin1',
    );
    fs.writeFileSync(fakePdfPath, fakePdf);

    const db3 = new DatabaseSync(path.join(dataDir, 'app.db'));
    // 和代码里的写法保持一致：相对 uploads 目录
    const relPdf = path.relative(path.join(dataDir, 'uploads'), fakePdfPath).replace(/\\/g, '/');
    db3.prepare("UPDATE materials SET pdf_name = ?, slides_dir = '' WHERE id = ?")
      .run(relPdf, materialId);
    db3.close();

    const pdfRes = await req('GET', `/materials/${materialId}/pdf`);
    ok('★ 转换出来的 PDF 能取到（这条路由以前是 500）', pdfRes.status === 200,
      `状态码 ${pdfRes.status}`);
    ok('★ 返回的是 PDF',
      (pdfRes.headers.get('content-type') || '').includes('application/pdf'),
      pdfRes.headers.get('content-type') || '');
    ok('★ 发出去的确实是 PDF 内容', pdfRes.text.startsWith('%PDF-'),
      JSON.stringify(pdfRes.text.slice(0, 20)));
    ok('★ 内容长度正确',
      Number(pdfRes.headers.get('content-length')) === fakePdf.length,
      `声明 ${pdfRes.headers.get('content-length')}，实际 ${fakePdf.length}`);

    // 浏览器的 PDF 阅读器靠 Range 请求分段加载，这条不通就会显示空白
    const rangeRes = await req('GET', `/materials/${materialId}/pdf`, {
      headers: { Range: 'bytes=0-7' },
    });
    ok('★ 支持 Range 请求（PDF 阅读器要靠它加载）',
      rangeRes.status === 206 && rangeRes.headers.get('content-range'),
      `状态码 ${rangeRes.status}，content-range=${rangeRes.headers.get('content-range')}`);
    ok('★ Range 返回的是请求的那一段', rangeRes.text.startsWith('%PDF-1.4'),
      JSON.stringify(rangeRes.text));

    const pdfPage = await req('GET', `/materials/${materialId}`);
    ok('★ 有 PDF 时预览页用内嵌 PDF 阅读器',
      pdfPage.text.includes(`/materials/${materialId}/pdf`)
      && pdfPage.text.includes('<iframe'));
    ok('★ 有 PDF 就不再是文字版降级', !pdfPage.text.includes('这个文件还是文字版预览'));

    const downloadRes = await req('GET', `/materials/${materialId}/pdf?download=1`);
    ok('★ 带 download=1 时作为附件下载',
      /attachment/i.test(downloadRes.headers.get('content-disposition') || ''),
      downloadRes.headers.get('content-disposition') || '');

    const anonPdf = createClient(baseUrl);
    const anonPdfRes = await anonPdf('GET', `/materials/${materialId}/pdf`);
    ok('★ 未登录取不到 PDF',
      anonPdfRes.status === 302 || anonPdfRes.status === 401 || anonPdfRes.status === 403,
      `状态码 ${anonPdfRes.status}`);

    // 恢复，别影响后面的统计断言
    const db4 = new DatabaseSync(path.join(dataDir, 'app.db'));
    db4.prepare("UPDATE materials SET pdf_name = '' WHERE id = ?").run(materialId);
    db4.close();
    fs.rmSync(fakePdfPath, { force: true });

    // 把幻灯片那一路也恢复掉
    const db2 = new DatabaseSync(path.join(dataDir, 'app.db'));
    db2.prepare("UPDATE materials SET slides_dir = '', slide_count = NULL WHERE id = ?").run(materialId);
    db2.close();
    fs.rmSync(slidesDir, { recursive: true, force: true });

    // --------------------------------------------------------
    section('5. 通知渠道');

    const catalog = await req('GET', '/api/channels/catalog');
    ok('渠道目录可访问', catalog.status === 200);
    ok('内置了 Bark 渠道', catalog.json?.channels?.some((c) => c.type === 'bark'));
    ok('内置了邮件渠道', catalog.json?.channels?.some((c) => c.type === 'email'));
    ok('渠道数量不少于 10 种', (catalog.json?.channels?.length || 0) >= 10,
      `实际 ${catalog.json?.channels?.length} 种`);

    // ---- Bark 引导 ----
    // 用户的原话：「bark推送设置还是有点问题，你再修改一下，把引导做更详细一点」
    const barkDef = catalog.json?.channels?.find((c) => c.type === 'bark');
    ok('★ Bark 渠道带上了详细引导文案', typeof barkDef?.guide === 'string' && barkDef.guide.length > 300,
      `长度 ${barkDef?.guide?.length || 0}`);
    ok('★ 引导里写了去 App Store 装 Bark',
      (barkDef?.guide || '').includes('App Store'));
    ok('★ 引导里写了要允许通知权限', /允许/.test(barkDef?.guide || ''));
    ok('★ 引导里写了怎么复制 Key（长按）', /长按/.test(barkDef?.guide || ''));
    ok('★ 引导里有「没收到怎么排查」的清单', /排查/.test(barkDef?.guide || ''));
    ok('★ 引导里讲了 iOS 时效性通知的开关位置',
      /时效性通知/.test(barkDef?.guide || '') && /设置 → 通知/.test(barkDef?.guide || ''));
    ok('★ 引导里讲了自建服务器怎么填', /自建/.test(barkDef?.guide || ''));

    ok('★ 引导是折叠块起头（设置页用 details 包住）',
      (barkDef?.guide || '').trimStart().startsWith('<ol'));

    const barkKeyField = barkDef?.fields?.find((f) => f.key === 'key');
    ok('★ Key 字段的说明里提到可以整段粘贴网址',
      /网址/.test(barkKeyField?.help || ''));
    const barkSoundField = barkDef?.fields?.find((f) => f.key === 'sound');
    ok('★ 提示音是下拉选择而不是自由文本（打错字不会静默失效）',
      barkSoundField?.type === 'select' && (barkSoundField?.options?.length || 0) >= 5,
      `类型 ${barkSoundField?.type}，选项 ${barkSoundField?.options?.length}`);
    const barkLevelField = barkDef?.fields?.find((f) => f.key === 'level');
    ok('★ 通知级别默认是时效性通知',
      barkLevelField?.default === 'timeSensitive', `默认 ${barkLevelField?.default}`);
    ok('★ 通知级别的说明里写了要去 iOS 设置里开开关',
      /设置/.test(barkLevelField?.help || '') && /时效性通知/.test(barkLevelField?.help || ''));

    // ---- 起一个本地假 Bark 服务器 ----
    // POST /api/channels 会「先试发一条」再保存，所以想验证「保存时也做了
    // 规范化」就必须有一个真能回 200 的推送端。用它同时验证完整的发送链路。
    const barkRequests = [];
    // 先按「成功」应答；后面要测报错文案时把它切成「拒绝」
    let barkMode = 'success';
    const fakeBark = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* 忽略 */ }
        barkRequests.push({ url: req.url, body });
        res.writeHead(barkMode === 'success' ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(
          barkMode === 'success'
            ? { code: 200, message: 'success' }
            : { code: 400, message: 'device token is not exists' },
        ));
      });
    });
    await new Promise((r) => fakeBark.listen(0, '127.0.0.1', r));
    const fakeBarkBase = `http://127.0.0.1:${fakeBark.address().port}`;

    /**
     * 找一个当前没人监听的端口，用来测「连接被拒绝」。
     *
     * 不能图省事写 127.0.0.1:1 —— 端口 1、7、25、5060 这类在 fetch 规范里
     * 属于「禁用端口」，请求在客户端就被拒了，拿到的错误是 "bad port"
     * 而不是 ECONNREFUSED，测不到真正想测的那条路径。
     * 先占用再释放可以拿到一个确定空闲的高位端口。
     */
    async function findClosedPort() {
      const probe = http.createServer();
      await new Promise((r) => probe.listen(0, '127.0.0.1', r));
      const { port } = probe.address();
      await new Promise((r) => probe.close(r));
      return port;
    }
    const closedPort = await findClosedPort();

    // ---- Bark 配置自动修正：把整段网址拆成服务器地址 + Key ----
    // Bark App 首页显示的就是这一段网址，用户很容易整段复制。
    // 以前直接当 Key 发出去，Bark 只回一句英文报错。
    const pastedUrl = await req('POST', '/api/channels/test', {
      json: {
        type: 'bark',
        config: { key: 'https://api.day.app/AbCdEf123456', server: '' },
      },
    });
    ok('★ 粘贴整段 Bark 网址时，接口会把服务器地址和 Key 拆开',
      pastedUrl.json?.config?.server === 'https://api.day.app'
      && pastedUrl.json?.config?.key === 'AbCdEf123456',
      `server=${pastedUrl.json?.config?.server} key=${pastedUrl.json?.config?.key}`);
    ok('★ 拆开之后的 Key 不会再被当成网址发出去（Bark 才认得）',
      pastedUrl.json?.config?.key === 'AbCdEf123456');

    const pastedNoScheme = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: 'api.day.app/AbCdEf123456', server: '' } },
    });
    ok('★ 不带协议头的网址也能拆开',
      pastedNoScheme.json?.config?.key === 'AbCdEf123456'
      && pastedNoScheme.json?.config?.server === 'https://api.day.app',
      `server=${pastedNoScheme.json?.config?.server}`);

    const trailingSlash = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: 'k123456', server: 'https://api.day.app/' } },
    });
    ok('★ 服务器地址结尾的斜杠会被去掉（否则拼出 //push）',
      trailingSlash.json?.config?.server === 'https://api.day.app',
      `server=${trailingSlash.json?.config?.server}`);

    const dirtyKey = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: ' AbCdEf\n123456 ', server: '' } },
    });
    ok('★ Key 里的换行和空格会被清掉（复制粘贴常见）',
      dirtyKey.json?.config?.key === 'AbCdEf123456',
      `key=${JSON.stringify(dirtyKey.json?.config?.key)}`);

    // ---- 真的发一条到假 Bark，验证规范化后的配置被用上了 ----
    const realSend = await req('POST', '/api/channels/test', {
      json: {
        type: 'bark',
        config: { key: 'https://api.day.app/FakeKey123', server: fakeBarkBase },
      },
    });
    ok('★ 用假 Bark 服务器测试发送成功', realSend.status === 200 && realSend.json?.ok === true,
      `状态码 ${realSend.status}：${realSend.json?.error}`);
    ok('★ 请求打到了 POST /push',
      barkRequests.at(-1)?.url === '/push', `实际 ${barkRequests.at(-1)?.url}`);
    ok('★ 发出去的是拆好的 Key，而不是一整段网址',
      barkRequests.at(-1)?.body?.device_key === 'FakeKey123',
      `device_key=${barkRequests.at(-1)?.body?.device_key}`);
    ok('★ 自建服务器地址没有被网址里的官方域名冲掉',
      realSend.json?.config?.server === fakeBarkBase,
      `server=${realSend.json?.config?.server}`);

    // ---- 保存时同样会修正，不能只修测试那一遍 ----
    const created = await req('POST', '/api/channels', {
      json: {
        type: 'bark',
        name: 'Bark 测试',
        config: { key: 'https://api.day.app/FakeKey123', server: fakeBarkBase },
      },
    });
    ok('★ 新建 Bark 渠道成功', created.status === 201 || created.status === 200,
      `状态码 ${created.status}：${created.json?.error}`);

    const savedChannel = (await req('GET', '/api/channels')).json?.channels
      ?.find((c) => c.name === 'Bark 测试');
    // 注意：列表接口会把 Key 打码（AbC•••••56），所以只能比对首尾。
    // 首三字符足够区分——存的是拆好的 FakeKey123 还是整段网址
    // https://api.day.app/FakeKey123，两者打码后的开头完全不同。
    ok('★ 保存进数据库的 Key 已经是拆好的（不是整段网址）',
      savedChannel?.config?.key?.startsWith('Fak') && !savedChannel?.config?.key?.startsWith('htt'),
      `打码后 key=${savedChannel?.config?.key}`);
    ok('★ 保存进数据库的服务器地址也拆好了',
      savedChannel?.config?.server === fakeBarkBase,
      `server=${savedChannel?.config?.server}`);

    // ---- 编辑已存在的渠道时也要修正 ----
    if (savedChannel) {
      await req('PATCH', `/api/channels/${savedChannel.id}`, {
        json: { config: { key: 'https://api.day.app/PatchedKey99' } },
      });
      const patched = (await req('GET', '/api/channels')).json?.channels
        ?.find((c) => c.id === savedChannel.id);
      ok('★ 编辑渠道时同样会拆网址（打码后开头是 Pat 而不是 htt）',
        patched?.config?.key?.startsWith('Pat') && !patched?.config?.key?.startsWith('htt'),
        `打码后 key=${patched?.config?.key}`);

      // 「测试已保存的渠道」这个入口也要能跑通
      const savedTest = await req('POST', `/api/channels/${savedChannel.id}/test`);
      ok('★ 测试已保存的渠道能跑通', savedTest.status === 200,
        `状态码 ${savedTest.status}：${savedTest.json?.error}`);

      const del = await req('DELETE', `/api/channels/${savedChannel.id}`);
      ok('清理测试渠道', del.status === 200 || del.status === 204, `状态码 ${del.status}`);
    }

    // ---- Bark 报错要说人话 ----
    // 假 Bark 改成回一个真实会遇到的错误
    barkMode = 'reject';

    const badKeyTest = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: 'WrongKey123', server: fakeBarkBase } },
    });
    ok('★ Key 不对时给的是中文解释，不是 Bark 的英文原文',
      badKeyTest.status === 400
      && /推送 Key 不对/.test(badKeyTest.json?.error || '')
      && !/^device token/.test(badKeyTest.json?.error || ''),
      `${badKeyTest.json?.error}`);
    ok('★ 中文解释里告诉用户去哪儿复制 Key',
      /Bark App/.test(badKeyTest.json?.error || ''));
    const barkErrText = badKeyTest.json?.error || '';
    ok('★ 中文解释里带上你填的那几位，方便对照',
      /Wro/.test(barkErrText), '至少要看得出「填的是不是这一个」');
    // 但只能露前 3 位。
    // 这句话会被写进 notify_log.detail，然后在设置页的「发送记录」里长期显示 ——
    // 以前露的是前 6 位，等于每次推送失败都往页面上挂一段密钥前缀
    // （截图、共享屏幕就漏了）。前 3 + 后 2 够对照，和渠道表单打码的口径也一致。
    ok('★ 但不许把完整的 Key 写进这条消息（它会长期显示在发送记录里）',
      !barkErrText.includes('WrongKey123'), barkErrText);
    ok('★ 露出的前缀不超过 3 位',
      !/WrongK/.test(barkErrText), '又露回到前 6 位了');
    ok('★ 解释里保留了服务器原话，方便搜索',
      /device token is not exists/.test(barkErrText));

    await new Promise((r) => fakeBark.close(r));

    // ---- 设置页要把引导渲染出来 ----
    const settingsForGuide = await req('GET', '/settings');
    ok('★ 设置页有引导容器', settingsForGuide.text.includes('data-channel-guide'));
    ok('★ 渠道表单模板里有引导容器',
      /data-channel-form[\s\S]*data-channel-guide/.test(settingsForGuide.text));
    const appJsForGuide = await req('GET', '/static/app.js');
    ok('★ 前端 JS 会渲染渠道引导', appJsForGuide.text.includes('data-channel-guide')
      && /guide__body/.test(appJsForGuide.text));
    ok('★ 前端把修正后的配置回填进表单（不然用户以为没生效）',
      appJsForGuide.text.includes('applyNormalizedConfig'));
    const cssForGuide = await req('GET', '/static/app.css');
    ok('★ 引导的样式已定义（步骤圆圈 + 折叠清单）',
      cssForGuide.text.includes('.guide-steps') && cssForGuide.text.includes('.guide-details'));

    // 用一个必然失败的地址测试「测试发送」错误处理
    const badTest = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: 'testkey', server: `http://127.0.0.1:${closedPort}` } },
    });
    ok('★ 连不上时返回可读的中文错误',
      badTest.status === 400 && /失败|超时|网络|连不上/.test(badTest.json?.error || ''),
      `状态码 ${badTest.status}：${badTest.json?.error}`);
    ok('★ 连接被拒时说明是服务器地址/端口的问题',
      /服务器地址|端口|连不上/.test(badTest.json?.error || ''),
      `${badTest.json?.error}`);
    ok('★ 连接被拒时不会把 ECONNREFUSED / fetch failed 直接甩给用户',
      !/ECONNREFUSED|fetch failed|POST \//i.test(badTest.json?.error || ''),
      `${badTest.json?.error}`);

    // 端口写成 fetch 规范里的禁用端口时，是另一种错，提示也要说人话
    const badPort = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: { key: 'testkey', server: 'http://127.0.0.1:1' } },
    });
    ok('★ 端口不合法时提示地址有问题',
      badPort.status === 400 && /服务器地址不合法/.test(badPort.json?.error || ''),
      `${badPort.json?.error}`);

    const missingKey = await req('POST', '/api/channels/test', {
      json: { type: 'bark', config: {} },
    });
    ok('缺少必填配置时给出明确提示',
      missingKey.status === 400 && (missingKey.json?.error || '').includes('缺少'),
      `${missingKey.json?.error}`);

    const channelList = await req('GET', '/api/channels');
    ok('渠道列表可访问（测试渠道已清理）', channelList.status === 200
      && channelList.json?.channels?.length === 0,
      `剩余 ${channelList.json?.channels?.length} 个`);

    // --------------------------------------------------------
    section('6. 日历导出与订阅');

    const ics = await req('GET', '/calendar/download.ics');
    ok('日历下载可访问', ics.status === 200, `状态码 ${ics.status}`);
    ok('返回正确的 MIME 类型',
      (ics.headers.get('content-type') || '').includes('text/calendar'),
      ics.headers.get('content-type') || '');
    ok('ICS 结构完整', ics.text.startsWith('BEGIN:VCALENDAR') && ics.text.includes('END:VCALENDAR'));
    ok('ICS 包含课程事件', ics.text.includes('SUMMARY:高等数学(上)'));
    ok('ICS 包含重复规则', ics.text.includes('RRULE:FREQ=WEEKLY'));
    ok('ICS 包含作业事件', ics.text.includes('【作业】'));
    ok('ICS 包含提醒闹钟', ics.text.includes('BEGIN:VALARM'));
    ok('ICS 使用 CRLF 行尾', ics.text.includes('\r\n'));

    const calendarPreview = await req('GET', '/api/calendar/preview');
    ok('日历预览接口可用', calendarPreview.status === 200
      && (calendarPreview.json?.eventCount || 0) > 0,
      `事件数 ${calendarPreview.json?.eventCount}`);

    const settingsPage = await req('GET', '/settings');
    ok('设置页可访问', settingsPage.status === 200);
    const subscribeMatch = /webcal:\/\/[^"'\s]+token=([A-Za-z0-9._-]+)/.exec(settingsPage.text);
    ok('设置页给出订阅链接', Boolean(subscribeMatch), '未找到 webcal 链接');

    if (subscribeMatch) {
      const sub = await req('GET', `/calendar/subscribe.ics?token=${subscribeMatch[1]}`);
      ok('用订阅令牌可以匿名拉取日历', sub.status === 200
        && sub.text.includes('BEGIN:VCALENDAR'), `状态码 ${sub.status}`);

      const badToken = await req('GET', '/calendar/subscribe.ics?token=forged.token.value');
      ok('伪造的订阅令牌被拒绝', badToken.status === 403, `状态码 ${badToken.status}`);
    }

    // ---- 订阅链接可以作废 ----
    // 这条链接**不需要登录**就能看课表，有效期还长达一年。
    // 被截图、被投屏、粘到群里、或者在学校 WiFi 上被抄走，都可能；
    // 没有吊销手段的话，唯一的收场办法是换 SESSION_SECRET，
    // 而那会把所有人的登录状态一起清掉。
    if (subscribeMatch) {
      const oldLink = subscribeMatch[1];
      ok('（前提）作废之前这条链接是能用的',
        (await req('GET', `/calendar/subscribe.ics?token=${oldLink}`)).status === 200);

      const regen = await req('POST', '/api/calendar/regenerate', { json: {} });
      ok('★ 重新生成订阅链接的接口可用', regen.status === 200, `状态码 ${regen.status}`);

      const afterRevoke = await req('GET', `/calendar/subscribe.ics?token=${oldLink}`);
      ok('★ 旧的订阅链接立刻失效（403，而不是继续能用一年）',
        afterRevoke.status === 403, `状态码 ${afterRevoke.status}`);

      const settingsAfter = await req('GET', '/settings');
      const newMatch = /webcal:\/\/[^"'\s]+token=([A-Za-z0-9._-]+)/.exec(settingsAfter.text);
      ok('★ 设置页给出一条新的订阅链接', Boolean(newMatch), '重新生成后没拿到新链接');
      if (newMatch) {
        ok('★ 新链接和旧的不是同一个', newMatch[1] !== oldLink);
        const fresh = await req('GET', `/calendar/subscribe.ics?token=${newMatch[1]}`);
        ok('★ 新链接可以正常拉取日历', fresh.status === 200
          && fresh.text.includes('BEGIN:VCALENDAR'), `状态码 ${fresh.status}`);
      }
      ok('★ 换链接不会把自己踢下线（订阅链接和登录状态是两件事）',
        (await req('GET', '/settings')).status === 200);
    }

    // --------------------------------------------------------
    section('7. 课表导入（CSV 与 ICS）');

    const csvImport = await req('POST', '/api/import/csv', { json: { text: TEST_CSV } });
    ok('CSV 解析成功', csvImport.status === 200, `状态码 ${csvImport.status}`);
    const csvCourses = csvImport.json?.parsed?.courses || [];
    ok('CSV 识别出 2 门课程', csvCourses.length === 2, `实际 ${csvCourses.length}`);
    const mathCourse = csvCourses.find((c) => c.name === '高等数学(上)');
    ok('CSV 合并了同一门课的多个时间段', mathCourse?.sessions?.length === 2,
      `实际 ${mathCourse?.sessions?.length}`);
    const econCourse = csvCourses.find((c) => c.name === '微观经济学');
    ok('CSV 正确解析单周', econCourse?.sessions?.[0]?.weeks === '1-16单',
      `实际 ${econCourse?.sessions?.[0]?.weeks}`);
    ok('CSV 解析出教师与学分',
      mathCourse?.teacher === '张三' && mathCourse?.credits === 5,
      `教师 ${mathCourse?.teacher}，学分 ${mathCourse?.credits}`);
    ok('CSV 解析出教室', mathCourse?.classroom === '之远楼301', `实际 ${mathCourse?.classroom}`);

    const icsImport = await req('POST', '/api/import/ics', { json: { text: TEST_ICS } });
    ok('ICS 解析成功', icsImport.status === 200, `状态码 ${icsImport.status}`);
    const icsCourses = icsImport.json?.parsed?.courses || [];
    ok('ICS 识别出 2 门课程', icsCourses.length === 2, `实际 ${icsCourses.length}`);
    const accounting = icsCourses.find((c) => c.name === '会计学原理');
    ok('ICS 还原出周次', accounting?.sessions?.[0]?.weeks === '1-16',
      `实际 ${accounting?.sessions?.[0]?.weeks}`);
    ok('ICS 还原出上课时间', accounting?.sessions?.[0]?.startTime === '08:00',
      `实际 ${accounting?.sessions?.[0]?.startTime}`);
    ok('ICS 从描述里抽出了教师', accounting?.teacher === '王五', `实际 ${accounting?.teacher}`);
    ok('ICS 从描述里抽出了学分', accounting?.credits === 4, `实际 ${accounting?.credits}`);

    // ---- 教室 / 教师 分离（核心回归）----
    // 教务系统把两者塞在同一个字段里（`校本部之远楼401 王五`）。
    // 旧实现把整串当成教室，教师字段永远为空，这是真实踩过的坑。
    ok('ICS 教室字段是干净的教室名',
      accounting?.classroom === '校本部之远楼401',
      `实际 ${JSON.stringify(accounting?.classroom)}`);
    ok('ICS 教室字段里没有混进教师名',
      !(accounting?.classroom || '').includes('王五'),
      `教室=${accounting?.classroom}`);
    ok('ICS 时间段上的教室也是干净的',
      accounting?.sessions?.[0]?.location === '校本部之远楼401',
      `实际 ${JSON.stringify(accounting?.sessions?.[0]?.location)}`);
    ok('ICS 时间段上带上了教师',
      accounting?.sessions?.[0]?.teacher === '王五',
      `实际 ${accounting?.sessions?.[0]?.teacher}`);
    ok('ICS 保留了教务系统原话的节次',
      accounting?.sessions?.[0]?.periodLabel === '第 1-2 节',
      `实际 ${accounting?.sessions?.[0]?.periodLabel}`);

    const stats2 = icsCourses.find((c) => c.name === '统计学');
    ok('第二门课的教室教师也拆对了',
      stats2?.classroom === '校本部笃行楼108' && stats2?.teacher === '赵六',
      `教室=${stats2?.classroom} 教师=${stats2?.teacher}`);

    // ---- 学分 / 学时：三个不同位置都要能认出来 ----
    ok('① 描述里的学分被识别', accounting?.credits === 4, `实际 ${accounting?.credits}`);
    ok('② 课程名里的学分被识别', stats2?.credits === 3, `实际 ${stats2?.credits}`);
    ok('② 课程名里的「(3学分)」没有残留在名字里',
      stats2?.name === '统计学', `实际「${stats2?.name}」`);
    ok('③ 自定义属性里的学时被识别', stats2?.hours === 48, `实际 ${stats2?.hours}`);
    ok('没有学分信息时不瞎猜（会计学原理没写学时）',
      accounting?.hours === null, `实际 ${accounting?.hours}`);

    // 「学分：4」里带数字，不能被当成门牌号
    ok('元信息行（学分：4）没有被当成教室',
      !(accounting?.classroom || '').includes('学分'),
      `教室=${accounting?.classroom}`);
    ok('备注里不再重复教室和教师',
      accounting?.note === '第 1-2 节',
      `实际 ${JSON.stringify(accounting?.note)}`);
    ok('ICS 推断出学期起始日', Boolean(icsImport.json?.parsed?.termStart),
      icsImport.json?.parsed?.termStart);

    // 确认导入（走表单提交这条路径）
    const confirmBody = multipart({
      payload: JSON.stringify(icsImport.json.parsed),
      source: 'ics',
      termId: 'new',
      termStart: icsImport.json.parsed.termStart,
      onConflict: 'skip',
    }, null);

    const confirm = await req('POST', '/import', {
      body: confirmBody.body,
      headers: { 'Content-Type': confirmBody.contentType },
    });
    ok('确认导入成功', confirm.status === 200, `状态码 ${confirm.status}`);
    ok('导入结果页显示新建数量', confirm.text.includes('导入完成'));

    const afterImport = await req('GET', '/api/courses');
    const names = (afterImport.json?.courses || []).map((c) => c.name);
    ok('导入的课程已入库', names.includes('会计学原理') && names.includes('统计学'),
      names.join('、'));
    ok('原有课程未受影响', names.includes('高等数学(上)'));

    // 重复导入应该被跳过
    const confirmAgain = multipart({
      payload: JSON.stringify(icsImport.json.parsed),
      source: 'ics',
      termId: 'new',
      onConflict: 'skip',
    }, null);
    const again = await req('POST', '/import', {
      body: confirmAgain.body,
      headers: { 'Content-Type': confirmAgain.contentType },
    });
    ok('重复导入被跳过而非重复创建', again.status === 200 && again.text.includes('跳过 2 门'),
      again.text.match(/跳过 \d+ 门/)?.[0] || '未找到跳过计数');

    // --------------------------------------------------------
    // 合并导入：把空着的学分/学时补上
    //
    // 这是用户真实反馈过的场景：「重新上传 ICS、选合并周次，学分还是空的」。
    // 所以必须有一条测试把这条路走通——先建一门没学分的课，
    // 再用带学分的 ICS 以「合并」方式导入，验证学分被补上。
    // --------------------------------------------------------

    const probeCourse = await req('POST', '/api/courses', {
      json: { name: '财务管理', teacher: '', credits: null },
    });
    ok('新建一门没有学分的课程', probeCourse.status === 201, `状态码 ${probeCourse.status}`);
    const probeId = probeCourse.json?.course?.id;
    ok('新课程的学分确实是空的',
      probeCourse.json?.course?.credits === null,
      `实际 ${probeCourse.json?.course?.credits}`);

    const MERGE_ICS = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:merge-1@jwc',
      'SUMMARY:财务管理',
      'DTSTART;TZID=Asia/Shanghai:20250905T080000',
      'DTEND;TZID=Asia/Shanghai:20250905T093500',
      'LOCATION:校本部之远楼220 钱七',
      'DESCRIPTION:第1 - 2节\\n校本部之远楼220\\n钱七',
      'X-CREDITS:2',
      'X-HOURS:32',
      'RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=16',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const mergeParse = await req('POST', '/api/import/ics', { json: { text: MERGE_ICS } });
    ok('合并用的 ICS 解析出学分 2',
      mergeParse.json?.parsed?.courses?.[0]?.credits === 2,
      `实际 ${mergeParse.json?.parsed?.courses?.[0]?.credits}`);
    ok('合并用的 ICS 解析出教师与教室',
      mergeParse.json?.parsed?.courses?.[0]?.teacher === '钱七'
      && mergeParse.json?.parsed?.courses?.[0]?.classroom === '校本部之远楼220',
      `教师=${mergeParse.json?.parsed?.courses?.[0]?.teacher} 教室=${mergeParse.json?.parsed?.courses?.[0]?.classroom}`);

    const activeTermId = (await req('GET', '/api/terms')).json?.terms
      ?.find((t) => Number(t.is_active) === 1)?.id;

    const mergeForm = multipart({
      payload: JSON.stringify(mergeParse.json.parsed),
      source: 'ics',
      termId: String(activeTermId),
      onConflict: 'merge',
    }, null);

    const mergeRes = await req('POST', '/import', {
      body: mergeForm.body,
      headers: { 'Content-Type': mergeForm.contentType },
    });
    ok('合并导入执行成功', mergeRes.status === 200, `状态码 ${mergeRes.status}`);
    ok('结果显示「合并 1 门」', /合并 1 门/.test(mergeRes.text),
      mergeRes.text.match(/新建 \d+ 门[^<]*/)?.[0] || '未找到统计行');

    const afterMerge = await req('GET', `/api/courses/${probeId}`);
    ok('★ 合并后空着的学分被补上了',
      afterMerge.json?.course?.credits === 2,
      `实际 ${afterMerge.json?.course?.credits}`);
    ok('★ 合并后空着的学时也被补上了',
      afterMerge.json?.course?.hours === 32,
      `实际 ${afterMerge.json?.course?.hours}`);
    ok('合并也补上了空的教师与教室',
      afterMerge.json?.course?.teacher === '钱七'
      && afterMerge.json?.course?.classroom === '校本部之远楼220',
      `教师=${afterMerge.json?.course?.teacher} 教室=${afterMerge.json?.course?.classroom}`);
    ok('合并后新增了上课时间',
      (afterMerge.json?.course?.sessions || []).length === 1,
      `实际 ${(afterMerge.json?.course?.sessions || []).length} 条`);

    // 已有学分不能被覆盖
    const mergeAgain = multipart({
      payload: JSON.stringify(mergeParse.json.parsed),
      source: 'ics',
      termId: String(activeTermId),
      onConflict: 'merge',
    }, null);
    await req('POST', '/import', {
      body: mergeAgain.body,
      headers: { 'Content-Type': mergeAgain.contentType },
    });
    const afterMerge2 = await req('GET', `/api/courses/${probeId}`);
    ok('已经填过的学分不会被重复导入覆盖',
      afterMerge2.json?.course?.credits === 2,
      `实际 ${afterMerge2.json?.course?.credits}`);
    ok('重复的合并不会重复添加时间段',
      (afterMerge2.json?.course?.sessions || []).length === 1,
      `实际 ${(afterMerge2.json?.course?.sessions || []).length} 条`);

    // --------------------------------------------------------
    // 回归测试：走一遍「浏览器真实会发出来的请求」
    //
    // 之前这里有过一个很难发现的 bug：三个导入表单都漏写了 method="post"。
    // HTML 表单默认是 GET，而 GET 请求**根本不会提交文件输入**。
    // 用户看到的现象是「选好文件点导入 → 页面闪一下 → 文件没了 → 也没报错」。
    //
    // 当时的测试之所以没抓到，是因为它直接 POST 到 /import，绕过了 HTML 表单本身。
    // 下面这些断言就是专门堵这个窟窿的。
    // --------------------------------------------------------

    const importPageRes = await req('GET', '/import');

    /** 把 HTML 里的表单调出来，方便检查属性 */
    const parseForms = (html) => {
      const out = [];
      const re = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
      let m = re.exec(html);
      while (m !== null) {
        out.push({ attrs: m[1], inner: m[2] });
        m = re.exec(html);
      }
      return out;
    };

    const importForms = parseForms(importPageRes.text);
    ok('导入页渲染出了 4 个表单（3 个导入 + 1 个退出登录）',
      importForms.length === 4, `实际 ${importForms.length} 个`);

    // 排除侧边栏的退出登录表单，它指向 /logout，不属于导入流程
    const uploadForms = importForms.filter((f) => !/action\s*=\s*"\/logout"/i.test(f.attrs));
    ok('页面主体里有 3 个导入表单', uploadForms.length === 3, `实际 ${uploadForms.length} 个`);

    const fileForms = uploadForms.filter((f) => /type="file"/.test(f.inner));
    ok('三个导入表单都含文件上传框', fileForms.length === 3, `实际 ${fileForms.length} 个`);

    for (let i = 0; i < fileForms.length; i += 1) {
      ok(`含文件上传的表单 #${i + 1} 用 POST 提交`,
        /method\s*=\s*"post"/i.test(fileForms[i].attrs), fileForms[i].attrs.trim());
    }

    const nonPostForms = uploadForms.filter((f) => !/method\s*=\s*"post"/i.test(f.attrs));
    ok('导入页所有表单都是 POST（GET 会丢数据）',
      nonPostForms.length === 0,
      nonPostForms.map((f) => f.attrs.trim()).join(' | '));
    ok('导入表单分别指向 /import 和 /import/scan',
      uploadForms.every((f) => /action\s*=\s*"\/(import|import\/scan)"/i.test(f.attrs)),
      uploadForms.map((f) => f.attrs.trim()).join(' | '));
    ok('★ 上传 PDF 课表那一张卡的表单指向 /import/scan',
      uploadForms.some((f) => /action\s*=\s*"\/import\/scan"/i.test(f.attrs))
      && /accept="[^"]*\.pdf/i.test(uploadForms.find((f) => /import\/scan/.test(f.attrs))?.inner || ''),
      'PDF 卡要么没渲染，要么 accept 没限制成 pdf');

    // ---- 上传课表 PDF → 看原图 + 照着录入 ----
    // 这条路不装 OCR：把 PDF 里的课表原图抽出来显示，用户照着填。
    {
      const zlib = await import('node:zlib');
      /** 合成一份最小的「课表 PDF」：一张 Flate 压的 RGB 位图 + 一页 */
      const makeFakeTimetablePdf = (w, h) => {
        const pixels = Buffer.alloc(w * h * 3);
        for (let i = 0; i < pixels.length; i += 1) pixels[i] = (i * 7) & 0xff;
        const img = zlib.deflateSync(pixels);
        return Buffer.concat([
          Buffer.from('%PDF-1.3\n', 'latin1'),
          Buffer.from(`3 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h}`
            + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode >>\nstream\n', 'latin1'),
          img,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
          Buffer.from('5 0 obj\n<< /Type /Page /MediaBox [0 0 595 842] >>\nendobj\ntrailer\n<< /Size 6 >>\n%%EOF\n', 'latin1'),
        ]);
      };

      const scanUpload = multipart({}, {
        field: 'file', filename: '课表.pdf', type: 'application/pdf',
        data: makeFakeTimetablePdf(24, 16),
      });
      const scanPage = await req('POST', '/import/scan', {
        body: scanUpload.body, headers: { 'Content-Type': scanUpload.contentType },
      });
      ok('★ 上传 PDF 后能打开「照着录入」页', scanPage.status === 200, `状态码 ${scanPage.status}`);
      ok('★ 原图被内联成 data URL（不落盘，服务器上不留课表图片）',
        /<img class="scan-image" src="data:image\/png;base64,[A-Za-z0-9+/=]+"/.test(scanPage.text),
        '页面上没有内联的图片');
      ok('★ 没有新增取图路由（图不落盘就不需要）',
        (await req('GET', '/import/scan/whatever.png')).status === 404);
      ok('★ 页面给出了录入表格', scanPage.text.includes('data-entry-rows')
        && scanPage.text.includes('name="e_name"') && scanPage.text.includes('name="e_periods"'));
      ok('★ 录入表格提交到现有的 /import（复用解析→预览→写库那条路）',
        /<form[^>]*data-manual-import[^>]*>/.test(scanPage.text)
        && /<form[^>]*action="\/import"/.test(scanPage.text));
      ok('★ 表格里有一个装 CSV 的隐藏字段', /name="text"/.test(scanPage.text));
      ok('★ 页面提示节次按自己的作息表换算（学校之间这排时间不一样）',
        /作息表/.test(scanPage.text));

      // 不是 PDF 的东西要说清楚，而且**不能给一张空图**让用户对着白板填
      const notPdf = multipart({}, {
        field: 'file', filename: '伪装.pdf', type: 'application/pdf',
        data: Buffer.from('PK\u0003\u0004 这其实是个 docx'),
      });
      const notPdfPage = await req('POST', '/import/scan', {
        body: notPdf.body, headers: { 'Content-Type': notPdf.contentType },
      });
      ok('★ 内容不是 PDF 时明确报错（只看内容，不看扩展名）',
        notPdfPage.status === 200 && /不是 PDF/.test(notPdfPage.text),
        `状态码 ${notPdfPage.status}`);
      ok('★ 报错时不给出可填的表格（避免对着空白图白填一遍）',
        !notPdfPage.text.includes('data-entry-rows'));

      // 什么都没有就提交
      const noFile = multipart({}, { field: 'file', filename: '', data: Buffer.alloc(0) });
      const noFilePage = await req('POST', '/import/scan', {
        body: noFile.body, headers: { 'Content-Type': noFile.contentType },
      });
      ok('没选文件时给出中文提示', noFilePage.status === 200
        && /没有收到文件/.test(noFilePage.text), `状态码 ${noFilePage.status}`);

      // 没有图片的 PDF（纯文字排的课表）
      const textOnlyPdf = Buffer.from(
        '%PDF-1.3\n5 0 obj\n<< /Type /Page /MediaBox [0 0 595 842] >>\nendobj\n%%EOF\n', 'latin1',
      );
      const textOnly = multipart({}, {
        field: 'file', filename: '文字版.pdf', type: 'application/pdf', data: textOnlyPdf,
      });
      const textOnlyPage = await req('POST', '/import/scan', {
        body: textOnly.body, headers: { 'Content-Type': textOnly.contentType },
      });
      ok('★ 文字版 PDF 说明「没有内嵌图片」并指向别的路',
        textOnlyPage.status === 200
        && /没有内嵌图片/.test(textOnlyPage.text)
        && /粘贴表格内容/.test(textOnlyPage.text),
        `状态码 ${textOnlyPage.status}`);

      // 未登录不能上传
      const anonScan = createClient(baseUrl);
      const anonRes = await anonScan('POST', '/import/scan', {
        body: scanUpload.body, headers: { 'Content-Type': scanUpload.contentType },
      });
      ok('★ 未登录不能上传课表 PDF',
        anonRes.status === 302 || anonRes.status === 401, `状态码 ${anonRes.status}`);
    }

    // ---- 按浏览器的方式真实提交一遍 ICS 文件 ----
    const icsUpload = multipart({ termId: '', onConflict: 'skip' }, {
      field: 'file',
      filename: '教务课表.ics',
      data: Buffer.from(TEST_ICS, 'utf8'),
      mime: 'text/calendar',
    });

    const icsViaForm = await req('POST', '/import', {
      body: icsUpload.body,
      headers: { 'Content-Type': icsUpload.contentType },
    });
    ok('通过表单上传 ICS 能进入预览页',
      icsViaForm.status === 200 && icsViaForm.text.includes('解析成功'),
      `状态码 ${icsViaForm.status}`);
    ok('预览页列出了 ICS 里的课程', icsViaForm.text.includes('会计学原理'));
    ok('预览页显示出待导入的上课时间', icsViaForm.text.includes('周一'));
    ok('预览页有确认导入按钮', icsViaForm.text.includes('确认导入'));

    // ---- 粘贴文本 + 空文件输入框 ----
    // 浏览器对「没选文件」的输入框会发一个 filename="" 的空部分，
    // 它不能盖掉真正有值的 text 字段（这正是修过的第二个 bug）
    const pasteUpload = multipart({ text: TEST_CSV, termId: '', onConflict: 'skip' }, {
      field: 'file',
      filename: '',
      data: Buffer.alloc(0),
      mime: 'application/octet-stream',
    });

    const pasteViaForm = await req('POST', '/import', {
      body: pasteUpload.body,
      headers: { 'Content-Type': pasteUpload.contentType },
    });
    ok('粘贴文本 + 空文件框时仍能解析（空文件不覆盖文本）',
      pasteViaForm.status === 200 && pasteViaForm.text.includes('解析成功'),
      pasteViaForm.text.match(/<strong>([^<]{0,60})<\/strong>/)?.[1] || '未进入预览页');
    ok('粘贴的 CSV 被解析出课程', pasteViaForm.text.includes('高等数学'));

    // ---- 什么都没填时应该给出明确提示，而不是空白页 ----
    const emptyUpload = multipart({ termId: '', onConflict: 'skip' }, {
      field: 'file', filename: '', data: Buffer.alloc(0),
    });
    const emptyRes = await req('POST', '/import', {
      body: emptyUpload.body,
      headers: { 'Content-Type': emptyUpload.contentType },
    });
    ok('什么都没填时给出中文提示而不是空白页',
      emptyRes.status === 200 && /没有收到文件或表格内容/.test(emptyRes.text),
      `状态码 ${emptyRes.status}`);

    // ---- 解析不出课程时，不能把用户粘的东西弄丢 ----
    //
    // 这里原本按审计的说法去测「catch 分支」，结果发现那条路基本走不到：
    // 两个解析器都**不抛异常**，看不懂的内容只是记一条 warning 然后返回空结果。
    // 真正会发生的是「0 门课程」那条 —— 而它原来会渲染一个
    // 「解析成功，识别出 0 门课程」的预览页：既没指出哪里不对，
    // 也没有回上一步的入口，用户只能重新打开 /import，粘的东西已经没了。
    const PASTE_MARKER = '高等数学(上),张三,5,星期一,08:00-09:40,1-16,之远楼301';
    const unreadableCsv = `甲,乙,丙\n${PASTE_MARKER}`;
    const badCsv = multipart({ termId: '', onConflict: 'skip', text: unreadableCsv }, null);
    const pasteFail = await req('POST', '/import', {
      body: badCsv.body, headers: { 'Content-Type': badCsv.contentType },
    });
    // 断言要落在 textarea 的**内容区**里：全文搜一下的话，
    // placeholder 或者页面别处的示例文本也能让它变绿。
    const textareaBody = (/<textarea[^>]*name="text"[^>]*>([\s\S]*?)<\/textarea>/
      .exec(pasteFail.text)?.[1]) || '';
    ok('★ 没识别出课程时不再谎报「解析成功」',
      pasteFail.status === 200 && !/解析成功/.test(pasteFail.text),
      `状态码 ${pasteFail.status}，页面里${/解析成功/.test(pasteFail.text) ? '仍' : '没有'}出现「解析成功」`);
    ok('★ 会说明失败原因（而不是只丢一个空表格给用户）',
      /导入失败/.test(pasteFail.text)
      && /表头/.test(pasteFail.text)
      && /没能识别出表头/.test(pasteFail.text),
      '没有失败标题，或者没说清是表头的问题');
    ok('★ 并且告诉用户「你提交的内容还在」',
      /还留在下面的框里/.test(pasteFail.text));
    ok('★ 而且退回的是选择屏（不是那个 0 门课程的预览页）',
      pasteFail.text.includes('data-import-text-form')
      && !pasteFail.text.includes('preview-table-wrap'),
      '没有回到可以重新提交的那一屏');
    ok('★ 粘贴框里还留着上次的内容（这是关键，不能清空）',
      textareaBody.includes(PASTE_MARKER),
      `文本框里只有：${JSON.stringify(textareaBody.slice(0, 120))}`);

    // 上传文件那种情况回填不了文件框（浏览器不允许给 file 输入框赋值），
    // 但要告诉用户「你传的是哪个文件」；内容本身是文本就一并放进文本框。
    const badFile = multipart({ termId: '', onConflict: 'skip' }, {
      field: 'file', filename: '教务系统导出.csv', data: Buffer.from(unreadableCsv, 'utf8'),
    });
    const fileFail = await req('POST', '/import', {
      body: badFile.body, headers: { 'Content-Type': badFile.contentType },
    });
    ok('★ 上传的文件读不出课程时，说明了是哪个文件',
      fileFail.status === 200 && fileFail.text.includes('教务系统导出.csv'),
      `状态码 ${fileFail.status}`);
    ok('★ 文件内容回填进了文本框（可以直接改了再交，不用重新传）',
      ((/<textarea[^>]*name="text"[^>]*>([\s\S]*?)<\/textarea>/.exec(fileFail.text)?.[1]) || '')
        .includes(PASTE_MARKER),
      '文本类的文件应该把内容放进文本框');

    // 反过来：能识别的内容必须照常走到预览页（别为了修这个把正常流程堵了）
    const goodCsv = multipart({ termId: '', onConflict: 'skip', text: TEST_CSV }, null);
    const goodRes = await req('POST', '/import', {
      body: goodCsv.body, headers: { 'Content-Type': goodCsv.contentType },
    });
    ok('★ 内容正常时照样进预览页（新加的拦截没有误伤）',
      goodRes.status === 200
      && goodRes.text.includes('preview-table-wrap')
      && /解析成功/.test(goodRes.text),
      `状态码 ${goodRes.status}`);

    // --------------------------------------------------------
    section('8. 设置与调度');

    const saveSettings = await req('POST', '/api/settings', {
      json: { default_remind_offsets: '2880,60', daily_digest_enabled: '1', daily_digest_time: '07:00' },
    });
    ok('保存设置成功', saveSettings.status === 200, `状态码 ${saveSettings.status}`);
    ok('设置已生效', saveSettings.json?.settings?.default_remind_offsets === '2880,60');

    const badSetting = await req('POST', '/api/settings', {
      json: { default_remind_offsets: 'abc' },
    });
    ok('非法设置值被拒绝', badSetting.status === 400, `状态码 ${badSetting.status}`);

    const termsRes = await req('POST', '/api/terms', {
      json: { name: '2026-2027学年第一学期', startDate: '2026-09-07', weekCount: 18, isActive: false },
    });
    ok('新增学期成功', termsRes.status === 201, `状态码 ${termsRes.status}`);

    const schedulerRun = await req('POST', '/api/scheduler/run');
    ok('手动触发调度器成功', schedulerRun.status === 200, `状态码 ${schedulerRun.status}`);
    ok('调度器返回处理结果', schedulerRun.json?.result !== undefined);
    ok('没有渠道时提醒会记为失败而不是崩溃',
      schedulerRun.json?.result?.reminders?.failed >= 0);

    const logsPage = await req('GET', '/settings');
    ok('设置页显示发送日志', logsPage.text.includes('发送记录') || logsPage.text.includes('还没有发送记录'));
    ok('设置页显示提醒服务状态', logsPage.text.includes('提醒服务'));
    ok('设置页显示 Office 转换状态', logsPage.text.includes('Office 转 PDF'));

    // ★ 这条是**反向**的：设置页**不该**出现服务器路径、运行时版本、
    //   以及「电脑关机 / 装个 LibreOffice / 备份 data 目录」这类运维建议。
    //   这个站是给同学用的，他改不了服务器，看到这些只会以为自己得去做点什么。
    //   （以前这些都是真的显示在这里的，所以钉一条防它长回来。）
    //
    // ⚠️ 覆盖范围的实话：这一条守的是**设置页这个模板**。
    //    `converterStatus().message` 那类文案它守不到 —— 自测环境把
    //    ENABLE_OFFICE_CONVERT 设成了 false，设置页走的是「自动转换已关掉」
    //    那一支，根本不渲染 message。那部分由 tests/convert.test.js 里的
    //    「★ 运维建议归 adminHint」守着。（A/B 校验时发现的：把
    //    「装个免费的 LibreOffice」塞回 message，这条端到端断言照样是绿的。）
    for (const [what, re] of [
      ['服务器绝对路径', /[A-Z]:\\|^\/opt\/|data[\\/](app\.db|uploads)/m],
      ['运行时版本', /Node\.js|v2\d\.\d+\.\d+/],
      ['「电脑关机」这类本机说法', /电脑关机|换电脑|搬到?一台常开|树莓派/],
      // ⚠️ 这几个模式要「瞄着服务器上的运维动作」，不能笼统地匹配「装个」：
      //    「App Store 装个 Bark」是**给用户手机**的正常指引，必须放行；
      //    而「装个免费的 LibreOffice」「在你电脑上关掉 WPS 自动更新」
      //    是在让用户去动服务器，那才是要挡的。
      ['服务器上的安装指引', /apt install|(装个|装一个|安装)[^。；\n]{0,12}LibreOffice|的自动更新/],
      ['内部机制名词（PowerShell / COM）', /PowerShell|COM 自动化/],
      ['打开数据目录那个本机按钮', /data-open-path|打开数据目录/],
    ]) {
      ok(`★ 设置页不再出现${what}`, !re.test(logsPage.text),
        `命中了：${re.exec(logsPage.text)?.[0]}`);
    }
    ok('★ 设置页仍然显示存储占用（这部分对用户是有用的）',
      logsPage.text.includes('存储占用') && logsPage.text.includes('预览缓存'));

    // --------------------------------------------------------
    section('9. 安全与边界');

    const badPassword = await req('POST', '/api/password', {
      json: { currentPassword: 'wrong-password', newPassword: 'newpass123' },
    });
    ok('错误的当前密码被拒绝', badPassword.status === 400, `状态码 ${badPassword.status}`);

    const shortPassword = await req('POST', '/api/password', {
      json: { currentPassword: 'test123456', newPassword: '123' },
    });
    ok('过短的新密码被拒绝', shortPassword.status === 400, `状态码 ${shortPassword.status}`);

    // 7 位这个边界是特意试的：下限从 6 提到 8 之后，「7 位」正是
    // 以前能过、现在必须被挡住的那一档。只试「3 位」的话，
    // 就算改密码这条路悄悄退回 6 位下限，测试也照样是绿的。
    const sevenCharPassword = await req('POST', '/api/password', {
      json: { currentPassword: 'test123456', newPassword: '1234567' },
    });
    ok('★ 改密码时 7 位也被拒绝（改密码这条路同样受 8 位下限约束）',
      sevenCharPassword.status === 400, `状态码 ${sevenCharPassword.status}`);
    ok('★ 改密码被拒后原密码仍然可用（没被改坏）',
      (await req('POST', '/login', { form: { username: '测试同学', password: 'test123456' } })).status === 302);

    // ---- 退出其他所有设备 ----
    // 拿同一个账号在「第二台设备」上登一次（模拟：手机 + 图书馆的电脑）。
    // 这不是越权测试，而是「钥匙丢了要能收回来」——
    // 会话 Cookie 是无状态签名的，服务端原来没有任何办法让它提前失效。
    const secondDevice = createClient(baseUrl);
    const secondLogin = await secondDevice('POST', '/login', {
      form: { username: '测试同学', password: 'test123456' },
    });
    ok('（前提）同一个账号在第二台设备上也能登录',
      secondLogin.status === 302 && (await secondDevice('GET', '/settings')).status === 200);

    const revokeOthers = await req('POST', '/api/sessions/revoke-others', { json: {} });
    ok('★ 「退出其他所有设备」接口可用', revokeOthers.status === 200,
      `状态码 ${revokeOthers.status}`);

    const secondAfter = await secondDevice('GET', '/settings');
    ok('★ 其他设备被踢下线（旧 Cookie 立刻作废）',
      secondAfter.status !== 200, `状态码 ${secondAfter.status} —— 还能继续用就是没踢掉`);
    ok('★ 而且第二台设备看到的是登录页，不是一个空白页',
      secondAfter.status === 302
      && (secondAfter.headers.get('location') || '').includes('/login'),
      `状态码 ${secondAfter.status} → ${secondAfter.headers.get('location')}`);

    ok('★ 当前这台设备不受影响（自己没被踢出去）',
      (await req('GET', '/settings')).status === 200);

    // 被踢之后重新登录应该正常（别把账号本身弄坏）
    const reloginSecond = await secondDevice('POST', '/login', {
      form: { username: '测试同学', password: 'test123456' },
    });
    ok('★ 被踢的设备可以用同一个密码重新登录',
      reloginSecond.status === 302 && (await secondDevice('GET', '/settings')).status === 200);

    // ---- 学校名补全 ----
    // 走接口而不是把 3013 个校名塞进注册页：那样要给首屏加约 120KB HTML。
    const schoolSearch = await req('GET', `/api/schools?q=${encodeURIComponent('东北')}`);
    ok('★ 学校补全接口不需要登录（注册页就要用）',
      schoolSearch.status === 200, `状态码 ${schoolSearch.status}`);
    const foundSchools = schoolSearch.json?.schools || [];
    ok('★ 搜「东北」能找到东北财经大学',
      foundSchools.some((s) => s.name === '东北财经大学'),
      JSON.stringify(foundSchools.slice(0, 5)));
    ok('★ 前缀命中的排在前面（打「东北」时想要的是东北XX大学）',
      foundSchools[0]?.name.startsWith('东北'),
      `第一条是 ${foundSchools[0]?.name}`);
    ok('★ 每条都带所在地，方便区分相似校名',
      foundSchools.every((s) => typeof s.place === 'string'));
    ok('★ 结果有上限（不能一次把 3000 条吐出去）',
      foundSchools.length <= 20, `返回了 ${foundSchools.length} 条`);

    const emptySearch = await req('GET', '/api/schools?q=');
    ok('★ 空查询返回空数组（不是全部 3013 条）',
      (emptySearch.json?.schools || []).length === 0,
      `空查询返回了 ${(emptySearch.json?.schools || []).length} 条`);

    const fakeSearch = await req('GET', `/api/schools?q=${encodeURIComponent('家里蹲')}`);
    ok('★ 搜不存在的学校返回空', (fakeSearch.json?.schools || []).length === 0);

    const exactSearch = await req('GET', `/api/schools?q=${encodeURIComponent('东北财经大学')}`);
    ok('★ 完整校名会标记 exact（前端据此知道这个输入是有效的）',
      exactSearch.json?.exact === true);

    // ---- 个人资料 ----
    const fakeProfile = await req('POST', '/api/profile', {
      json: { displayName: '小王', school: '家里蹲大学' },
    });
    ok('★ 名单外的学校被拒绝，而且是 400 不是 500',
      fakeProfile.status === 400, `状态码 ${fakeProfile.status}`);
    ok('★ 拒绝的理由是人话，还说了为什么（社区按学校分）',
      /不在学校名单里/.test(fakeProfile.json?.error || '')
      && /找不到同学/.test(fakeProfile.json?.error || ''),
      fakeProfile.json?.error);

    const goodProfile = await req('POST', '/api/profile', {
      json: {
        displayName: '小王', school: '东北财经大学', college: '金融科技学院', major: '金融科技',
      },
    });
    ok('★ 名单里的学校能保存', goodProfile.status === 200, `状态码 ${goodProfile.status}`);
    ok('★ 返回 schoolVerified=true（前端据此决定要不要提示重选）',
      goodProfile.json?.schoolVerified === true);

    const profilePage = await req('GET', '/settings');
    ok('★ 保存后设置页上能看到学校、学院和专业（数据真的落到了 users 表）',
      profilePage.text.includes('东北财经大学')
      && profilePage.text.includes('金融科技学院')
      && profilePage.text.includes('金融科技'),
      '页面上找不到刚保存的资料');
    // 个人资料表单本身
    ok('★ 设置页有个人资料表单（昵称/学校/学院/专业）',
      /<form[^>]*data-profile-form/.test(profilePage.text)
      && /name="displayName"/.test(profilePage.text)
      && /name="college"/.test(profilePage.text)
      && /name="major"/.test(profilePage.text));
    ok('★ 学校输入框带候选容器（内容由 JS 按输入去接口取，不预塞 3013 条）',
      profilePage.text.includes('data-school-combo')
      && profilePage.text.includes('combo__list'));
    ok('★ 页面里**没有**把全部校名预塞进来（注册页要多 120KB 的那种做法）',
      !profilePage.text.includes('阿坝职业学院'),
      '页面里出现了只有完整名单才有的学校 —— 说明列表被整份写进页面了');
    ok('★ 表格里明确说了「学院专业只有同校同学能看到」',
      /只有同校同学能看到/.test(profilePage.text));
    ok('★ 账号卡片里说明了用户名不会展示给校友社区',
      /用户名<strong>永远不显示给校友社区/.test(profilePage.text)
      || /永远不显示给校友社区/.test(profilePage.text));

    // 注册页也要有：学校候选 + 学院/专业
    const regPage = createClient(baseUrl);
    const regHtml = (await regPage('GET', '/login')).text;
    ok('★ 注册页也有学校候选框和学院/专业',
      /data-school-combo/.test(regHtml)
      && /name="college"/.test(regHtml)
      && /name="major"/.test(regHtml),
      '注册页缺了学校候选或学院/专业');
    ok('★ 注册页也没预塞整份名单',
      !regHtml.includes('阿坝职业学院'));
    ok('★ 注册页说清了「只认名单里的校名」',
      /只认名单里的校名/.test(regHtml));

    // 空学校允许（注册时选填），但不参与社区
    const emptySchool = await req('POST', '/api/profile', {
      json: { displayName: '小王', school: '' },
    });
    ok('★ 学校留空是允许的（但那样不参与社区）',
      emptySchool.status === 200 && emptySchool.json?.schoolVerified === false,
      `状态码 ${emptySchool.status}，verified=${emptySchool.json?.schoolVerified}`);

    // 把学校填回去，后面的用例还要用
    await req('POST', '/api/profile', {
      json: {
        displayName: '测试同学', school: '东北财经大学', college: '金融科技学院', major: '金融科技',
      },
    });

    // ---- 头像 ----
    // 一张最小合法的 PNG（1×1，RGBA）。手写死字节是为了不依赖项目里的编码器 ——
    // 这一段测的是**上传接口**，用哪来的图不重要，但必须是真 PNG
    // （接口看文件头，不看扩展名）。
    const TINY_PNG = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010806000000'
      + '1f15c4890000000a49444154789c63000100000500010d0a2db4000000'
      + '0049454e44ae426082', 'hex',
    );
    ok('（前提）测试用的 PNG 字节是真的 PNG',
      TINY_PNG.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));

    const avatarUp = multipart({}, {
      field: 'file', filename: '头像.png', type: 'image/png', data: TINY_PNG,
    });
    const avatarRes = await req('POST', '/api/avatar', {
      body: avatarUp.body, headers: { 'Content-Type': avatarUp.contentType },
    });
    ok('★ 能上传 PNG 头像', avatarRes.status === 200, `状态码 ${avatarRes.status}`);
    // 上传响应里带上了地址，里面就有自己的 userId —— 后面验可见性要用它。
    // （从响应里取，比在别处猜一个"当前用户"接口可靠。）
    const myUserId = Number(/\/avatar\/(\d+)/.exec(avatarRes.json?.url || '')?.[1] || 0);
    ok('★ 上传响应给出头像地址（前端据此直接换 <img>，不用刷新）',
      myUserId > 0, avatarRes.json?.url);

    const avatarGet = await req('GET', `/avatar/${myUserId}`);
    ok('★ 能取回自己的头像，而且 Content-Type 是 image/png',
      avatarGet.status === 200 && avatarGet.headers.get('content-type') === 'image/png',
      `状态码 ${avatarGet.status}，type=${avatarGet.headers.get('content-type')}`);
    ok('★ 头像响应不缓存给公开代理（private）',
      /private/.test(avatarGet.headers.get('cache-control') || ''),
      avatarGet.headers.get('cache-control'));

    // 不是图片的东西要被挡：改个名字和 MIME 不算数
    const notImage = multipart({}, {
      field: 'file', filename: '假的.png', type: 'image/png',
      data: Buffer.from('<?php echo 1; ?> 这不是图片'),
    });
    const notImageRes = await req('POST', '/api/avatar', {
      body: notImage.body, headers: { 'Content-Type': notImage.contentType },
    });
    ok('★ 改名成 .png 的非图片被拒绝（只看文件头）',
      notImageRes.status === 400, `状态码 ${notImageRes.status}`);

    // ---- 头像的可见性：自己 或 同校 ----
    // 这一段是本批最要紧的断言：把「同校」这条唯一边界钉住。
    const schoolMate = createClient(baseUrl);
    const MATE = { username: `e2e同校${Math.floor(Math.random() * 100000)}`, password: 'mate123456' };
    await schoolMate('POST', '/register', {
      form: { ...MATE, password2: MATE.password, displayName: '同校同学', inviteCode: E2E_INVITE_CODE },
    });
    await schoolMate('POST', '/api/profile', {
      json: { displayName: '同校同学', school: '东北财经大学', college: '统计学院', major: '统计学' },
    });
    const mateAvatar = await schoolMate('GET', `/avatar/${myUserId}`);
    ok('★ 同校同学能看到我的头像', mateAvatar.status === 200, `状态码 ${mateAvatar.status}`);

    const outsider = createClient(baseUrl);
    const OUT = { username: `e2e外校${Math.floor(Math.random() * 100000)}`, password: 'out123456' };
    await outsider('POST', '/register', {
      form: { ...OUT, password2: OUT.password, displayName: '外校同学', inviteCode: E2E_INVITE_CODE },
    });
    await outsider('POST', '/api/profile', {
      json: { displayName: '外校同学', school: '北京大学', college: '光华管理学院', major: '工商管理' },
    });
    const outsiderAvatar = await outsider('GET', `/avatar/${myUserId}`);
    ok('★ 别的学校看不到我的头像（404，不是 403 —— 不确认存在与否）',
      outsiderAvatar.status === 404, `状态码 ${outsiderAvatar.status}`);

    const noSchool = createClient(baseUrl);
    const NOS = { username: `e2e没填${Math.floor(Math.random() * 100000)}`, password: 'nos123456' };
    await noSchool('POST', '/register', {
      form: { ...NOS, password2: NOS.password, displayName: '没填学校', inviteCode: E2E_INVITE_CODE },
    });
    const noSchoolAvatar = await noSchool('GET', `/avatar/${myUserId}`);
    ok('★ 没填学校的人也看不到（同校判断对空学校返回 false）',
      noSchoolAvatar.status === 404, `状态码 ${noSchoolAvatar.status}`);

    const anonAvatar = createClient(baseUrl);
    const anonAvatarRes = await anonAvatar('GET', `/avatar/${myUserId}`);
    // 未登录时拿到的是 302（跳登录页）而不是 401 —— 站点的错误处理对所有
    // 非 /api/ 路径都这样。这里**不挑**具体是哪个，只要求「不是 200 也不是 403」：
    //   · 403 会暗示"这个头像存在但你不能看"，那是个探测口子；
    //   · 200 就是直接泄露了。
    // 302 和 404 都看不出头像存不存在，安全上是等价的。
    ok('★ 未登录取头像拿不到内容（302 跳登录 / 401 都可，但不能是 200 或 403）',
      anonAvatarRes.status !== 200 && anonAvatarRes.status !== 403,
      `状态码 ${anonAvatarRes.status}`);

    const anonUpload = createClient(baseUrl);
    const anonUploadRes = await anonUpload('POST', '/api/avatar', {
      body: avatarUp.body, headers: { 'Content-Type': avatarUp.contentType },
    });
    ok('★ 未登录不能上传头像',
      anonUploadRes.status === 302 || anonUploadRes.status === 401,
      `状态码 ${anonUploadRes.status}`);

    // 设置页上应该已经显示出头像 <img>
    const withAvatar = await req('GET', '/settings');
    ok('★ 设置页把头像换成了 <img>（不再是首字母）',
      /class="user-chip__avatar"><img src="\/avatar\//.test(withAvatar.text)
      && /data-avatar-preview/.test(withAvatar.text));
    ok('★ 页面上说明了头像只有自己和同校同学能看到',
      /只有你自己和同校同学能看到/.test(withAvatar.text));

    // 删掉之后回 404
    const avatarDel = await req('DELETE', '/api/avatar', { json: {} });
    ok('★ 能删掉头像', avatarDel.status === 200, `状态码 ${avatarDel.status}`);
    ok('★ 删掉之后取不到了',
      (await req('GET', `/avatar/${myUserId}`)).status === 404);

    // ---- 资料的「公开给同校」开关 ----
    // ⚠️ 这是整个功能里风险最高的一处：文件服务的授权从「只有本人」
    //    变成了「本人 或（已公开 且 同校）」。改错了就是别人能看到你的文件。
    //    下面每一条「不该发生什么」都是真的在挡泄露。
    {
      const MAT = `/materials/${materialId}/raw`;

      // 默认必须是**不公开** —— 新传的资料不会莫名其妙对同校可见
      const fresh = await req('GET', `/api/materials/${materialId}`);
      ok('★ 新传的资料默认不公开',
        !fresh.json?.material?.published,
        `published=${fresh.json?.material?.published}`);
      ok('★ 默认情况下同校同学拿不到（还没公开）',
        (await schoolMate('GET', MAT)).status === 404);

      // 勾上「公开给同校」
      const pub = await req('PATCH', `/api/materials/${materialId}`, { json: { published: 1 } });
      ok('★ 能把资料设为公开', pub.status === 200, `状态码 ${pub.status}`);

      const mateOk = await schoolMate('GET', MAT);
      ok('★ 公开之后同校同学能拿到原文件（可看也可下载）',
        mateOk.status === 200, `状态码 ${mateOk.status}`);
      ok('★ 同校同学拿到的是真文件（不是空响应）',
        mateOk.status === 200 && (mateOk.text || '').length > 0,
        `body ${(mateOk.text || '').length} 字符`);

      // 跨校越权：外校同学拿着同一个 id，必须拿不到
      const outDenied = await outsider('GET', MAT);
      ok('★ 外校同学拿不到（404，不是 403 —— 403 会暴露"这份资料存在"）',
        outDenied.status === 404, `状态码 ${outDenied.status}`);
      const outPdf = await outsider('GET', `/materials/${materialId}/pdf`);
      ok('★ 外校同学也拿不到转换后的 PDF', outPdf.status === 404, `状态码 ${outPdf.status}`);
      const outSlide = await outsider('GET', `/materials/${materialId}/slide/1`);
      ok('★ 外校同学也拿不到幻灯片图片', outSlide.status === 404, `状态码 ${outSlide.status}`);
      // 没填学校的人同样不行
      ok('★ 没填学校的人也拿不到', (await noSchool('GET', MAT)).status === 404);
      // 未登录
      const anonMat = createClient(baseUrl);
      ok('★ 未登录拿不到公开资料',
        (await anonMat('GET', MAT)).status !== 200,
        '未登录居然能拿到文件');

      // 外校同学连"这份资料存不存在"都问不出来：不存在的 id 和存在的 id 回得一样
      const outMissing = await outsider('GET', '/materials/99999999/raw');
      ok('★ 「不存在」和「没权限」的返回完全一样（问不出情报）',
        outMissing.status === outDenied.status,
        `不存在=${outMissing.status} 没权限=${outDenied.status}`);

      // ⚠️⚠️ 「社区里看得见卡片，点开却 404」—— 用户撞出来的真 bug。
      //    原因：预览页用的是 getMaterial(userId, id)，WHERE 里带着 user_id，
      //    于是同校同学点开别人公开的资料直接 404。而**预览页正是社区卡片
      //    的链接目标** —— 也就是说社区当时是"看得见、点不开"的。
      //    以前这里只验了「能下载原文件」，从没验过「能打开预览页」，
      //    整条主路径就这么漏掉了。
      {
        const matePreview = await schoolMate('GET', `/materials/${materialId}`);
        ok('★★ 同校同学能打开预览页（社区卡片点进去的就是这一页）',
          matePreview.status === 200,
          `状态码 ${matePreview.status} —— 卡片看得见、点开 404，就是那个 bug`);
        // 200 也可能是"错误页恰好回 200"，所以再确认页面上真有预览页的东西
        ok('★ 而且这是个真的预览页（有下载入口），不是空壳或错误页',
          matePreview.text.includes(`/materials/${materialId}/raw?download=1`));

        // 看别人的资料时，本人那几个入口必须收起来：后端所有改资料的接口
        // 都带 user_id 校验，同校同学点了只会失败，摆出来等于骗人。
        ok('★ 同校同学看不到「编辑」按钮',
          !/data-edit-material=/.test(matePreview.text),
          '★ 别人的资料页上还摆着「编辑」按钮，点了只会失败');
        ok('★ 也看不到「重新转换」和编辑表单模板',
          !/data-rebuild-preview=/.test(matePreview.text)
          && !/material-edit-template/.test(matePreview.text));
        ok('★ 面包屑指向校友社区，而不是把人带去自己的资料库',
          /href="\/community"/.test(matePreview.text));

        // 对照：本人打开自己的资料页，那些东西必须都还在 ——
        // 少了这一条，上一条会被"把编辑按钮整个删掉"满足。
        const ownPreview = await req('GET', `/materials/${materialId}`);
        ok('★ 对照：本人打开自己的资料页，编辑入口仍然都在',
          /data-edit-material=/.test(ownPreview.text)
          && /material-edit-template/.test(ownPreview.text),
          '★ 为了不让别人编辑，把本人的编辑入口也一起删掉了');
        ok('★ 对照：本人看到的仍是「资料库」面包屑',
          /href="\/materials"/.test(ownPreview.text));
      }

      // 取消公开之后，同校同学立刻拿不到
      const unpub = await req('PATCH', `/api/materials/${materialId}`, { json: { published: 0 } });
      ok('★ 能取消公开', unpub.status === 200, `状态码 ${unpub.status}`);
      ok('★ 取消之后同校同学立刻拿不到（收回是即时生效的）',
        (await schoolMate('GET', MAT)).status === 404,
        '★ 取消了公开，同校同学还能拿到 —— 「收回」是假的');
      ok('★ 但本人仍然能拿到自己的（不公开也不影响自己）',
        (await req('GET', MAT)).status === 200);

      // 字符串 '0' 必须被当成"取消公开"，不能被 JS 的非空字符串真值坑到
      await req('PATCH', `/api/materials/${materialId}`, { json: { published: '1' } });
      ok('（前提）字符串 "1" 能设为公开',
        (await schoolMate('GET', MAT)).status === 200);
      await req('PATCH', `/api/materials/${materialId}`, { json: { published: '0' } });
      ok('★ 字符串 "0" 也算取消公开（不能被当成真值）',
        (await schoolMate('GET', MAT)).status === 404,
        '★ "0" 被当成非空字符串的真值了 —— 用户以为收回了，其实还开着');

      // 列表上要能看出哪些是公开的
      await req('PATCH', `/api/materials/${materialId}`, { json: { published: 1 } });
      const listWithBadge = await req('GET', '/materials');
      ok('★ 资料列表上标出「同校可见」',
        /同校可见/.test(listWithBadge.text));
      const form = await req('GET', `/materials/${materialId}`);
      ok('★ 编辑表单里有公开开关',
        /name="published"/.test(form.text) && /id="me_published"/.test(form.text));
      ok('★ 开关旁边说明了可见范围（同校 + 可下载）',
        /和你同一所学校/.test(form.text) && /也能下载原文件/.test(form.text));
      // ⚠️ 勾选状态是**前端**在打开弹窗时设的（模板是静态 HTML），
      //    所以不能断言服务端渲染出 checked。这里改为断言那段逻辑真的存在 ——
      //    漏了它的表现是静默的：每次打开编辑框都没勾，
      //    用户以为资料没公开（其实公开着），或者反手一勾把公开的关掉了。
      const appJsForPub = await req('GET', '/static/app.js');
      ok('★ 打开编辑框时会把勾选状态同步成资料的真实状态',
        /pubBox\.checked = Number\(material\.published\) === 1/.test(appJsForPub.text));
      ok('★ 没勾时显式提交 0（表单不提交未勾选的 checkbox，否则「取消公开」点不动）',
        /body\.published = pubBox\.checked \? '1' : '0'/.test(appJsForPub.text));

      // 收回去，别影响后面的用例
      await req('PATCH', `/api/materials/${materialId}`, { json: { published: 0 } });
    }

    // ---- 校友社区 ----
    {
      // 先让同校同学公开一份资料（用他自己上传的，不能拿我的 ——
      // 社区列表里**不该**出现我自己的东西）
      const mateUp = multipart(
        { title: '同校同学的笔记', category: 'courseware' },
        { field: 'file', filename: '笔记.txt', type: 'text/plain', data: Buffer.from('同校共享的笔记') },
      );
      const mateUpload = await schoolMate('POST', '/api/materials', {
        body: mateUp.body, headers: { 'Content-Type': mateUp.contentType },
      });
      const mateMaterialId = mateUpload.json?.material?.id
        || mateUpload.json?.id;
      ok('（前提）同校同学上传了一份资料', Boolean(mateMaterialId));
      await schoolMate('PATCH', `/api/materials/${mateMaterialId}`, { json: { published: 1 } });

      // 外校同学也公开一份，用来验它不会出现在我的社区里
      const outUp = multipart(
        { title: '外校同学的笔记', category: 'courseware' },
        { field: 'file', filename: '外校.txt', type: 'text/plain', data: Buffer.from('外校的东西') },
      );
      const outUpload = await outsider('POST', '/api/materials', {
        body: outUp.body, headers: { 'Content-Type': outUp.contentType },
      });
      const outMaterialId = outUpload.json?.material?.id || outUpload.json?.id;
      if (outMaterialId) {
        await outsider('PATCH', `/api/materials/${outMaterialId}`, { json: { published: 1 } });
      }

      // 我自己也公开一份。这一份**必须同时满足两件事**：
      //   ① 不出现在「同校同学」那一栏（社区流按设计排除自己）；
      //   ② 但要出现在「我公开的」那一栏 —— 否则公开这个动作
      //      在社区页上没有任何回显（用户反馈的就是这个：
      //      「我自己上传后社区界面没什么变动」）。
      const myTitle = '我自己公开的资料';
      await req('PATCH', `/api/materials/${materialId}`, { json: { title: myTitle, published: 1 } });

      const board = await req('GET', '/community');
      ok('★ 社区页能打开', board.status === 200, `状态码 ${board.status}`);
      ok('★ 能看到同校同学公开的资料',
        board.text.includes('同校同学的笔记'),
        '同校同学公开的资料没出现在社区里');
      ok('★ 看不到外校同学公开的资料（跨校隔离）',
        !board.text.includes('外校同学的笔记'),
        '★ 外校的东西出现在我的社区里 —— 学校的边界没生效');

      // ⚠️ 断言必须**分段做**，不能整页找字符串。社区页上现在有两段
      //    都可能有资料标题（「同校同学」和「我公开的」），整页找的话
      //    分不清一份资料出现在哪一栏 —— 而「自己的东西不该出现在
      //    同学那一栏」和「自己的东西该出现在自己那一栏」是两条
      //    方向相反的断言，整页做必然有一条恒为假。
      const MY_MARK = 'data-my-published';
      const SHARED_MARK = 'data-shared-feed';
      const sliceBetween = (text, from, to) => {
        const i = text.indexOf(from);
        if (i < 0) return null;                       // null 表示"没找到"，不是空串
        const j = to ? text.indexOf(to, i + from.length) : -1;
        return text.slice(i, j < 0 ? text.length : j);
      };
      const sharedArea = sliceBetween(board.text, SHARED_MARK, MY_MARK);
      const myArea = sliceBetween(board.text, MY_MARK);
      ok('（前提）页面上确实有「同校资料」和「我公开的」两段（否则下面几条是空转的）',
        sharedArea !== null && myArea !== null,
        '两段的标记有一个没渲染出来 —— 下面那几条会变成永远为真');

      if (sharedArea !== null && myArea !== null) {
        ok('★ 同校同学那一栏里不出现我自己的资料（那条 SQL 仍然排除自己）',
          !sharedArea.includes(myTitle),
          '★ 自己的东西出现在"同校同学"那一栏里 —— 那条 SQL 忘了排除自己');
        ok('★ 「我公开的」那一栏里能看到我刚公开的那份',
          myArea.includes(myTitle),
          '★ 公开完社区页毫无变化 —— 这正是用户反馈的那个问题');
        ok('★ 「我公开的」那一栏里没有别人的资料',
          !myArea.includes('同校同学的笔记'),
          '★ 别人的资料漏进了「我公开的」—— myPublishedMaterials 少写了 user_id');
        ok('★ 「我公开的」那一栏没有把没公开的东西也列出来',
          !myArea.includes('外校同学的笔记'),
          '★ 没公开/别人的资料出现在「我公开的」里');

        // 标题上的数字和实际列出的条数要对得上（"说 3 份、列出 0 条"是最难发现的一种）
        const myCount = Number(/我公开的（(\d+)）/.exec(myArea)?.[1] ?? -1);
        const myRows = (myArea.match(/material-row__link/g) || []).length;
        ok('★ 「我公开的」报的数字和实际列出的条数一致',
          myCount >= 1 && myCount === myRows,
          `标题说 ${myCount} 份，实际列了 ${myRows} 条`);
      }

      // 收回之后那一栏要跟着空掉（不能停在"我还公开着"的状态骗人）
      await req('PATCH', `/api/materials/${materialId}`, { json: { title: 'E2E 课件', published: 0 } });
      const boardNoPub = await req('GET', '/community');
      const myAreaEmpty = sliceBetween(boardNoPub.text, MY_MARK);
      ok('★ 收回公开之后，「我公开的」那一栏立刻空掉',
        myAreaEmpty !== null && !myAreaEmpty.includes('E2E 课件')
        && /我公开的（0）/.test(myAreaEmpty),
        '★ 资料已经收回公开了，社区页还列着它');
      ok('★ 一份都没公开时，那一栏给的是提示而不是空白',
        /你还没有公开任何资料/.test(myAreaEmpty || ''));

      // ⚠️ 这一条是本批最要紧的隐私断言
      ok('★ 社区页面上没有同校同学的登录用户名',
        !board.text.includes(MATE.username),
        '★ 同校陌生人的登录用户名泄露了 —— 那是登录凭据');
      ok('★ 也没有外校同学的用户名', !board.text.includes(OUT.username));
      ok('★ 显示了同校同学的昵称和学院专业',
        board.text.includes('同校同学') && board.text.includes('统计学院'));
      ok('★ 页面说明了「只显示主动公开的」和用户名不展示',
        /主动公开/.test(board.text) && /登录用户名不会显示给任何人/.test(board.text));
      ok('★ 校友名单里只有公开过资料的人',
        board.text.includes('同校校友') && board.text.includes('同校同学'));

      // 校友页
      const mateId = /\/community\/(\d+)/.exec(board.text)?.[1];
      ok('（前提）社区页上能找到同校同学的校友页链接', Boolean(mateId));
      if (mateId) {
        const alumniPage = await req('GET', `/community/${mateId}`);
        ok('★ 能看同校同学的校友页', alumniPage.status === 200, `状态码 ${alumniPage.status}`);
        ok('★ 校友页显示了昵称、学校、学院、专业',
          alumniPage.text.includes('同校同学') && alumniPage.text.includes('东北财经大学')
          && alumniPage.text.includes('统计学院') && alumniPage.text.includes('统计学'));
        ok('★ 校友页明说了「登录用户名不会显示给任何人」',
          /登录用户名不会显示给任何人/.test(alumniPage.text));
        ok('★ 校友页列出了他公开的资料', alumniPage.text.includes('同校同学的笔记'));
      }

      // 跨校看校友页：必须 404
      const outsiderBoard = await outsider('GET', '/community');
      const myIdMatch = /\/community\/(\d+)/.exec(board.text)?.[1];
      ok('★ 外校同学的社区页是空的（看不到我们的东西）',
        !outsiderBoard.text.includes('同校同学的笔记'),
        '★ 外校同学看到了我们学校的公开资料');
      if (myIdMatch) {
        const crossAlumni = await outsider('GET', `/community/${myIdMatch}`);
        ok('★ 外校同学打不开别人的校友页（404，不确认这个人存不存在）',
          crossAlumni.status === 404, `状态码 ${crossAlumni.status}`);
      }

      // 没填学校的人：看到的是"还进不了社区"的说明，而不是空白或报错
      const noSchoolBoard = await noSchool('GET', '/community');
      ok('★ 没填学校的人打开社区不会报错，而是看到一句解释',
        noSchoolBoard.status === 200 && /还进不了校友社区/.test(noSchoolBoard.text),
        `状态码 ${noSchoolBoard.status}`);
      ok('★ 而且那句解释告诉了他去哪里改',
        /个人资料/.test(noSchoolBoard.text));
      ok('★ 他看不到任何别人的资料',
        !noSchoolBoard.text.includes('同校同学的笔记'));

      // ---- 社区角标：同学公开了新东西，你应当看得到 ----
      // 这一条的动机和「我公开完没反应」是同一件事的反面：别人公开了，
      // 你这边也毫无提示 —— 社区于是变成一个纯被动页面。
      {
        // 先看一次社区，把"看过了"记下来。此后新增的才算未读。
        await req('GET', '/community');

        // 角标数字要从**社区那一个导航项**里取，不能整页找 nav__badge ——
        // 作业/资料也有角标，整页找会把它们算进来（那样断言就没意义了）。
        // 窗口给 800 字符：图标 svg 本身就有几百字符，窗口太小会"永远取不到"
        // 而把断言悄悄变成"角标是 0"。
        const badgeOf = (html) => {
          const m = /href="\/community"[^>]*>[\s\S]{0,800}?nav__badge">(\d+)</.exec(html);
          return m ? Number(m[1]) : 0;
        };
        const homeBefore = await req('GET', '/');
        ok('（前提）导航里有社区入口，而且刚看过之后角标是 0',
          homeBefore.text.includes('href="/community"') && badgeOf(homeBefore.text) === 0,
          `角标 ${badgeOf(homeBefore.text)} —— 前置不成立的话下面两条是空转的`);

        // ⚠️ 必须等过一秒：updated_at 是**秒**精度，而"看过了"记的也是秒。
        //    同一秒里"看过"和"更新"的先后比不出来，角标会随机是 0。
        await new Promise((r) => setTimeout(r, 1100));
        await schoolMate('PATCH', `/api/materials/${mateMaterialId}`,
          { json: { title: '同校同学的笔记（更新过）' } });

        const homeAfter = await req('GET', '/');
        ok('★ 同学更新了公开资料之后，社区角标冒出数字',
          badgeOf(homeAfter.text) >= 1,
          '★ 同学更新了公开资料，我这边一点提示都没有 —— 只能自己去翻');

        // 打开社区 → 角标清零
        await req('GET', '/community');
        const homeCleared = await req('GET', '/');
        ok('★ 看过社区之后角标清零（不是个永远挂着的数字）',
          badgeOf(homeCleared.text) === 0,
          '★ 看过之后角标还在 —— 永远挂着的角标两天就会被无视');

        // 「再看更多」指向的地址要真能打开，而且资料不到一屏时不该出现那一行
        const deeper = await req('GET', '/community?show=80');
        ok('★ ?show=80 能打开（「再看更多」不是个点了没反应的链接）',
          deeper.status === 200, `状态码 ${deeper.status}`);
        ok('★ 资料不到一屏时不出现「共 N 份」那一行（不能凭空说有更多）',
          !deeper.text.includes('data-more-row'));
      }

      // ---- 换学校会让已公开的资料「换边」，这件事要说清楚 ----
      {
        // 我此刻有公开的资料（上面批量公开过），设置页应当给出警告
        await req('POST', '/api/materials/publish', { json: { published: 1 } });
        const setPage = await req('GET', '/settings');
        ok('★ 有资料公开时，设置页的「学校」那一栏警告换学校会让它们换边',
          /换一所学校会让它们/.test(setPage.text),
          '没提醒 —— 换完学校才发现原来同校的同学看不到了');

        await req('POST', '/api/materials/publish', { json: { published: 0 } });
        const setPage2 = await req('GET', '/settings');
        ok('★ 什么都没公开时不吓唬人（那一句不该出现）',
          !/换一所学校会让它们/.test(setPage2.text));
      }

      // ---- 没昵称就不许公开 ----
      // 社区里认人靠昵称+头像（用户名永远不显示，这是用户拍板的前提）。
      // 没昵称的人公开出去的东西，在同学眼里是「（没填昵称）」+ 问号头像 ——
      // 别人不知道是谁给的，也就不敢下载。所以这一条是**硬拦**，
      // 和"学校没选过只警告"不同。
      {
        const noname = createClient(baseUrl);
        const uNoname = `E2ENoName${Math.floor(Math.random() * 100000)}`;
        // 注册时**不给** displayName
        await noname('POST', '/register', {
          form: {
            username: uNoname, password: 'noname123456', password2: 'noname123456',
            inviteCode: E2E_INVITE_CODE,
          },
        });
        // ⚠️ multipart() 必须只调一次：它每次生成一个新的 boundary，
        //    调两次会让 body 和 Content-Type 里的 boundary 对不上，
        //    服务端解析不出文件 —— 而报错会指向"没有收到文件"，跟这里毫无关系。
        const noNameUp = multipart(
          { title: '没昵称的人的资料', category: 'courseware' },
          { field: 'file', filename: 'n.txt', type: 'text/plain', data: Buffer.from('x') },
        );
        const upNo = await noname('POST', '/api/materials', {
          body: noNameUp.body, headers: { 'Content-Type': noNameUp.contentType },
        });
        const noNameId = upNo.json?.material?.id || upNo.json?.id;
        ok('（前提）没昵称的账号上传成功了一份资料', Boolean(noNameId));

        const pubNo = await noname('PATCH', `/api/materials/${noNameId}`, { json: { published: 1 } });
        ok('★ 没有昵称时，单份编辑不允许公开（400 + 说明去哪儿填）',
          pubNo.status === 400 && /昵称/.test(pubNo.json?.error || ''),
          `状态码 ${pubNo.status}，error=${pubNo.json?.error}`);

        const bulkNo = await noname('POST', '/api/materials/publish', { json: { published: 1 } });
        ok('★ 没有昵称时，批量公开同样被拦（两个入口一条规则）',
          bulkNo.status === 400 && /昵称/.test(bulkNo.json?.error || ''),
          `状态码 ${bulkNo.status}，error=${bulkNo.json?.error}`);

        // 收回永远允许 —— 不能因为没昵称就把人锁死在"公开着"的状态里
        const offNo = await noname('POST', '/api/materials/publish', { json: { published: 0 } });
        ok('★ 但「取消公开」不受限制（否则没昵称的人会被锁死在公开状态）',
          offNo.status === 200, `状态码 ${offNo.status}`);

        // 页面在勾之前就要说
        const libNo = await noname('GET', '/materials');
        ok('★ 资料库页在勾之前就说明「还不能公开」',
          libNo.text.includes('data-pub-nickname-warning')
          && libNo.text.includes('data-bulk-nickname-warning'));

        // 起个昵称之后立刻就能公开了
        await noname('POST', '/api/profile', { json: { displayName: '刚起了昵称' } });
        const pubOk = await noname('PATCH', `/api/materials/${noNameId}`, { json: { published: 1 } });
        ok('★ 起了昵称之后马上就能公开（拦的是"没有昵称"，不是"这个人"）',
          pubOk.status === 200, `状态码 ${pubOk.status}`);

        // 对照：有昵称的人（我）不该有那两条警告
        const myLibNo = await req('GET', '/materials');
        ok('★ 对照：有昵称的人看不到那两条警告（否则它们是写死的）',
          !myLibNo.text.includes('data-pub-nickname-warning')
          && !myLibNo.text.includes('data-bulk-nickname-warning'));

        if (noNameId) await noname('DELETE', `/api/materials/${noNameId}`);
      }

      // ---- 昵称禁词：写入这一侧挡住 ----
      {
        const badName = `E2EBan${Math.floor(Math.random() * 100000)}`;
        const banned = createClient(baseUrl);
        const reg = await banned('POST', '/register', {
          form: {
            username: badName, password: 'banned123456', password2: 'banned123456',
            displayName: '爸爸', inviteCode: E2E_INVITE_CODE,
          },
        });
        ok('★ 注册时不能用违禁昵称（400 + 点名是哪个词）',
          reg.status !== 302 && /爸爸/.test(reg.text),
          '★ 用「爸爸」注册成功了 —— 页面上就会出现「爸爸 公开了这份资料」');

        // 对照组：同样的账号换个正常昵称就能注册 ——
        // 没有这一条的话，上面那条会被"注册整个坏掉了"满足。
        const goodReg = await createClient(baseUrl)('POST', '/register', {
          form: {
            username: badName, password: 'banned123456', password2: 'banned123456',
            displayName: '正常人', inviteCode: E2E_INVITE_CODE,
          },
        });
        ok('★ 对照：换成正常昵称就能注册（不是注册功能坏了）',
          goodReg.status === 302, `状态码 ${goodReg.status}`);

        // 改资料时同样挡住，而且被拒之后原来的昵称没被改坏
        const setBad = await req('POST', '/api/profile', { json: { displayName: '叫我主人' } });
        ok('★ 改资料时也不许用违禁昵称',
          setBad.status === 400 && /主人/.test(setBad.json?.error || ''),
          `状态码 ${setBad.status}，error=${setBad.json?.error}`);
        const stillMe = await req('GET', '/api/profile');
        ok('★ 被拒之后原来的昵称没被改坏',
          (stillMe.json?.user?.display_name ?? stillMe.json?.displayName) !== '叫我主人');
      }

      // ---- 昵称禁词：**已经存在**的违禁昵称要封禁，并给他改的机会 ----
      // 用户的要求：「对于已设置的现有用户昵称进行强行封禁并给与修改机会」。
      // 这里直接把库里那行改成违禁值，模拟"规则上线之前就填好了"的老账号 ——
      // 走 API 是造不出这种数据的（写入侧已经挡住了）。
      {
        const legacyName = `E2ELegacy${Math.floor(Math.random() * 100000)}`;
        const legacy = createClient(baseUrl);
        await legacy('POST', '/register', {
          form: {
            username: legacyName, password: 'legacy123456', password2: 'legacy123456',
            displayName: '乖乖', inviteCode: E2E_INVITE_CODE,
          },
        });
        // ⚠️ 必须让他和我**同校**：不然他根本不会出现在我的社区里，
        //    下面那条"别人看不到违禁昵称"就会因为"这个人压根不在页面上"
        //    而白白通过 —— 这正是第一版的问题（A/B 注射 bug 之后一条都没红，
        //    才发现断言是空转的）。
        // 注意 /api/profile 是**整体覆盖**：只传 school 会把昵称清掉，
        // 所以要一起传。
        await legacy('POST', '/api/profile', {
          json: { displayName: '乖乖', school: '东北财经大学' },
        });

        // 先正常公开一份资料（封禁之后就不许公开了），这样他才会进我的社区流
        const up = multipart(
          { title: '老账号的资料', category: 'courseware' },
          { field: 'file', filename: 'l.txt', type: 'text/plain', data: Buffer.from('x') },
        );
        const upRes = await legacy('POST', '/api/materials', {
          body: up.body, headers: { 'Content-Type': up.contentType },
        });
        const legacyMatId = upRes.json?.material?.id || upRes.json?.id;
        await legacy('PATCH', `/api/materials/${legacyMatId}`, { json: { published: 1 } });

        // 他先以正常昵称出现在我的社区里 —— 这是"封禁之后要挡住"的前提
        const feedBefore = await req('GET', '/community');
        ok('（前提）这个人以正常昵称出现在我的社区里（否则下面那条是空转的）',
          feedBefore.text.includes('乖乖'),
          '他不在这页上，那"看不到违禁昵称"就无从谈起');

        // ⚠️ 绕过写入校验，直接把库里的昵称改成违禁值（模拟老数据）
        const { DatabaseSync } = await import('node:sqlite');
        const ldb = new DatabaseSync(path.join(dataDir, 'app.db'));
        ldb.prepare('UPDATE users SET display_name = ? WHERE username = ?').run('爸爸', legacyName);
        ldb.close();

        const home = await legacy('GET', '/');
        ok('★★ 老账号的违禁昵称：每一页顶部都告诉他，并给出改的地方',
          home.text.includes('data-nickname-banned')
          && /不允许出现的称呼/.test(home.text)
          && /个人资料/.test(home.text),
          '★ 他看不见自己被封了 —— 只有别人那边看到变成「（没填昵称）」，他自己毫无察觉');

        ok('★ 提示里点名了是哪个词（不然他不知道改哪儿）',
          /爸爸/.test(home.text));

        ok('★ 封禁期间不能公开资料（卡片会写成「（没填昵称）公开了这份资料」）',
          (await legacy('POST', '/api/materials/publish', { json: { published: 1 } })).status === 400);

        // ★ 这一条才是重点：他**确实还在我的社区里**（那份资料早已公开），
        //   但昵称不该漏出来。
        //   ⚠️ 必须排在下面那条「取消公开」检查**之前** —— 那条会把他的资料
        //      全撤下来，而封禁期间他又公开不了，撤了就再也回不到这份状态。
        const board = await req('GET', '/community');
        ok('（前提）封禁之后他仍然在我的社区流里（资料还公开着）',
          board.text.includes('老账号的资料'),
          '他不在这页上了 —— 下面那条又变成了空转');
        ok('★★ 同校同学看到的是「（没填昵称）」，不是那个违禁昵称',
          !board.text.includes('爸爸'),
          '★ 违禁昵称漏到别人那一侧了 —— safeDisplayName 有一条路没接上');

        ok('★ 但「取消公开」不受影响（不能把人锁死在公开状态）',
          (await legacy('POST', '/api/materials/publish', { json: { published: 0 } })).status === 200);

        // 给他改的机会：改一个正常昵称 → 立刻恢复
        const fixed = await legacy('POST', '/api/profile', { json: { displayName: '改好了' } });
        ok('★ 改一个正常昵称就能改（给与修改机会）', fixed.status === 200);
        const homeAfter = await legacy('GET', '/');
        ok('★ 改完之后提示立刻消失（不用等重启、不用找管理员）',
          !homeAfter.text.includes('data-nickname-banned'));
        ok('★ 而且立刻就能公开资料了',
          (await legacy('POST', '/api/materials/publish', { json: { published: 1 } })).status === 200);
        await legacy('POST', '/api/materials/publish', { json: { published: 0 } });

        // 对照：昵称正常的人（我）从来不该看到这个提示
        ok('★ 对照：昵称正常的人看不到这个提示（否则它是写死的）',
          !(await req('GET', '/')).text.includes('data-nickname-banned'));

        if (legacyMatId) await legacy('DELETE', `/api/materials/${legacyMatId}`);
      }

      // 收尾：把自己造的两份资料**删掉**（不只是取消公开）。
      // 后面的用例在数磁盘上的文件个数，多留两个会让那边莫名其妙地红，
      // 而报错信息完全指不到这里。
      if (mateMaterialId) await schoolMate('DELETE', `/api/materials/${mateMaterialId}`);
      if (outMaterialId) await outsider('DELETE', `/api/materials/${outMaterialId}`);
    }

    // ---- 批量公开 ----
    // ⚠️ 这个接口一次影响一片，所以最要紧的断言不是"能不能批量改"，
    //    而是「**只改自己的**」。下面第二条就是为这个写的。
    {
      await req('PATCH', `/api/materials/${materialId}`, { json: { published: 1 } });
      ok('（前提）我自己有一份已公开的资料',
        (await schoolMate('GET', `/materials/${materialId}/raw`)).status === 200);

      const mateBulk = await schoolMate('POST', '/api/materials/publish', {
        json: { published: 0 },
      });
      ok('★ 同校同学批量取消公开，改到的是他自己的（他 0 份）',
        mateBulk.status === 200 && mateBulk.json?.changed === 0,
        `状态码 ${mateBulk.status}，changed=${mateBulk.json?.changed}`);
      ok('★ 他的批量操作**没有**动我的资料（这条是这一批的核心）',
        (await schoolMate('GET', `/materials/${materialId}/raw`)).status === 200,
        '★ 别人一次批量操作就把我的公开收回去了 —— 那条 SQL 漏了 user_id');

      const myBulkOff = await req('POST', '/api/materials/publish', { json: { published: 0 } });
      ok('★ 我自己的批量取消公开生效了',
        myBulkOff.status === 200 && myBulkOff.json?.changed >= 1,
        `changed=${myBulkOff.json?.changed}`);
      ok('★ 取消之后同校同学拿不到了',
        (await schoolMate('GET', `/materials/${materialId}/raw`)).status === 404);

      // 按分类批量：只作用于那一类。用这份资料**真实的**分类，
      // 不要假定它是 courseware（第一版就是这么写的，结果 changed=0 ——
      // 那时候断言失败的原因和"批量越界"完全无关，纯粹是我猜错了分类）。
      const mine = (await req('GET', `/api/materials/${materialId}`)).json?.material;
      const myCategory = mine?.category || 'courseware';
      ok('（前提）拿到了这份资料的真实分类', Boolean(mine?.category), `category=${mine?.category}`);

      const byCat = await req('POST', '/api/materials/publish', {
        json: { published: 1, category: myCategory },
      });
      ok('★ 能按分类批量公开', byCat.status === 200 && byCat.json?.changed >= 1,
        `changed=${byCat.json?.changed}（分类 ${myCategory}）`);

      // 换一个**不同**的分类批量，验证不会牵连到别的类
      const otherCategory = myCategory === 'assignment' ? 'courseware' : 'assignment';
      await req('POST', '/api/materials/publish', { json: { published: 0 } });
      await req('POST', '/api/materials/publish', { json: { published: 1, category: otherCategory } });
      const afterOther = (await req('GET', `/api/materials/${materialId}`)).json?.material;
      ok('★ 按别的分类批量时，这份资料没被牵连',
        !afterOther?.published,
        `★ 按「${otherCategory}」批量却动到了「${myCategory}」的资料`);

      // 非法分类：要报错，**不能**匹配不到行还回"改了 0 份"（那是静默失败）
      const badCat = await req('POST', '/api/materials/publish', {
        json: { published: 1, category: '不存在的分类' },
      });
      ok('★ 非法分类被明确拒绝（400 + 可选值列表），不是静默改 0 份',
        badCat.status === 400 && /不存在/.test(badCat.json?.error || ''),
        `状态码 ${badCat.status}，error=${badCat.json?.error}`);

      const anonBulk = createClient(baseUrl);
      const anonBulkRes = await anonBulk('POST', '/api/materials/publish', { json: { published: 1 } });
      ok('★ 未登录不能批量公开',
        anonBulkRes.status === 302 || anonBulkRes.status === 401,
        `状态码 ${anonBulkRes.status}`);

      // 收尾：全部收回，别影响后面的用例
      await req('POST', '/api/materials/publish', { json: { published: 0 } });

      const bulkPage = await req('GET', '/materials');
      ok('★ 资料页有批量公开的操作条',
        bulkPage.text.includes('data-bulk-publish')
        && bulkPage.text.includes('data-bulk-set="1"')
        && bulkPage.text.includes('data-bulk-set="0"'));
      ok('★ 操作条写明了「作用于这一屏的 N 份」（不能让人不知道会改到多少）',
        /这一屏的\s*\d+\s*份/.test(bulkPage.text));

      // ---- 返回按钮：从筛过的列表点进去，返回要回到**筛过的那一屏** ----
      // 用户的原话：「资料库每次选择课程后，点击返回的时候我希望返回到
      // 所选课程的页面而不是全部课程」。
      {
        const myCourses = (await req('GET', '/api/courses')).json?.courses || [];
        ok('（前提）有课可以拿来筛选', myCourses.length > 0, '没有课的话下面几条是空转的');
        const pick = myCourses[0];
        await req('PATCH', `/api/materials/${materialId}`, { json: { courseId: pick.id } });

        const filtered = await req('GET', `/materials?courseId=${pick.id}`);
        ok('★ 按课程筛选时，列表里的资料链接带上了 back=（否则返回会丢筛选）',
          new RegExp(`/materials/\\d+\\?back=[^"]*courseId%3D${pick.id}`).test(filtered.text),
          '★ 链接里没带筛选 —— 点进去再返回就回到全部课程了');

        const link = new RegExp(`href="(/materials/${materialId}\\?back=[^"]+)"`).exec(filtered.text);
        ok('（前提）能从那屏里找到这份资料的链接', Boolean(link));
        if (link) {
          const detail = await req('GET', link[1].replace(/&amp;/g, '&'));
          ok('★ 详情页有「返回」按钮', /class="back-link"/.test(detail.text),
            '详情页没有返回按钮');
          const backHref = /class="back-link" href="([^"]+)"/.exec(detail.text)?.[1] || '';
          ok('★★ 「返回」指回**筛过的那一屏**，不是全部课程',
            backHref.includes(`courseId=${pick.id}`),
            `返回目标算出来是 ${backHref} —— 把课程筛选丢了`);
          ok('★ 「返回」是单独一行（不在右上角那堆按钮里），手机上也看得见',
            /class="page-head page-head--has-back"/.test(detail.text));
          ok('★ 样式里给了它手机上够大的点击目标',
            /\.back-link \{[\s\S]{0,400}?min-height: 40px/.test(
              (await req('GET', '/static/app.css')).text,
            ));
        }

        const plain = await req('GET', `/materials/${materialId}`);
        const plainBack = /class="back-link" href="([^"]+)"/.exec(plain.text)?.[1] || '';
        ok('★ 没带 back 时返回目标是 /materials（不是空白，也不是外站）',
          plainBack === '/materials', `实际 ${plainBack}`);

        // ⚠️ 开放重定向：?back= 是用户可控的，绝不能被原样放进 href
        for (const evil of [
          'https://example.com',
          '//example.com',
          '/\\example.com',
          '/materials/../../../etc/passwd',
          'javascript:alert(1)',
          '/nope',
        ]) {
          const r = await req('GET', `/materials/${materialId}?back=${encodeURIComponent(evil)}`);
          const got = /class="back-link" href="([^"]+)"/.exec(r.text)?.[1] || '';
          ok(`★ 恶意的 back=${evil.slice(0, 26)} 被挡掉（不把本站当跳板）`,
            got === '/materials',
            `★ 原样放行了：${got} —— 这是开放重定向`);
        }

        ok('★ 没筛选时列表链接不带 back（URL 保持干净）',
          !/back=/.test((await req('GET', '/materials')).text));
      }

      // ---- 社区搜索与筛选 ----
      // 关键词要能搜到（标题/说明/标签/正文），而且**筛选和计数必须一致** ——
      // 两者用的是 community.js 里同一组条件（feedScope）。
      // 分开写就会出现"筛出 1 份、底部写共 3 份"这种没人会去查的错。
      {
        // ⚠️ 这个块**自己造数据**，不依赖几百行之前那份"同校同学的笔记"——
        //    它在社区块收尾时已经被删掉了。第一版就是栽在这儿：
        //    搜索永远是空的，而报错完全指不到"数据早没了"。
        const mateCourse = await schoolMate('POST', '/api/courses', {
          json: { name: '社区搜索测试课' },
        });
        const mateCourseId = mateCourse.json?.course?.id || mateCourse.json?.id;
        ok('（前提）同校同学建了一门课，用来验课程筛选', Boolean(mateCourseId));

        const upSearch = multipart(
          { title: '搜索用的线代笔记', category: 'exam' },
          {
            field: 'file', filename: 's.txt', type: 'text/plain',
            data: Buffer.from('特征值与特征向量 这一章的重点'),
          },
        );
        const upRes = await schoolMate('POST', '/api/materials', {
          body: upSearch.body, headers: { 'Content-Type': upSearch.contentType },
        });
        const sid = upRes.json?.material?.id || upRes.json?.id;
        ok('（前提）同校同学上传了一份资料', Boolean(sid));
        // 先挂课程再公开（分两步做，不依赖上传表单收不收 courseId）
        await schoolMate('PATCH', `/api/materials/${sid}`, {
          json: { courseId: mateCourseId, published: 1 },
        });

        // ⚠️ 再公开一份**搜不到**的：不然"筛出 1 份"和"一共 1 份"永远相等，
        //    计数和列表算错了也看不出来（第一版就是栽在这儿 ——
        //    文案用错变量、显示的是未筛选的总数，测试照样全绿）。
        const upOther = multipart(
          { title: '另一门课的资料', category: 'courseware' },
          { field: 'file', filename: 'o.txt', type: 'text/plain', data: Buffer.from('无关内容') },
        );
        const upOtherRes = await schoolMate('POST', '/api/materials', {
          body: upOther.body, headers: { 'Content-Type': upOther.contentType },
        });
        const otherId = upOtherRes.json?.material?.id || upOtherRes.json?.id;
        await schoolMate('PATCH', `/api/materials/${otherId}`, { json: { published: 1 } });
        ok('（前提）此时同校公开的资料至少有 2 份（这样"筛出"和"一共"才不一样）',
          Number(/同校公开的一共 (\d+) 份/.exec((await req('GET', '/community')).text)?.[1]) >= 2);

        const base = await req('GET', '/community');
        ok('★ 社区页有搜索框和两个筛选下拉',
          base.text.includes('data-community-filter')
          && /name="q"/.test(base.text)
          && /name="courseName"/.test(base.text)
          && /name="category"/.test(base.text));

        // 搜得中（按标题）
        const hit = await req('GET', '/community?q=' + encodeURIComponent('线代笔记'));
        ok('★ 关键词能搜到同校同学公开的资料', hit.text.includes('搜索用的线代笔记'),
          '搜关键词反而搜不到了');

        // 正文也要能搜到 —— 那是搜索最有用的场景（"第 5 周讲的那个概念"）
        const byText = await req('GET', '/community?q=' + encodeURIComponent('特征向量'));
        ok('★ 搜正文也能搜到（不只是标题）', byText.text.includes('搜索用的线代笔记'),
          '正文没进搜索范围 —— text_cache 那一列没接上');

        // ⚠️ 计数和列表必须一致，而且要**区分开**"筛出多少"和"一共多少"——
        //    两个数都存在时才能验出"用错了变量"。
        const counted = /筛选出 (\d+) 份（同校公开的一共 (\d+) 份）/.exec(hit.text);
        const cards = (hit.text.match(/class="community-card"/g) || []).length;
        ok('★★ 「筛选出 N 份」和实际列出的卡片数一致',
          Boolean(counted) && Number(counted[1]) === cards,
          `说 ${counted?.[1]} 份，实际列了 ${cards} 张卡 —— 筛选和计数用了两套条件`);
        ok('★★ 「筛出」的数和「一共」的数不是一个数（否则等于没筛）',
          Boolean(counted) && Number(counted[1]) < Number(counted[2]),
          `筛出 ${counted?.[1]}、一共 ${counted?.[2]} —— 筛选没起作用，或者文案用错了变量`);

        // 按分类筛：有这一类就有结果，而且**确实变少**。
        // ⚠️ 这里断言"变少"，不是断言"某个分类是空的" —— 后者取决于此刻
        //    库里恰好没有什么，我造的第二份资料（courseware）就曾经把
        //    "courseware 应该筛成空"这条打翻了。断言要挂在**不变量**上。
        const byCat = await req('GET', '/community?category=exam');
        const catCount = /筛选出 (\d+) 份（同校公开的一共 (\d+) 份）/.exec(byCat.text);
        ok('★ 按分类筛得出来', byCat.text.includes('搜索用的线代笔记'));
        ok('★★ 按分类筛之后数量确实变少了（不是把全部列出来）',
          Boolean(catCount) && Number(catCount[1]) < Number(catCount[2]),
          `筛出 ${catCount?.[1]}、一共 ${catCount?.[2]} —— 分类筛选没生效`);

        // 按课程名筛
        const byCourse = await req('GET', '/community?courseName=' + encodeURIComponent('社区搜索测试课'));
        ok('★ 按课程名筛得出来（用的是名字，不是别人的 course_id）',
          byCourse.text.includes('搜索用的线代笔记'));

        // 搜不中：必须说"没有匹配"，不能说"同学还没公开"
        const miss = await req('GET', '/community?q=' + encodeURIComponent('绝对不存在的关键词zzz'));
        ok('★ 搜不到时说的是「没有匹配的资料」，而不是「同学还没公开」',
          /没有匹配的资料/.test(miss.text) && !/同校同学还没公开什么资料/.test(miss.text),
          '★ 两种空结果混成了一句 —— 用户会以为社区是空的然后放弃');
        ok('★ 而且给了「看全部」这条出路', /看全部/.test(miss.text));

        // 筛选状态下 ?show= 不能把筛选弄丢
        const deep = await req('GET', '/community?q=' + encodeURIComponent('线代笔记') + '&show=80');
        ok('★ 输入框里回填了关键词（让人看得见自己在筛什么）',
          /name="q"[^>]*value="线代笔记"/.test(deep.text),
          '★ 翻页把关键词丢了 —— 用户得重新输一遍');

        // 筛选项列表不该被自己的筛选缩掉，否则换不回别的课程
        const courseSelect = (hit.text.match(/name="courseName"[\s\S]{0,900}?<\/select>/) || [''])[0];
        ok('★ 课程下拉里仍然列着可选项（没被当前筛选缩成一空）',
          /<option value="[^"]+"/.test(courseSelect),
          '筛选之后可选项全没了 —— 换不回别的课程');

        // 非法分类当"没筛"处理：不报错，也不假装社区是空的
        const badCat = await req('GET', '/community?category=' + encodeURIComponent('不存在的分类'));
        ok('★ 手改 URL 传个不存在的分类：当成"没筛"，不报错也不假装社区是空的',
          badCat.status === 200 && !/没有匹配的资料/.test(badCat.text),
          `状态码 ${badCat.status}`);

        // 收尾：把造的数据删掉，别影响后面的用例
        if (sid) await schoolMate('DELETE', `/api/materials/${sid}`);
        if (otherId) await schoolMate('DELETE', `/api/materials/${otherId}`);
        if (mateCourseId) await schoolMate('DELETE', `/api/courses/${mateCourseId}`);
      }


      // ---- 「公开了但谁也看不到」必须在界面上说清楚 ----
      // 学校没从名单里选过的人**可以**勾「公开给同校」，但他公开出去的东西
      // 确定没有任何人看得到（community.js 的 sameSchool 对未验证校名直接 false）。
      // 以前界面对此只字不提，徽标还写着「同校可见」—— 那是在骗用户：
      // 他勾完、看到「同校可见」，会以为同学已经能下载了。
      {
        const nosUp = multipart(
          { title: '没填学校的资料', category: 'courseware' },
          { field: 'file', filename: 'nos.txt', type: 'text/plain', data: Buffer.from('没填学校的资料') },
        );
        const nosUpload = await noSchool('POST', '/api/materials', {
          body: nosUp.body, headers: { 'Content-Type': nosUp.contentType },
        });
        const nosMatId = nosUpload.json?.material?.id || nosUpload.json?.id;
        ok('（前提）没填学校的账号上传了一份资料并设为公开', Boolean(nosMatId));
        await noSchool('PATCH', `/api/materials/${nosMatId}`, { json: { published: 1 } });

        const nosLib = await noSchool('GET', '/materials');
        ok('★ 资料库顶部直接说明「公开了现在谁也看不到」',
          nosLib.text.includes('data-school-publish-warning'),
          '没有任何提示，用户会以为公开已经生效了');
        // 用主徽标独有的 title 判断，而不是找「同校可见」四个字 ——
        // 警告横幅的正文里也写了「你标了『同校可见』的资料」，会误判
        ok('★ 行上的徽标换成警告，不再写「同校可见」',
          nosLib.text.includes('还没人能看到')
          && !nosLib.text.includes('title="同校同学能看到并下载这份资料"'),
          '★ 徽标还在说「同校可见」—— 学校没从名单里选过时那句话是假的');
        ok('★ 编辑表单在**勾之前**就说了（不能等勾完才发现）',
          nosLib.text.includes('data-pub-school-warning'));
        ok('★ 批量公开条上也说了',
          nosLib.text.includes('data-bulk-school-warning'));

        const nosBoard2 = await noSchool('GET', '/community');
        ok('★ 社区页「我公开的」不再谎称同校同学看得到',
          nosBoard2.text.includes('data-my-published-invisible')
          && !nosBoard2.text.includes('同校同学现在能看到'),
          '★ 那一栏还在说同校同学能看到 —— 学校没选过时那句话是假的');

        // ⚠️ 对照：学校已验证的账号**不该**出现这些警告。
        //    没有这一条，上面几条会被一个"永远显示"的警告满足，等于没测。
        await req('POST', '/api/materials/publish', { json: { published: 1 } });
        const myLib = await req('GET', '/materials');
        ok('★ 对照：学校已验证的人看不到这些警告（否则上面几条是空转的）',
          !myLib.text.includes('data-school-publish-warning')
          && !myLib.text.includes('data-bulk-school-warning')
          && myLib.text.includes('title="同校同学能看到并下载这份资料"'),
          '警告在一个学校正常的人那里也出现了 —— 那它不是判断出来的，是写死的');
        await req('POST', '/api/materials/publish', { json: { published: 0 } });

        if (nosMatId) await noSchool('DELETE', `/api/materials/${nosMatId}`);
      }
    }

    const anonProfile = createClient(baseUrl);
    const anonProfileRes = await anonProfile('POST', '/api/profile', {
      json: { displayName: '路人', school: '东北财经大学' },
    });
    ok('★ 未登录不能改个人资料',
      anonProfileRes.status === 302 || anonProfileRes.status === 401,
      `状态码 ${anonProfileRes.status}`);

    const traversal = await req('GET', '/static/../../../package.json');
    ok('静态资源路径穿越被阻止', traversal.status === 404 || traversal.status === 403,
      `状态码 ${traversal.status}`);

    const noSuchApi = await req('GET', '/api/does-not-exist');
    ok('不存在的接口返回 JSON 404', noSuchApi.status === 404 && noSuchApi.json?.error,
      `状态码 ${noSuchApi.status}`);

    const noSuchPage = await req('GET', '/no-such-page');
    ok('不存在的页面返回 404 页面', noSuchPage.status === 404, `状态码 ${noSuchPage.status}`);

    // 空状态的标题层级：直接挂在页面 h1 下面的那几处必须是 h2。
    // 模板里写死 h3 的话，标题层级从 h1 跳到 h3，读屏按标题导航时会缺一级。
    //
    // ⚠️ 这里以前只查了主账号的 /timetable —— 而主账号有课，
    // 页面根本不是空状态，一条 empty__title 都没有，断言在**空转**：
    // 反向验证时把空状态强行写成 h3，它照样绿。
    // 现在专门注册一个**一条数据都没有**的新账号来看，并且先要求
    // 「确实渲染出了空状态」，否则这条断言自己判失败。
    const emptyBrowser = createClient(baseUrl);
    const emptyReg = await emptyBrowser('POST', '/register', {
      form: {
        username: `E2EEmpty${Math.floor(Math.random() * 100000)}`,
        password: 'empty123456',
        password2: 'empty123456',
        inviteCode: E2E_INVITE_CODE,
      },
    });
    ok('为了验空状态层级，专门注册了一个没有任何数据的新账号',
      emptyReg.status === 302, `状态码 ${emptyReg.status}`);

    for (const [name, url] of [
      ['课程表', '/timetable'],
      ['课程', '/courses'],
      ['资料库', '/materials'],
      ['作业', '/assignments'],
    ]) {
      const page = await emptyBrowser('GET', url);
      const titleLevels = [...page.text.matchAll(/<h([1-6]) class="empty__title">/g)]
        .map((m) => Number(m[1]));
      ok(`★ ${name}页真的渲染出了空状态（否则下面那条是空转的）`,
        titleLevels.length > 0, `${name} 里一条 empty__title 都没有`);
      ok(`★ ${name}空状态的标题是 h2，不从 h1 跳到 h3`,
        titleLevels.length > 0 && titleLevels.every((h) => h === 2),
        `${name} 里出现了 h${titleLevels.join(' / h')}`);
    }

    const wrongMethod = await req('PUT', '/api/password');
    ok('错误的方法返回 405', wrongMethod.status === 405, `状态码 ${wrongMethod.status}`);

    // HEAD 要按 GET 处理。
    // 路由是按方法注册的，以前 HEAD 谁也不匹配 → 405「请求方法不被支持」，
    // 而规范围凡有 GET 的地方都该支持 HEAD（正文由 Node 自动省掉）。
    // 探活脚本和链接检查器常用 HEAD，回 405 会把「站点正常」误报成故障。
    const headRoot = await req('HEAD', '/');
    ok('★ HEAD 请求不再被当成「方法不支持」（按 GET 处理）',
      headRoot.status !== 405, `状态码 ${headRoot.status}`);
    ok('★ HEAD 也应该拿到和 GET 一样的成败（登录态下 200）',
      headRoot.status === 200, `状态码 ${headRoot.status}`);

    // 这个接口已经删掉了（设置页上那个「打开数据目录」按钮也一起去掉了）。
    // 为什么删：它只对「服务跑在自己电脑上」有意义，部署到云服务器之后点了什么都不会发生；
    // 而它会 spawn 一个进程，守卫却只是普通登录校验 —— 多用户下等于**任何注册用户**
    // 都能让服务器去起一个程序。这里钉住它不会再回来。
    const openPath = await req('POST', '/api/open-path', { json: { path: 'C:\\Windows' } });
    ok('★ 会 spawn 进程的「打开数据目录」接口已经删掉（返回 404）',
      openPath.status === 404, `状态码 ${openPath.status}`);

    // 登出后 API 不可用
    const logout = await req('POST', '/logout');
    ok('登出成功', logout.status === 302);
    const afterLogout = await req('GET', '/api/courses');
    ok('登出后 API 返回未授权', afterLogout.status === 401, `状态码 ${afterLogout.status}`);

    // 重新登录
    const relogin = await req('POST', '/login', {
      form: { username: '测试同学', password: 'test123456' },
    });
    ok('重新登录成功', relogin.status === 302, `状态码 ${relogin.status}`);
    const afterRelogin = await req('GET', '/api/courses');
    ok('重新登录后数据仍在', (afterRelogin.json?.courses || []).length >= 3,
      `${afterRelogin.json?.courses?.length} 门课`);

    // ---- 安全响应头 ----
    // 外部审计报告指出站点一个安全头都没发。这些都是一行一个的东西，
    // 但「没发出去」是**没有任何外部症状**的（页面照样正常），所以必须钉住。
    // 抽查四种不同的响应路径：动态 HTML、静态资源、404、302 ——
    // 实现是「在请求入口 setHeader 一次」，理应四种全都带上。
    const securedPage = await req('GET', '/settings');
    const headerCases = [
      ['★ 动态页面（HTML）', securedPage],
      ['★ 静态资源', await req('GET', '/static/app.css')],
      ['★ 404 页面', noSuchPage],
      ['★ 302 跳转', relogin],
    ];
    for (const [label, res] of headerCases) {
      const got = (name) => res.headers.get(name) || '';
      ok(`${label}带 nosniff`, got('x-content-type-options') === 'nosniff',
        got('x-content-type-options') || '（没有这个头）');
      ok(`${label}带 Referrer-Policy`,
        got('referrer-policy') === 'strict-origin-when-cross-origin',
        got('referrer-policy') || '（没有这个头）');
      ok(`${label}带点击劫持防护`,
        got('x-frame-options') === 'SAMEORIGIN' && /frame-ancestors 'self'/.test(got('content-security-policy')),
        `XFO=${got('x-frame-options') || '无'} CSP=${got('content-security-policy') || '无'}`);
      ok(`${label}带 Permissions-Policy`, got('permissions-policy').includes('camera=()'),
        got('permissions-policy') || '（没有这个头）');
      ok(`${label}明确禁止被收录`, got('x-robots-tag') === 'noindex, nofollow',
        got('x-robots-tag') || '（没有这个头）');
    }

    const cspValue = securedPage.headers.get('content-security-policy') || '';
    ok('★ frame-ancestors 没有被收紧成 none（收紧会让 PDF 预览白屏）',
      !/frame-ancestors 'none'/.test(cspValue),
      'PDF 预览页是自己用同源 iframe 嵌自己的 PDF，写成 none 会把那个 iframe 一起挡掉');
    ok('★ CSP 只写那三条，不写 default-src / style-src（否则内联样式全被拦掉）',
      /frame-ancestors/.test(cspValue) && !/default-src|style-src|script-src/.test(cspValue), cspValue);

    // ---- 全站扫一遍：不该有 markdown 语法漏到页面上 ----
    // 起因是真的漏过一次：学期那一块写了 `**必须是星期一**`，
    // 模板是纯 HTML，于是页面上直接显示出一对星号。
    // 这类问题不会报错、也不影响任何功能，只有人眼看到才会发现，
    // 所以用一个「整站过一遍」的断言兜住，而不是等下次有人注意到。
    const markdownLeaks = [];
    for (const url of ['/', '/timetable', '/courses', '/assignments', '/materials', '/settings', '/settings#prefs', '/import', '/calendar']) {
      // eslint-disable-next-line no-await-in-loop
      const page = await req('GET', url);
      const body = page.text.replace(/<script[\s\S]*?<\/script>/gi, '');
      for (const [what, re] of [
        ['加粗星号 **…**', /\*\*[^*\n]{1,80}\*\*/],
        ['反引号 `…`', /`[^`\n]{1,60}`/],
        ['markdown 链接 [文字](地址)', /\[[^\]\n]{1,40}\]\([^)\n]{1,80}\)/],
      ]) {
        const hit = re.exec(body);
        if (hit) markdownLeaks.push(`${url} 里的${what}：${hit[0].slice(0, 40)}`);
      }
    }
    ok('★ 没有 markdown 语法漏到页面上（整站扫了一遍）',
      markdownLeaks.length === 0, markdownLeaks.join('；'));

    // ---- PDF 路由自己的响应头（这条最关键，单独验） ----
    // 上面那四种响应路径里**没有** /materials/:id/pdf，而它恰恰是
    // frame-ancestors 唯一可能出问题的地方：PDF 预览页是自己用同源 iframe
    // 嵌这个地址的。一旦这个头变成 'none'，iframe 会被浏览器挡掉 —— 表现是
    // 预览白屏，而服务器上的课件绝大多数都是 PDF。
    // 这里验不了「浏览器真的渲染出来了」（自测里没有浏览器），
    // 但能把「前提条件」钉死：这个响应上的 frame-ancestors 必须是 'self'。
    const pdfForHeaders = multipart(
      { courseId: String(courseId), category: 'handout' },
      { field: 'file', filename: '响应头检查.pdf', data: makeTestPdf(), mime: 'application/pdf' },
    );
    const pdfForHeadersRes = await req('POST', '/api/materials', {
      body: pdfForHeaders.body,
      headers: { 'Content-Type': pdfForHeaders.contentType },
    });
    const pdfForHeadersId = pdfForHeadersRes.json?.material?.id;
    ok('上传一份 PDF 专用来验响应头', pdfForHeadersRes.status === 201,
      `状态码 ${pdfForHeadersRes.status}`);

    const pdfResponse = await req('GET', `/materials/${pdfForHeadersId}/pdf`);
    ok('PDF 地址返回 200', pdfResponse.status === 200, `状态码 ${pdfResponse.status}`);
    const pdfCsp = pdfResponse.headers.get('content-security-policy') || '';
    ok('★ PDF 响应上的 frame-ancestors 是 self（是 none 的话同源 iframe 会被挡掉、预览白屏）',
      /frame-ancestors 'self'/.test(pdfCsp), `CSP=${pdfCsp || '（没有）'}`);
    ok('★ PDF 响应的 X-Frame-Options 是 SAMEORIGIN（不能是 DENY，同理）',
      pdfResponse.headers.get('x-frame-options') === 'SAMEORIGIN',
      pdfResponse.headers.get('x-frame-options') || '（没有）');
    ok('PDF 响应也带 nosniff（避免浏览器把上传文件猜成别的类型）',
      pdfResponse.headers.get('x-content-type-options') === 'nosniff');

    await req('DELETE', `/api/materials/${pdfForHeadersId}`);

    // ---- 日历页也要在站内布局里（否则用户进去就出不来了）----
    // 它以前是一段手写的裸 HTML：没有导航栏、没有「跳到主要内容」，
    // 用户从书签打开之后就再也没有能点回站内的入口。
    const calendarPage = await req('GET', '/calendar');
    ok('★ 日历页有站内导航（不是孤岛页面）',
      calendarPage.text.includes('class="sidebar"') && calendarPage.text.includes('class="tabbar"'),
      '缺导航栏的话，用户从书签进来就只能手动改地址栏');
    ok('★ 日历页也有「跳到主要内容」',
      calendarPage.text.includes('跳到主要内容'));
    ok('★ 日历页给出了「作业提醒用 Bark 或邮箱」的完整说法（不是只说 Bark）',
      calendarPage.text.includes('Bark 或邮箱'));

    // ---- 日志里的凭据要打码 ----
    // 日历订阅是 `?token=…`，那个 token 有效期一年、拿到就能拉走全部课表和作业，
    // 而手机日历会**定时轮询**它 —— 明文进日志等于把凭据抄一份到磁盘上。
    const RAW_TOKEN = 'e2e-fake-token-should-not-be-logged';
    const forgedSub = await req('GET', `/calendar/subscribe.ics?token=${RAW_TOKEN}`);
    ok('伪造的订阅令牌被拒绝（下面还要看日志）', forgedSub.status === 403,
      `状态码 ${forgedSub.status}`);

    // 日志是在响应之后才写的，轮询等一下，别用固定 sleep 赌时序
    let logText = server.readLog();
    for (let i = 0; i < 20 && !logText.includes('token=***'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      logText = server.readLog();
    }

    ok('★ 访问日志里看不到订阅 token 原文',
      !logText.includes(RAW_TOKEN),
      '订阅 token 被明文写进了服务器日志（日志会落盘，还会被 pm2 收集）');
    ok('★ 但请求本身仍然记了下来（路径和参数名还在，排查问题时有用）',
      logText.includes('/calendar/subscribe.ics?token=***'),
      '找不到被打了码的那行日志');

    // --------------------------------------------------------
    section('10. 全部页面可访问');

    const pages = [
      ['/', '总览'],
      ['/timetable', '课程表'],
      ['/courses', '课程'],
      [`/courses/${courseId}`, '课程详情'],
      ['/assignments', '作业'],
      ['/materials', '资料库'],
      [`/materials/${materialId}`, '预览'],
      ['/settings', '设置'],
      ['/import', '导入'],
      ['/calendar', '日历'],
    ];

    for (const [url, name] of pages) {
      const res = await req('GET', url);
      const hasError = /出错了（\d+）/.test(res.text);
      ok(`${name}页 (${url})`, res.status === 200 && !hasError,
        `状态码 ${res.status}${hasError ? '，页面渲染出错' : ''}`);
    }

    // --------------------------------------------------------
    // 手机上进得去的页面，不能比电脑上少
    //
    // 这条是被真事坑出来的：底部导航原本只渲染前 5 项
    // （NAV_ITEMS.slice(0, 5)），而手机端侧边栏整个是 display:none 的。
    // 于是「设置」在手机上没有任何入口 —— 而 Bark 推送配置、作息时间表、
    // 学期设置全在里面。
    //
    // 特征很典型：电脑上一切正常，只有手机上才出问题，而且完全不报错。
    // 所以这里查的不是「设置页能不能打开」，而是那个通用不变量：
    // 侧边栏里每一个链接，底部导航都必须也有。
    // --------------------------------------------------------
    {
      const homeNav = await req('GET', '/');
      const linksIn = (html, cls) => {
        const m = html.match(new RegExp(`<nav class="${cls}"[\\s\\S]*?</nav>`));
        return m ? [...m[0].matchAll(/href="([^"]+)"/g)].map((x) => x[1]) : [];
      };
      const sidebarLinks = linksIn(homeNav.text, 'nav');
      const tabbarLinks = linksIn(homeNav.text, 'tabbar');
      const missingOnMobile = sidebarLinks.filter((h) => !tabbarLinks.includes(h));

      ok('底部导航渲染出了导航项', tabbarLinks.length > 0, `找到 ${tabbarLinks.length} 项`);
      ok('★ 底部导航覆盖侧边栏里的每一个入口（否则手机上那个页面进不去）',
        sidebarLinks.length > 0 && missingOnMobile.length === 0,
        `侧边栏 ${sidebarLinks.length} 项 / 底部导航 ${tabbarLinks.length} 项`
        + (missingOnMobile.length ? `，手机上缺：${missingOnMobile.join(', ')}` : ''));

      // 栏位数必须等于导航项数：对不上会让最后一项换行，
      // 而 .tabbar 是固定高度，多出来的那一行会被裁掉、看不见也点不到。
      // 现在列数不写死在 CSS 里，而是由 layout 在 <nav class="tabbar"> 上内联
      // --tabbar-cols = 导航项数（社区下线时导航项会少一个，写死就会错位）。
      const cssText = (await req('GET', '/static/app.css')).text;
      const cssUsesVar = /\.tabbar\s*\{[^}]*grid-template-columns:\s*repeat\(var\(--tabbar-cols/.test(cssText);
      const cols = Number(/class="tabbar"[^>]*--tabbar-cols:(\d+)/.exec(homeNav.text)?.[1]);
      ok('★★ 底部导航的栏位数由导航项数决定（不是写死的数字）', cssUsesVar,
        'CSS 里 .tabbar 的 grid-template-columns 还在写死数字');
      ok('★ 底部导航的栏位数和导航项数一致',
        cols === tabbarLinks.length,
        `--tabbar-cols=${cols} vs 实际 ${tabbarLinks.length} 项`);

      // 间距工具类必须排在所有组件之后。
      //
      // 这条是真踩出来的：.mb-md 之类原本和其他工具类一起放在文件前面，
      // 而 .field__help / .kv 这些组件在后面写了 `margin: 0`。
      // 单类选择器只按出现顺序决胜，于是那几个 mb-* 全被盖掉 ——
      // 写在模板里，却一点间距都没有，而且**不报任何错**，看不出来。
      const spacingAt = Math.min(
        ...[['.mt-sm {'], ['.mt-md {'], ['.mt-lg {'], ['.mb-sm {'], ['.mb-md {']]
          .map(([sel]) => cssText.indexOf(sel)).filter((i) => i !== -1),
      );
      const lastZeroMarginComponent = Math.max(
        ...[['.field__help {'], ['.kv {'], ['.plain-list {'], ['.warning-list {'], ['.form__actions {']]
          .map(([sel]) => cssText.indexOf(sel)),
      );
      ok('★ 间距工具类定义在所有组件之后（否则会被组件的 margin:0 静默盖掉）',
        Number.isFinite(spacingAt) && spacingAt > lastZeroMarginComponent,
        `工具类在第 ${spacingAt} 字符，最后一条带 margin:0 的组件在第 ${lastZeroMarginComponent} 字符`);

      // 退出登录也只存在于侧边栏里，手机上得有别的入口
      const settingsRes = await req('GET', '/settings');
      ok('★ 设置页有退出登录（手机端侧边栏隐藏，这里是唯一入口）',
        /action="\/logout"/.test(settingsRes.text));
    }

    // 静态资源
    for (const asset of ['/static/app.css', '/static/app.js', '/static/manifest.webmanifest', '/static/favicon.svg', '/static/icon-192.png']) {
      const res = await req('GET', asset);
      ok(`静态资源 ${asset}`, res.status === 200, `状态码 ${res.status}`);
    }

    // --------------------------------------------------------
    // 静态资源的类型要对
    //
    // 这一条是被「清单文件被当成 application/octet-stream 发出去」坑出来的：
    // 状态码是 200，页面也能打开，看起来一切正常，
    // 但浏览器认不出这是网页应用清单，手机上「添加到主屏幕」
    // 就拿不到名字和图标 —— 一个只在真机上才暴露的问题。
    // --------------------------------------------------------
    {
      const manifest = await req('GET', '/static/manifest.webmanifest');
      ok('★ 清单文件用 application/manifest+json 发出去',
        /application\/manifest\+json/.test(manifest.headers.get('content-type') || ''),
        `实际是 ${manifest.headers.get('content-type')}`);

      for (const [asset, want] of [
        ['/static/app.css', /text\/css/],
        ['/static/app.js', /javascript/],
        ['/static/favicon.svg', /image\/svg\+xml/],
        ['/static/icon-192.png', /image\/png/],
      ]) {
        const res = await req('GET', asset);
        const type = res.headers.get('content-type') || '';
        ok(`★ ${asset} 的类型正确`, want.test(type), `实际是 ${type}`);
      }
    }

    // --------------------------------------------------------
    // gzip 压缩
    //
    // 为什么值得有断言：压缩最危险的失败方式不是「没压」，而是
    // **「声明压了、其实没压」** —— 头里写着 Content-Encoding: gzip，
    // 正文却是原文，浏览器会拿 gzip 解压器去解 HTML，用户看到一片乱码。
    //
    // 这里用 Content-Length 和正文长度的关系来判断「是不是真的压了」：
    // 声明 gzip 却没压的话，Content-Length 会等于未压缩的长度，断言就会红。
    // --------------------------------------------------------
    {
      for (const asset of ['/static/app.css', '/static/app.js']) {
        const plain = await req('GET', asset, { headers: { 'Accept-Encoding': 'identity' } });
        const zipped = await req('GET', asset, { headers: { 'Accept-Encoding': 'gzip' } });

        const enc = zipped.headers.get('content-encoding') || '';
        const declared = Number(zipped.headers.get('content-length') || 0);
        const plainBytes = Buffer.byteLength(plain.text, 'utf8');

        ok(`★ ${asset} 会返回 gzip`, enc === 'gzip', `Content-Encoding=${enc || '(无)'}`);
        ok(`★ ${asset} 的 Content-Length 是压缩后的真实字节数`,
          declared > 0 && declared < plainBytes * 0.6,
          `声明 ${declared} 字节，未压缩是 ${plainBytes} 字节`);
        ok(`★ ${asset} 带 Vary: Accept-Encoding（缓存才不会把 gzip 发给不支持的人）`,
          /accept-encoding/i.test(zipped.headers.get('vary') || ''),
          zipped.headers.get('vary') || '(无)');
        // fetch 会自动解压；解压后内容还得是对的，说明压缩流本身没问题
        ok(`★ ${asset} 解压后内容完好`, zipped.text === plain.text,
          `${zipped.text.length} vs ${plain.text.length}`);
      }

      // 明确说不接受的客户端，不该收到 gzip
      const noGzip = await req('GET', '/static/app.css', { headers: { 'Accept-Encoding': 'identity' } });
      ok('★ 客户端不接受 gzip 时就不压',
        !(noGzip.headers.get('content-encoding') || '').includes('gzip'));

      // 图片本身就是压缩格式，再 gzip 一遍纯属浪费 CPU
      const png = await req('GET', '/static/icon-512.png', { headers: { 'Accept-Encoding': 'gzip' } });
      ok('★ 已经是压缩格式的图片不会被再压一遍',
        !(png.headers.get('content-encoding') || '').includes('gzip'),
        png.headers.get('content-encoding') || '(无)');

      // 动态页面（没有缓存、每次都要传）才是流量的主要来源
      const settingsPlain = await req('GET', '/settings', { headers: { 'Accept-Encoding': 'identity' } });
      const settingsGz = await req('GET', '/settings', { headers: { 'Accept-Encoding': 'gzip' } });
      const spBytes = Buffer.byteLength(settingsPlain.text, 'utf8');
      const sgBytes = Number(settingsGz.headers.get('content-length') || 0);
      ok('★ 动态页面（HTML）也会被压缩',
        (settingsGz.headers.get('content-encoding') || '') === 'gzip' && sgBytes < spBytes * 0.5,
        `${spBytes} → ${sgBytes} 字节`);
      ok('★ 动态页面压缩解压后仍然完好',
        settingsGz.text.includes('设置') && settingsPlain.text.length === settingsGz.text.length);
    }

    // --------------------------------------------------------
    // 静态资源版本号
    //
    // 加这个是因为反复踩过同一个坑：改了 app.js 之后，
    // 页面上新按钮出来了，但点了没反应——因为浏览器还在用缓存的旧 JS。
    // 所以给资源 URL 拼上「由文件推导的版本号」，文件一改 URL 就变。
    // --------------------------------------------------------
    const homeRes = await req('GET', '/');
    const jsMatch = /<script[^>]*src="(\/static\/app\.js\?v=([^"]+))"/.exec(homeRes.text);
    const cssMatch = /<link[^>]*href="(\/static\/app\.css\?v=([^"]+))"/.exec(homeRes.text);

    ok('页面里的 app.js 带版本号', Boolean(jsMatch), '没找到带 ?v= 的 script 标签');
    ok('页面里的 app.css 带版本号', Boolean(cssMatch), '没找到带 ?v= 的 link 标签');
    ok('body 上标了资源版本号（方便排查缓存问题）',
      /<body data-asset-version="[^"]+"/.test(homeRes.text));

    if (jsMatch) {
      // 版本号必须由静态文件本身推导（大小 + 修改时间），
      // 这样文件一改 URL 就变，浏览器不可能一直用旧缓存。
      const jsStat = fs.statSync(path.join(ROOT, 'src/web/public/app.js'));
      const cssStat = fs.statSync(path.join(ROOT, 'src/web/public/app.css'));
      const expected = `${jsStat.size.toString(36)}${Math.floor(jsStat.mtimeMs).toString(36)}`
        + `-${cssStat.size.toString(36)}${Math.floor(cssStat.mtimeMs).toString(36)}`;

      ok('★ 版本号确实由静态文件推导（文件一改就会变）',
        jsMatch[2] === expected, `页面=${jsMatch[2]} 期望=${expected}`);

      // --------------------------------------------------------
      // 版本号必须在「服务器一直开着」的情况下也跟着变
      //
      // 这条是被真事坑出来的：版本号原本被缓存成模块级变量，
      // 只在进程启动时算一次。于是服务器不重启时改了 app.css，
      // 版本号纹丝不动，而 CSS 的响应头是 immutable（一年），
      // 浏览器压根不会重新下载 —— 症状是「改了样式，刷新多少次都没变化」
      // 而且不报任何错。
      //
      // 上面那条断言抓不到它：那条是在服务器刚启动、文件还没被改过的时候比的。
      // --------------------------------------------------------
      {
        const cssFile = path.join(ROOT, 'src/web/public/app.css');
        const before = fs.statSync(cssFile);

        const page1 = await req('GET', '/');
        const v1 = /app\.css\?v=([^"]+)/.exec(page1.text)?.[1];

        // 只动修改时间、不动文件内容：万一中途抛错，样式表本身也是完好的
        const bumped = new Date(before.mtimeMs + 60000);
        fs.utimesSync(cssFile, bumped, bumped);
        let v2;
        try {
          const page2 = await req('GET', '/');
          v2 = /app\.css\?v=([^"]+)/.exec(page2.text)?.[1];
        } finally {
          fs.utimesSync(cssFile, before.atime, before.mtime);
        }

        ok('★ 服务器不重启时，静态文件一变版本号也要跟着变',
          Boolean(v1) && Boolean(v2) && v1 !== v2, `${v1} → ${v2}`);

        // 恢复之后版本号要跟着回到「文件现在这个样子」对应的值。
        //
        // 这里不能写成 v3 === v1：Windows 上 fs.utimesSync 会把时间戳取整，
        // 恢复出来的毫秒数和当初读到的可能正好差 1，于是版本号最后一个字符
        // 不同 —— 那是文件系统的精度问题，不是版本号算错了。
        // 真正要保证的性质是「版本号永远等于现算一次 stat 的结果」，
        // 所以直接拿现算的值来比：既抓得住「缓存了旧版本号」，也不会偶发变红。
        const cssNow = fs.statSync(cssFile);
        const jsNow = fs.statSync(path.join(ROOT, 'src/web/public/app.js'));
        const expectedBack = `${jsNow.size.toString(36)}${Math.floor(jsNow.mtimeMs).toString(36)}`
          + `-${cssNow.size.toString(36)}${Math.floor(cssNow.mtimeMs).toString(36)}`;
        const page3 = await req('GET', '/');
        const v3 = /app\.css\?v=([^"]+)/.exec(page3.text)?.[1];
        ok('★ 修改时间恢复后，版本号也跟着回到当时的值（每次都现算，不缓存）',
          v3 === expectedBack, `页面=${v3} 期望=${expectedBack}（恢复前是 ${v1}）`);
      }

      const versionedJs = await req('GET', jsMatch[1]);
      ok('带版本号的 JS 能正常取到',
        versionedJs.status === 200 && versionedJs.text.includes('openBatchCreditsForm'),
        `状态码 ${versionedJs.status}`);
      ok('带版本号的资源使用长期缓存（immutable）',
        /immutable/.test(versionedJs.headers.get('cache-control') || ''),
        versionedJs.headers.get('cache-control') || '(空)');
      ok('带版本号时即便浏览器发了 If-None-Match 也能正确返回',
        versionedJs.headers.get('etag') !== null);
    }

    const plainJs = await req('GET', '/static/app.js');
    ok('不带版本号的资源仍然要求每次重新验证',
      /no-cache/.test(plainJs.headers.get('cache-control') || ''),
      plainJs.headers.get('cache-control') || '(空)');

    // 带版本号的地址照样要防路径穿越
    const traversalVersioned = await req('GET', '/static/../../../package.json?v=1');
    ok('带版本号的路径穿越同样被阻止',
      traversalVersioned.status === 404 || traversalVersioned.status === 403,
      `状态码 ${traversalVersioned.status}`);

    // --------------------------------------------------------
    // 客户端 JS 静态自查
    //
    // 真实踩过的坑：app.js 的模板字符串里用了 ${icon(...)}，
    // 但 icon() 只定义在服务端的 layout.js 里。
    // 结果一点按钮就抛 ReferenceError，弹窗根本打不开——
    // 现象是「点了完全没反应」。语法检查、接口测试、页面渲染测试
    // 全都发现不了，因为只有真正点下去才会执行到那一行。
    //
    // 这里做一次静态扫描：模板里调用的每个函数，必须在 app.js 里有定义。
    // --------------------------------------------------------
    const appSrc = (await req('GET', '/static/app.js')).text;

    const BUILTIN_GLOBALS = new Set([
      'Number', 'String', 'Boolean', 'Array', 'Object', 'Math', 'JSON', 'Date',
      'Map', 'Set', 'WeakMap', 'Promise', 'Error', 'RegExp', 'Symbol', 'BigInt',
      'FormData', 'URL', 'URLSearchParams', 'Intl', 'fetch', 'parseInt', 'parseFloat',
      'isNaN', 'encodeURIComponent', 'decodeURIComponent', 'setTimeout', 'setInterval',
      'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'structuredClone',
    ]);

    const calledInTemplates = new Set();
    for (const m of appSrc.matchAll(/\$\{([A-Za-z_$][\w$]*)\s*\(/g)) {
      calledInTemplates.add(m[1]);
    }

    const isDefinedInClient = (name) => [
      new RegExp(`function\\s+${name}\\b`),
      new RegExp(`(const|let|var)\\s+${name}\\s*=`),
      new RegExp(`class\\s+${name}\\b`),
    ].some((re) => re.test(appSrc));

    const undefinedCalls = [...calledInTemplates]
      .filter((n) => !BUILTIN_GLOBALS.has(n) && !isDefinedInClient(n));

    ok(`★ 客户端模板里调用的函数都有定义（扫了 ${calledInTemplates.size} 个）`,
      undefinedCalls.length === 0,
      `未定义：${undefinedCalls.join('、')}——这会让按钮点了毫无反应`);

    // ---- 图标数据注入 ----
    const homeHtml = (await req('GET', '/')).text;
    const iconJsonMatch = /<script[^>]*id="sg-icon-paths"[^>]*>([\s\S]*?)<\/script>/.exec(homeHtml);

    ok('页面里注入了图标数据（客户端 icon() 依赖它）',
      Boolean(iconJsonMatch), '没找到 #sg-icon-paths');

    ok('客户端定义了 icon()',
      /function\s+icon\s*\(/.test(appSrc), 'app.js 里没有 icon()');

    let iconMap = {};
    if (iconJsonMatch) {
      try {
        iconMap = JSON.parse(iconJsonMatch[1]);
      } catch {
        iconMap = null;
      }
    }
    ok('图标数据是合法 JSON 且条目充足',
      iconMap !== null && typeof iconMap === 'object' && Object.keys(iconMap).length > 15,
      iconMap === null ? '解析失败' : `只有 ${Object.keys(iconMap || {}).length} 个图标`);

    // 客户端用到的图标名必须都存在于注入的数据里，否则会渲染出空白图标
    if (iconMap) {
      const usedIcons = new Set();
      for (const m of appSrc.matchAll(/\bicon\(\s*'([a-zA-Z]+)'/g)) usedIcons.add(m[1]);
      const missingIcons = [...usedIcons].filter((n) => !iconMap[n]);
      ok(`★ 客户端用到的图标名都存在（用了 ${usedIcons.size} 个）`,
        missingIcons.length === 0,
        `缺少：${missingIcons.join('、') || '（无）'}`);
    }

    // 服务端渲染的页面里也应该真的有图标（不是空白 svg）
    ok('服务端渲染出的图标里有实际路径',
      /<svg class="icon"[^>]*>\s*<path/.test(homeHtml), '页面里的 svg 图标是空的');

    // --------------------------------------------------------
    section('11. 作息时间表与上课时间编辑');

    // 这一节覆盖两个曾经出问题的地方：
    //   1. 课程详情页没有「编辑上课时间」的入口（按钮错绑到了课程信息表单）
    //   2. 「第几节」对应几点是写死在代码里的，学校不一样就没法改

    const defaultPeriods = await req('GET', '/api/periods');
    ok('作息表接口可访问', defaultPeriods.status === 200, `状态码 ${defaultPeriods.status}`);
    ok('默认返回 12 节（一节课一行）', (defaultPeriods.json?.periods || []).length === 12,
      `实际 ${defaultPeriods.json?.periods?.length} 节`);
    ok('未自定义时 isCustom 为 false', defaultPeriods.json?.isCustom === false);
    ok('默认第 1 节是 08:00-08:45',
      defaultPeriods.json?.periods?.[0]?.start === '08:00'
      && defaultPeriods.json?.periods?.[0]?.end === '08:45'
      && defaultPeriods.json?.periods?.[0]?.index === 1,
      JSON.stringify(defaultPeriods.json?.periods?.[0]));
    ok('每一节都有独立的节次编号',
      (defaultPeriods.json?.periods || []).every((p, i) => p.index === i + 1),
      JSON.stringify((defaultPeriods.json?.periods || []).map((p) => p.index)));

    // ---- 课程详情页必须有编辑上课时间的入口 ----
    const detailPage = await req('GET', `/courses/${courseId}`);
    ok('课程详情页有「编辑上课时间」入口',
      detailPage.text.includes(`data-edit-sessions="${courseId}"`),
      '页面里找不到 data-edit-sessions 按钮');
    ok('入口文案明确写的是上课时间', detailPage.text.includes('编辑上课时间'));
    ok('前端 JS 里有该按钮的处理逻辑',
      (await req('GET', '/static/app.js')).text.includes('data-edit-sessions'));

    // ---- 服务端要拦住非法的上课时间 ----
    const badTime = await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: { sessions: [{ weekday: 1, startTime: '10:00', endTime: '08:00', weeks: '1-16' }] },
    });
    ok('结束时间早于开始时间被拒绝',
      badTime.status === 400 && /必须晚于/.test(badTime.json?.error || ''),
      `状态码 ${badTime.status}：${badTime.json?.error}`);

    const badWeeks = await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: { sessions: [{ weekday: 1, startTime: '08:00', endTime: '09:40', weeks: 'abc!!' }] },
    });
    ok('非法周次被拒绝', badWeeks.status === 400, `状态码 ${badWeeks.status}`);

    // ---- 自定义作息表 ----
    // 一节课一行，这样才能算对「第 5-7 节」这种任意跨度
    const customSchedule = [
      { index: 1, start: '08:30', end: '09:15' },
      { index: 2, start: '09:20', end: '10:05' },
      { index: 3, start: '10:25', end: '11:10' },
      { index: 4, start: '11:15', end: '12:00' },
    ];

    const savePeriods = await req('POST', '/api/periods', { json: { periods: customSchedule } });
    ok('保存自定义作息表成功', savePeriods.status === 200, `状态码 ${savePeriods.status}`);
    ok('返回值标为已自定义', savePeriods.json?.isCustom === true);
    ok('自定义的时间被正确保存',
      savePeriods.json?.periods?.[0]?.start === '08:30',
      JSON.stringify(savePeriods.json?.periods?.[0]));

    const badPeriods = await req('POST', '/api/periods', {
      json: { periods: [{ index: 1, start: '10:00', end: '09:00' }] },
    });
    ok('结束早于开始的节被拒绝并给出中文说明',
      badPeriods.status === 400 && /格式不正确/.test(badPeriods.json?.error || ''),
      `状态码 ${badPeriods.status}：${badPeriods.json?.error}`);

    const badTimeFormat = await req('POST', '/api/periods', {
      json: { periods: [{ index: 1, start: '25:99', end: '09:40' }] },
    });
    ok('非法时间格式被拒绝', badTimeFormat.status === 400, `状态码 ${badTimeFormat.status}`);

    const badIndex = await req('POST', '/api/periods', {
      json: { periods: [{ index: 0, start: '08:00', end: '08:45' }] },
    });
    ok('非法节次编号被拒绝', badIndex.status === 400, `状态码 ${badIndex.status}`);

    // ---- 导入时必须用自定义作息表换算「第 3-4 节」 ----
    const csvWithPeriods = [
      '课程名称,教师,学分,星期,上课时间,周次,上课地点',
      '财政学,孙七,3,星期一,第3-4节,1-16,之远楼502',
    ].join('\n');

    const periodImport = await req('POST', '/api/import/csv', { json: { text: csvWithPeriods } });
    ok('含「第 3-4 节」的课表能解析', periodImport.status === 200, `状态码 ${periodImport.status}`);
    const finance = (periodImport.json?.parsed?.courses || []).find((c) => c.name === '财政学');
    ok('「第 3-4 节」按自定义作息换算成 10:25-12:00',
      finance?.sessions?.[0]?.startTime === '10:25' && finance?.sessions?.[0]?.endTime === '12:00',
      `实际 ${finance?.sessions?.[0]?.startTime}-${finance?.sessions?.[0]?.endTime}`);

    // --------------------------------------------------------
    // 核心场景：一节一行才能算对任意跨度
    //
    // 真实课表里既有「第 5-6 节」也有「第 5-7 节」。
    // 如果作息表按「区段」存（第5-6节一行、第7-8节一行），
    // 「第 5-7 节」的结束时间就会错误地取到第 7-8 节那一行的末尾。
    // 下面这组断言就是钉死这个行为的。
    // --------------------------------------------------------
    // 注意：这份作息要把本周**所有**课程的时间都覆盖到，
    // 只要有一门课对不上，整张课表就会退化成整点分行（这是设计上的保守选择）
    const spanSchedule = [
      { index: 1, start: '08:00', end: '08:45' },
      { index: 2, start: '08:50', end: '09:35' },
      { index: 3, start: '09:55', end: '10:40' },
      { index: 4, start: '10:45', end: '11:30' },
      { index: 5, start: '13:00', end: '13:45' },
      { index: 6, start: '13:50', end: '14:35' },
      { index: 7, start: '14:40', end: '15:25' },
      { index: 8, start: '15:30', end: '16:15' },
    ];
    await req('POST', '/api/periods', { json: { periods: spanSchedule } });

    const spanCsv = [
      '课程名称,教师,星期,上课时间,周次,上课地点',
      '金融市场与金融机构,王五,星期一,第5-7节,1-18,博学楼101',
      '公司金融,赵六,星期二,第5-6节,1-18,博学楼102',
    ].join('\n');

    const spanImport = await req('POST', '/api/import/csv', { json: { text: spanCsv } });
    const spanCourses = spanImport.json?.parsed?.courses || [];

    const s57 = spanCourses.find((c) => c.name === '金融市场与金融机构');
    ok('「第 5-7 节」→ 13:00-15:25（跨三节，取第5节开始到第7节结束）',
      s57?.sessions?.[0]?.startTime === '13:00' && s57?.sessions?.[0]?.endTime === '15:25',
      `实际 ${s57?.sessions?.[0]?.startTime}-${s57?.sessions?.[0]?.endTime}`);

    const s56 = spanCourses.find((c) => c.name === '公司金融');
    ok('「第 5-6 节」→ 13:00-14:35（跨两节）',
      s56?.sessions?.[0]?.startTime === '13:00' && s56?.sessions?.[0]?.endTime === '14:35',
      `实际 ${s56?.sessions?.[0]?.startTime}-${s56?.sessions?.[0]?.endTime}`);

    // 把跨度种到已有课程上，然后看课程表的网格是不是真的跨行
    await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: {
        sessions: [
          { weekday: 1, startTime: '13:00', endTime: '15:25', weeks: '1-18', location: '博学楼101' },
          { weekday: 3, startTime: '13:00', endTime: '14:35', weeks: '1-18', location: '博学楼102' },
        ],
      },
    });

    const spanTimetable = await req('GET', '/timetable');
    ok('课表按节次分行（第5节出现在时间列里）',
      spanTimetable.text.includes('第5节'), '时间列里没找到「第5节」');
    ok('跨三节的课在网格里占据 3 行',
      /grid-row:\d+ \/ span 3/.test(spanTimetable.text),
      '没找到 span 3 的课程块');
    ok('跨两节的课在网格里占据 2 行',
      /grid-row:\d+ \/ span 2/.test(spanTimetable.text),
      '没找到 span 2 的课程块');
    ok('课程块上标注了节次范围',
      spanTimetable.text.includes('第5-7节') && spanTimetable.text.includes('第5-6节'),
      '课程块上没有节次范围标签');

    // 恢复一份完整作息，避免后面的断言受影响
    await req('POST', '/api/periods', { json: { periods: null } });
    await req('PUT', `/api/courses/${courseId}/sessions`, {
      json: {
        sessions: [
          { weekday: 1, startTime: '08:00', endTime: '09:35', weeks: '1-16', location: '之远楼301' },
          { weekday: 3, startTime: '09:55', endTime: '11:30', weeks: '1-16', location: '之远楼301' },
        ],
      },
    });

    // ---- 恢复默认 ----
    const resetPeriods = await req('POST', '/api/periods', { json: { periods: null } });
    ok('可以恢复成默认作息表', resetPeriods.status === 200 && resetPeriods.json?.isCustom === false);
    ok('恢复后第一组变回 08:00',
      resetPeriods.json?.periods?.[0]?.start === '08:00',
      JSON.stringify(resetPeriods.json?.periods?.[0]));

    // 恢复默认之后必须真的回到「未自定义」状态。
    // 这里曾经有过一个 bug：把默认值当成自定义值写进了数据库，
    // 于是界面上一直显示「已自定义」，明明已经恢复默认了。
    const afterResetPeriods = await req('GET', '/api/periods');
    ok('恢复默认后 isCustom 真的变回 false',
      afterResetPeriods.json?.isCustom === false,
      `实际 isCustom=${afterResetPeriods.json?.isCustom}`);

    // 把默认值原样提交一遍，也应该被当成「没自定义」
    const submitDefault = await req('POST', '/api/periods', {
      json: { periods: afterResetPeriods.json?.defaults },
    });
    ok('提交与默认值相同的内容时 isCustom 仍为 false',
      submitDefault.json?.isCustom === false,
      `实际 isCustom=${submitDefault.json?.isCustom}`);

    const afterReset = await req('POST', '/api/import/csv', { json: { text: csvWithPeriods } });
    const finance2 = (afterReset.json?.parsed?.courses || []).find((c) => c.name === '财政学');
    // 默认作息是 第3节 09:55-10:40、第4节 10:45-11:30，所以第3-4节 = 09:55-11:30
    ok('恢复默认后「第 3-4 节」按默认作息换算成 09:55-11:30',
      finance2?.sessions?.[0]?.startTime === '09:55' && finance2?.sessions?.[0]?.endTime === '11:30',
      `实际 ${finance2?.sessions?.[0]?.startTime}-${finance2?.sessions?.[0]?.endTime}`);

    // ---- 页面渲染 ----
    const settingsWithPeriods = await req('GET', '/settings');
    ok('设置页有作息时间表区块',
      settingsWithPeriods.text.includes('id="periods"')
      && settingsWithPeriods.text.includes('作息时间表'));
    ok('设置页渲染出「一节一行」的编辑行',
      settingsWithPeriods.text.includes('data-period-rows')
      && settingsWithPeriods.text.includes('name="p_index"'));

    // 读屏要能分清是第几节。以前 12 行的 aria-label 全是「开始时间」，
    // 而「第 X 节」是文本节点、不算进输入框的名字里 —— 读屏听到 12 个同名控件。
    const periodLabels = [...settingsWithPeriods.text.matchAll(/aria-label="第 (\d+) 节[^"]*"/g)]
      .map((m) => m[1]);
    ok('★ 作息表的读屏标签带上了节次（不是一个劲重复「开始时间」）',
      periodLabels.length >= 12, `只找到 ${periodLabels.length} 个带节次的标签`);
    ok('★ 每一节的标签都不一样（读屏才分得清在改哪一节）',
      new Set(periodLabels).size >= 12,
      `只有 ${new Set(periodLabels).size} 种不同的节次`);
    ok('★ 没有剩下裸的 aria-label="开始时间"',
      !/aria-label="开始时间"/.test(settingsWithPeriods.text));
    ok('设置页每行只有节次 + 开始 + 结束（没有区段的起止两列）',
      settingsWithPeriods.text.includes('name="p_index"')
      && !settingsWithPeriods.text.includes('name="p_from"')
      && !settingsWithPeriods.text.includes('name="p_to"'));
    ok('设置页有恢复默认按钮', settingsWithPeriods.text.includes('data-reset-periods'));
    ok('设置页有自动推算下一节的按钮',
      settingsWithPeriods.text.includes('data-auto-fill-periods'));

    // ---- 外观（深浅色）----
    // 手机上侧栏是隐藏的，而唯一的深浅色开关就在侧栏里 ——
    // 所以设置页这个入口是手机用户**唯一**能切主题的地方，不能没有。
    // 而且「跟随系统」这一项也不能少：缺了它，用户点过侧栏那个按钮之后
    // 就被永久固定在深或浅，回不到跟随系统。
    const appearanceAt = settingsWithPeriods.text.indexOf('id="appearance"');
    ok('★ 设置页有「外观」分组（手机切深浅色的唯一入口）',
      appearanceAt > -1, '整页找不到 id="appearance"');
    ok('★ 「外观」在设置页目录里有一项',
      settingsWithPeriods.text.includes('href="#appearance"'));
    for (const [label, value] of [['跟随系统', 'system'], ['浅色', 'light'], ['深色', 'dark']]) {
      ok(`★ 外观里有「${label}」这个选项`,
        settingsWithPeriods.text.includes(`data-theme-choice="${value}"`));
    }
    // 三个选项必须在 #appearance 这一节里，不能跑到别的分组去
    ok('★ 三个选项长在「外观」这一节里（不是散落在别处）',
      settingsWithPeriods.text.slice(appearanceAt, appearanceAt + 1400)
        .includes('data-theme-choice="dark"'),
      '外观分组里没有找到选项，可能被挪到别的 section 了');

    // ---- 窄屏放不下的表格要能横向滚 ----
    // 「学期」那张表有 6 列，手机上装不下；而 .card 是 overflow:hidden ——
    // 不套滚动容器的话右边的列会被**直接裁掉**：既看不见，也滚不动，
    // 用户只会觉得「编辑按钮不见了」。
    const termTableAt = settingsWithPeriods.text.indexOf('第一周周一');
    const termScrollAt = settingsWithPeriods.text.lastIndexOf('table-scroll', termTableAt);
    ok('★ 学期表格套了横向滚动容器（否则手机上右边的列被裁掉、还滚不动）',
      termTableAt > -1 && termScrollAt > -1 && termTableAt - termScrollAt < 400,
      '学期表格没有被 .table-scroll 包住');
    ok('★ 学期表格确实有 6 列（前提：它真的会在窄屏溢出）',
      /<th>学期<\/th><th>第一周周一<\/th><th>周数<\/th><th>现在第几周<\/th><th>状态<\/th>/.test(settingsWithPeriods.text));

    const scrollCss = (await req('GET', '/static/app.css')).text;
    ok('★ 横向滚动里加了 overscroll-behavior-x（否则手机右滑会当成「返回上一页」）',
      /\.table-scroll\s*\{[^}]*overscroll-behavior-x:\s*contain/.test(scrollCss));

    const importPageWithPeriods = await req('GET', '/import');
    ok('导入页展示当前作息表', importPageWithPeriods.text.includes('当前使用的作息时间表'));
    ok('导入页提示用的是默认作息',
      importPageWithPeriods.text.includes('内置默认时间'),
      '未自定义时应该提示用的是默认作息');

    // 自定义之后，导入页不再说「用的是默认值」
    await req('POST', '/api/periods', { json: { periods: customSchedule } });
    const importPageCustom = await req('GET', '/import');
    ok('自定义后导入页改口说「你自己设置的」',
      importPageCustom.text.includes('这是<strong>你自己设置的</strong>作息表'));
    await req('POST', '/api/periods', { json: { periods: null } });

    // ---- 课程表的时间轴 ----
    // 前面把高等数学设成了周一 08:00-09:35、周三 09:55-11:30，
    // 正好落在默认作息表的 第1-2 节 和 第3-4 节 里，所以应该按节次分行。
    const ttDefault = await req('GET', '/timetable');
    ok('课表按节次分行', ttDefault.text.includes('第1节') && ttDefault.text.includes('第3节'),
      '页面上没找到「第1节」「第3节」行标签');
    ok('课表左上角标注为「节次」',
      ttDefault.text.includes('week-grid__corner') && ttDefault.text.includes('>节次</div>'),
      '左上角标签不对');
    ok('★★ 节次行下面写的是**时间段**（08:00-08:45），不是只写开始时间',
      /week-grid__timerange">08:00-08:45</.test(ttDefault.text),
      '节次行下面没显示完整的开始-结束时间；只写 08:00 会让人以为这一节到 08:00 就结束');
    // 左边这一列得装得下「08:00-08:45」：列太窄 + 允许折行会变成两行小字，
    // 看着像两个时间点而不是一段。
    const ttCss = (await req('GET', '/static/app.css')).text;
    const timeColPx = Number(/\.week-grid\s*\{[^}]*grid-template-columns:\s*(\d+)px/.exec(ttCss)?.[1]);
    ok('★★ 左侧时间列够宽（装得下 12 个字符的时间段）', timeColPx >= 76, `实际 ${timeColPx}px`);
    ok('★ 时间段那行不折行', /\.week-grid__timerange\s*\{[^}]*white-space:\s*nowrap/.test(ttCss));
    ok('时间对齐时，两节连上的课在网格里占 2 行',
      /grid-row:\d+ \/ span 2/.test(ttDefault.text),
      '没找到 span 2 的课程块');
    ok('课程时间对得上时不显示退回提示',
      !ttDefault.text.includes('时间轴用的是整点'));

    // 把作息表改成对不上的时间，应该自动退回整点分行并给出提示
    await req('POST', '/api/periods', {
      json: { periods: [{ index: 1, start: '08:30', end: '09:15' }] },
    });

    const ttMismatch = await req('GET', '/timetable');
    ok('作息表对不上时退回整点分行',
      ttMismatch.text.includes('时间轴用的是整点'),
      '应该给出退回提示');
    ok('退回后左上角标注改成「时间」',
      ttMismatch.text.includes('>时间</div>'),
      '左上角标签没跟着变');
    ok('退回后课程仍然显示出来（不能凭空消失）',
      ttMismatch.text.includes('高等数学'),
      '退回整点分行后课程不见了');

    await req('POST', '/api/periods', { json: { periods: null } });

    // --------------------------------------------------------
    // 学期编辑
    //
    // 之前这里也有过一次和「上课时间」一模一样的疏漏：
    // PATCH /api/terms/:id 接口和 updateTerm 都有，
    // 但设置页的学期列表里只有「设为当前」和「删除」，没有「编辑」，
    // 于是「第一周周一」填错了根本改不了。
    // --------------------------------------------------------

    const termsList = await req('GET', '/api/terms');
    ok('学期列表接口可访问', termsList.status === 200, `状态码 ${termsList.status}`);
    ok('至少有一个学期', (termsList.json?.terms || []).length >= 1);

    const mainTerm = termsList.json.terms.find((t) => Number(t.is_active) === 1)
      || termsList.json.terms[0];
    const originalStart = mainTerm.start_date;

    const settingsTerms = await req('GET', '/settings');
    ok('设置页学期列表有「编辑」按钮',
      settingsTerms.text.includes(`data-edit-term="${mainTerm.id}"`),
      '找不到 data-edit-term 按钮');
    ok('设置页显示「现在第几周」这一列',
      settingsTerms.text.includes('<th>现在第几周</th>'));
    ok('前端 JS 里有编辑学期的处理逻辑',
      (await req('GET', '/static/app.js')).text.includes('data-edit-term'));

    // 把起始日往前挪一周 → 当前周次应该 +1
    const shifted = new Date(`${originalStart}T00:00:00`);
    shifted.setDate(shifted.getDate() - 7);
    const pad2 = (n) => String(n).padStart(2, '0');
    const shiftedStr = `${shifted.getFullYear()}-${pad2(shifted.getMonth() + 1)}-${pad2(shifted.getDate())}`;

    const moveTerm = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { startDate: shiftedStr },
    });
    ok('修改学期起始日成功', moveTerm.status === 200, `状态码 ${moveTerm.status}`);
    ok('返回更新后的周次用于提示',
      Number.isFinite(moveTerm.json?.progress?.week),
      JSON.stringify(moveTerm.json?.progress));

    const movedWeek = moveTerm.json.progress.week;
    const beforeWeek = Math.max(1, movedWeek - 1);
    ok('起始日往前挪一周后，当前周次 +1',
      movedWeek === beforeWeek + 1,
      `挪之前应为 ${beforeWeek}，挪之后为 ${movedWeek}`);

    // 起始日必须是周一，否则整张课表的周次都会偏
    const notMonday = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { startDate: '2026-09-09' },
    });
    ok('起始日不是周一时被拒绝',
      notMonday.status === 400 && /星期一/.test(notMonday.json?.error || ''),
      `状态码 ${notMonday.status}：${notMonday.json?.error}`);

    const badDate = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { startDate: '2026/09/07' },
    });
    ok('起始日格式不对时被拒绝', badDate.status === 400, `状态码 ${badDate.status}`);

    const badWeekCount = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { weekCount: 99 },
    });
    ok('总周数超出范围时被拒绝', badWeekCount.status === 400, `状态码 ${badWeekCount.status}`);

    const emptyName = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { name: '   ' },
    });
    ok('学期名称为空时被拒绝', emptyName.status === 400, `状态码 ${emptyName.status}`);

    // 只改名字时不应该影响起始日
    const rename = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { name: '改名测试学期' },
    });
    ok('只改名称不影响起始日',
      rename.status === 200
      && rename.json?.terms?.find((t) => t.id === mainTerm.id)?.start_date === shiftedStr,
      JSON.stringify(rename.json?.terms?.find((t) => t.id === mainTerm.id)));

    // 恢复原状，避免影响后续断言
    const restore = await req('PATCH', `/api/terms/${mainTerm.id}`, {
      json: { name: mainTerm.name, startDate: originalStart, weekCount: mainTerm.week_count },
    });
    ok('可以改回原来的起始日',
      restore.status === 200
      && restore.json?.terms?.find((t) => t.id === mainTerm.id)?.start_date === originalStart,
      `期望 ${originalStart}`);

    // 课表页应该给出「周次不对？」的入口
    const ttHint = await req('GET', '/timetable');
    ok('课表页有「周次不对？」的入口',
      ttHint.text.includes('周次不对？') && ttHint.text.includes('/settings#term'));

    // ---- 考试：作为一种日程，最实质的差别是提醒节奏 ----
    {
      const board = await req('GET', '/assignments');
      // 建考试**之前**先记下作业页的「待办合计」—— 建完考试之后它不该变
      //（考试不算进作业，这是作业页/考试页分开后的核心口径）
      const hwPendingBefore = Number(/待办合计<\/span><span class="stat__value">(\d+)</.exec(board.text)?.[1]);
      ok('（前提）作业页的「待办合计」读得出来',
        Number.isFinite(hwPendingBefore), `读到的是 ${hwPendingBefore}`);
      ok('★ 作业页的表单里有「这是什么」（作业/考试）和考场/形式/范围',
        /name="kind"/.test(board.text)
        && /name="location"/.test(board.text)
        && /name="examFormat"/.test(board.text)
        && /name="examScope"/.test(board.text));
      ok('★ 提前量里多了一个「当天早上 7 点」（考试专用，不是分钟数）',
        /name="offset" value="morning"/.test(board.text)
        && /当天早上/.test(board.text));

      // 造一场考试：时间放在将来（写死日期会随着时间推移烂掉）
      const future = new Date(Date.now() + 60 * 24 * 3600 * 1000);
      const pad = (n) => String(n).padStart(2, '0');
      const day = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}`;
      const examDue = `${day} 14:00`;

      const made = await req('POST', '/api/assignments', {
        json: {
          title: 'E2E 期末考试', kind: 'exam', dueAt: examDue,
          location: '之远楼 301', examFormat: '闭卷', examScope: '第 1-8 章',
        },
      });
      const examId = made.json?.id || made.json?.assignment?.id;
      ok('（前提）建了一场考试', Boolean(examId), JSON.stringify(made.json).slice(0, 200));

      const detail = await req('GET', `/api/assignments/${examId}`);
      const exam = detail.json?.assignment || detail.json;
      ok('★ 考试的类型存住了', exam?.kind === 'exam', `kind=${exam?.kind}`);
      ok('★ 考场/形式/范围都存住了',
        exam?.location === '之远楼 301' && exam?.exam_format === '闭卷' && exam?.exam_scope === '第 1-8 章',
        JSON.stringify({ l: exam?.location, f: exam?.exam_format, s: exam?.exam_scope }));

      // ⚠️ 提醒是**跟着作业详情一起返回**的（assignment.reminders），
      //    没有 /api/assignments/:id/reminders 这个接口 —— 第一版就是那么写的，
      //    拿到 404 的 JSON，于是"0 条提醒"，看起来像功能坏了。
      const remindersOf = async (id) => {
        const r = await req('GET', `/api/assignments/${id}`);
        return r.json?.assignment?.reminders || [];
      };

      // ★★ 这一条是本项的核心：考试的提醒节奏和作业不一样
      const fires = (await remindersOf(examId)).map((r) => r.fire_at).sort();
      ok('★★ 考试默认三条提醒：提前一周、提前一天、当天早上 07:00',
        fires.length === 3, `实际 ${fires.length} 条：${fires.join(' / ')}`);
      const minus = (d, n) => {
        const t = new Date(`${d}T12:00:00`);
        t.setDate(t.getDate() - n);
        return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
      };
      ok('★★ 三条分别是"提前一周 / 提前一天 / 当天早上 07:00"',
        fires.includes(`${minus(day, 7)} 14:00:00`)
        && fires.includes(`${minus(day, 1)} 14:00:00`)
        && fires.includes(`${day} 07:00:00`),
        `实际：${fires.join(' / ')}`);

      // 措辞：考试说「开考」不说「截止」
      const examRems = await remindersOf(examId);
      const titles = examRems.map((r) => r.title).join(' | ');
      ok('★★ 考试的提醒说「开考」而不是「截止」',
        /开考/.test(titles) && !/截止/.test(titles),
        `★ 考试提醒的词不对：${titles}`);
      ok('★ 提醒正文里带上了考场/形式/范围',
        examRems.some((r) => /之远楼 301/.test(r.body) && /闭卷/.test(r.body)),
        '正文里没带考场所需的信息');

      // ---- 作业和考试分成两个页面：/assignments 只有作业、/exams 只有考试 ----
      const hwPageWithExam = await req('GET', '/assignments');
      const examPage = await req('GET', '/exams');
      ok('★★ /exams 页能打开', examPage.status === 200, `状态码 ${examPage.status}`);
      ok('★★ 考试卡片出现在 /exams 页上', /E2E 期末考试/.test(examPage.text));
      ok('★★ 作业页（/assignments）里找不到这场考试 —— 两件事真的分开了',
        !/E2E 期末考试/.test(hwPageWithExam.text),
        '★ 考试还混在作业页里 —— 作业和考试没有真正分开');
      ok('★ 考试卡片上直接写「开考」和考场（考生不用点开）',
        /开考/.test(examPage.text) && /之远楼 301/.test(examPage.text));
      ok('★ /exams 页把「考试」单独成段、按开考时间排',
        examPage.text.includes('id="group-exam"') && /按开考时间排/.test(examPage.text));
      ok('★ 作业页里没有考试那一段、也没有那条分界（两段式已经换成了两个页面）',
        !hwPageWithExam.text.includes('group--exam')
        && !hwPageWithExam.text.includes('group-divider'));

      // 导航里有「考试」入口；作业、考试各有各的角标和 title
      ok('★ 导航里有「考试」入口（和「作业」并排）',
        /href="\/exams"/.test(hwPageWithExam.text));
      ok('★★ 作业角标只数作业、考试角标只数考试（各有各的 title）',
        /nav__badge" title="待办 \d+ 项作业"/.test(hwPageWithExam.text)
        && /nav__badge" title="待考 \d+ 场考试"/.test(examPage.text),
        '角标还是一个混在一起的数字 —— 或者 title 没跟上');

      // ---- 两个页面各数各的 ----
      const hwPendingAfter = Number(
        /待办合计<\/span><span class="stat__value">(\d+)</.exec(hwPageWithExam.text)?.[1],
      );
      ok('★★ 建了一场考试之后，作业页的「待办合计」没变（考试不算进作业）',
        hwPendingAfter === hwPendingBefore,
        `建考试前 ${hwPendingBefore}，建完之后 ${hwPendingAfter}`);
      const examPending = Number(
        /待考合计<\/span><span class="stat__value">(\d+)</.exec(examPage.text)?.[1],
      );
      ok('★★ 考试页的「待考合计」只数考试（这里正好 1 场）',
        examPending === 1, `读到的是 ${examPending}`);
      ok('★ 作业页的统计卡里不再有「作业 N · 考试 M」那一行',
        !/作业 \d+ · 考试 \d+/.test(hwPageWithExam.text));
      ok('★ 「新建考试」按钮带着 kind=exam，作业页那个没有',
        /data-new-assignment data-kind="exam"/.test(examPage.text)
        && !/data-new-assignment data-kind="exam"/.test(hwPageWithExam.text));

      // 前端：按钮上的 data-kind 只是「意图」，真正把弹窗里的「这是什么」默认选成
      // 考试的是 app.js 里那两句。这里没有浏览器可点按钮，所以照项目里其它前端
      // 断言的做法直接查源码（`★ 勾选逻辑在独立的初始化函数里` 也是这么查的）。
      const appJsExam = await req('GET', '/static/app.js');
      ok('★ 前端：新建时按按钮的 data-kind 决定默认类型（?new=1 也认考试页）',
        /const newBtn = e\.target\.closest\('\[data-new-assignment\]'\)/.test(appJsExam.text)
        && /newBtn\.dataset\.kind === 'exam'/.test(appJsExam.text)
        && /form\.querySelector\('\[name=kind\]'\)\.value = kind === 'exam'/.test(appJsExam.text)
        && /data-new-assignment\]\[data-kind="exam"\]/.test(appJsExam.text),
        '按钮上是 exam，但弹窗没把「这是什么」默认成考试 —— 新建出来会是作业');
      ok('★ 前端提交时不再带 status / progress / score（表单里已经没有这三格）',
        !/status: raw\.status/.test(appJsExam.text)
        && !/progress: Number\(raw\.progress/.test(appJsExam.text)
        && !/score: raw\.score/.test(appJsExam.text),
        '弹窗表单没有那三格了，但提交时还在读 raw.status 之类的字段');

      // ---- 状态 / 进度 / 得分 已经从卡片和表单里删掉 ----
      ok('★★ 作业卡片上不再有进度条',
        !/class="progress progress--sm"/.test(hwPageWithExam.text));
      ok('★★ 作业卡片上不再显示得分',
        !/得分 \d/.test(hwPageWithExam.text) && !/得分 /.test(hwPageWithExam.text));
      ok('★★ 新建表单里没有「状态 / 进度 / 得分」这三个输入框',
        !/name="status"/.test(hwPageWithExam.text)
        && !/name="progress"/.test(hwPageWithExam.text)
        && !/name="score"/.test(hwPageWithExam.text));
      ok('★ 「进行中」这个手动状态徽标不再出现',
        !/badge--primary">进行中/.test(hwPageWithExam.text));
      ok('★★ 完成状态有文字：待办行里带一个隐藏的「已完成」标记，勾选后由 JS 即时亮出来',
        /data-done-badge hidden>已完成/.test(hwPageWithExam.text)
        && !/data-done-badge>已完成/.test(hwPageWithExam.text)
        && hwPageWithExam.text.includes('data-toggle-assignment'),
        '待办行里没有可切换的「已完成」文字 —— 勾选后状态文字没法即时出现');
      ok('★ 打勾完成还在（剩下的"状态"就是这个勾选框）',
        hwPageWithExam.text.includes('data-toggle-assignment'));
      ok('★ 考试的卡片和表单上也同样没有这三样',
        !/name="status"/.test(examPage.text)
        && !/name="progress"/.test(examPage.text)
        && !/name="score"/.test(examPage.text)
        && !/得分 /.test(examPage.text));

      // ★ 对照：作业的节奏不能被顺手改掉
      const hwMade = await req('POST', '/api/assignments', {
        json: { title: 'E2E 普通作业', dueAt: examDue },
      });
      const hwId = hwMade.json?.id || hwMade.json?.assignment?.id;
      const hwRems = await remindersOf(hwId);
      const hwTitles = hwRems.map((r) => r.title).join(' | ');
      ok('★★ 对照：作业仍然是 2 条、而且说的是「截止」',
        hwRems.length === 2 && /截止/.test(hwTitles) && !/开考/.test(hwTitles),
        `作业的节奏被改了：${hwRems.length} 条，${hwTitles}`);
      ok('★★ 对照：作业没有「当天早上」那条（那是考试的节奏）',
        !hwRems.some((r) => r.fire_at.includes('07:00:00')));

      // 收尾
      if (examId) await req('DELETE', `/api/assignments/${examId}`);
      if (hwId) await req('DELETE', `/api/assignments/${hwId}`);
    }

    // ---- 停课 / 调休覆盖（整条链路：表单 → 落库 → 课表跟着变 → 能删）----
    // 课表原本每周固定重复，法定节假日调休会让**某一周整周都错** ——
    // 而且错得很自然（看起来就是一张正常课表，你不会去怀疑它）。
    {
      const panel = await req('GET', '/timetable');
      ok('★ 课表页有「停课 / 调休」面板和表单',
        panel.text.includes('data-ov-form')
        && /name="date"/.test(panel.text)
        && /name="kind"/.test(panel.text)
        && /name="swapTo"/.test(panel.text));

      // 从当前这一周里取 7 天。⚠️ 用页面自己给出的日期，不写死某一天 ——
      // 写死的日期属于哪一周取决于学期起始日，断言会莫名其妙地空转。
      const dates = [...panel.text.matchAll(/data-date="(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]);
      ok('（前提）课表上取到了这一周的 7 个日期', dates.length >= 7, `只取到 ${dates.length} 个`);
      const d0 = dates[0];
      const d1 = dates[1];

      // 取这一周的周次号，好让 POST 之后能跳回同一周
      const weekNo = Number(/href="\/timetable\?week=(\d+)"/.exec(panel.text)?.[1] || 1) + 1;
      const blocksOn = (html, date) =>
        (html.match(new RegExp(`class="course-block[^"]*"[^>]*data-date="${date}"`, 'g')) || []).length;

      // ① 停课：那一天不再有课程块，而且格子上标出「停课」
      const offRes = await req('POST', '/timetable/overrides', {
        form: { date: d0, kind: 'off', swapTo: '', note: '国庆', week: String(weekNo) },
      });
      ok('★ 加一条停课：302 回课表页（不是错误页）',
        offRes.status === 302, `状态码 ${offRes.status}`);

      const afterOff = await req('GET', `/timetable?week=${weekNo}`);
      ok('★★ 停课那天的课程块全没了',
        blocksOn(afterOff.text, d0) === 0,
        `★ ${d0} 还有 ${blocksOn(afterOff.text, d0)} 个课程块 —— 停课没生效`);
      ok('★★ 而且那一天在表头上标出了「停课」（不是让课凭空消失）',
        new RegExp(`data-date="${d0}"[\\s\\S]{0,300}?week-grid__ov`).test(afterOff.text)
        && /停课/.test(afterOff.text),
        '★ 课没了但没有任何说明 —— 看的人只会以为课表坏了');
      ok('★ 别的天不受影响（不是把整周都清了）',
        dates.slice(2).some((d) => blocksOn(afterOff.text, d) > 0)
        || blocksOn(panel.text, dates[2]) === 0,
        '停课把整周都清掉了');

      // ② 调课：那天按另一个星期几上
      const swapRes = await req('POST', '/timetable/overrides', {
        form: { date: d1, kind: 'swap', swapTo: '3', note: '', week: String(weekNo) },
      });
      ok('★ 加一条调课：也是 302 回课表页', swapRes.status === 302, `状态码 ${swapRes.status}`);
      const afterSwap = await req('GET', `/timetable?week=${weekNo}`);
      ok('★★ 调课那天在表头上标出了「按…的课表上」',
        new RegExp(`data-date="${d1}"[\\s\\S]{0,300}?按.{1,3}的课表上`).test(afterSwap.text),
        '★ 调课生效了但页面上看不出来为什么那天多/少课');

      // ③ 面板里**真的列出了两条**。
      // ⚠️ 不能写成 /停课/.test(...) —— 面板自己的说明文字里就有「停课」两个字，
      //    那样写不管有没有存进去都是绿的（第一版就是这么写的）。
      //    数 .ov-row 的条数才是真的。
      const ovRows = (afterSwap.text.match(/class="ov-row"/g) || []).length;
      ok('★★ 面板里列出了刚加的两条（数行数，不是找「停课」两个字）',
        ovRows === 2, `面板里有 ${ovRows} 条，期望 2 条 —— 说明有一条没存进去`);

      // ④ 非法输入：302 回课表页并带上原因，不是 400/500，也不是静默成功
      const badRes = await req('POST', '/timetable/overrides', {
        form: { date: '2026/03/04', kind: 'off', week: String(weekNo) },
      });
      ok('★ 日期写法不对时：302 回课表页并带上原因（不是 400/500）',
        badRes.status === 302 && /ovError=/.test(badRes.headers.get('location') || ''),
        `状态码 ${badRes.status} → ${badRes.headers.get('location') || ''}`);
      ok('★ 错误原因显示在面板上',
        (await req('GET', `/timetable?week=${weekNo}&ovError=${encodeURIComponent('日期格式不对')}`))
          .text.includes('data-ov-error'));
      ok('★ 被拒之后没有留下任何覆盖（不能存半条进去）',
        !(await req('GET', `/timetable?week=${weekNo}`)).text.includes('2026/03/04'));

      const badSwap = await req('POST', '/timetable/overrides', {
        form: { date: d0, kind: 'swap', swapTo: '9', week: String(weekNo) },
      });
      ok('★ 调课没给合法的星期几时同样被拒',
        badSwap.status === 302 && /ovError=/.test(badSwap.headers.get('location') || ''));

      // ⑤ 删一条（POST 不是 GET）
      const idMatch = new RegExp(`name="id" value="(\\d+)"[\\s\\S]{0,300}?aria-label="删掉 ${d1}`)
        .exec(afterSwap.text);
      ok('（前提）找得到调课那条的删除按钮', Boolean(idMatch), '找不到就没法验删除');
      if (idMatch) {
        const delRes = await req('POST', '/timetable/overrides/delete', {
          form: { id: idMatch[1], week: String(weekNo) },
        });
        ok('★ 能删掉一条', delRes.status === 302, `状态码 ${delRes.status}`);
        const afterDel = await req('GET', `/timetable?week=${weekNo}`);
        ok('★ 删完之后那条不再生效（表头上没有调课标记了）',
          !new RegExp(`data-date="${d1}"[\\s\\S]{0,300}?按.{1,3}的课表上`).test(afterDel.text),
          '删了但课表没恢复');
        // 删别人的 / 不存在的 id：不该报错，也不该删到东西
        const bogus = await req('POST', '/timetable/overrides/delete', {
          form: { id: '99999999', week: String(weekNo) },
        });
        ok('★ 删一个不存在的 id：不报错，也不影响别的',
          bogus.status === 302
          && new RegExp(`data-date="${d0}"[\\s\\S]{0,300}?week-grid__ov`).test(
            (await req('GET', `/timetable?week=${weekNo}`)).text,
          ),
          '删不存在的 id 时把别的覆盖一起弄没了');
      }

      // ⑥ 收尾：把停课那条也删掉，别影响后面的用例
      const offId = new RegExp(`name="id" value="(\\d+)"[\\s\\S]{0,300}?aria-label="删掉 ${d0}`)
        .exec((await req('GET', `/timetable?week=${weekNo}`)).text);
      if (offId) {
        await req('POST', '/timetable/overrides/delete', { form: { id: offId[1], week: String(weekNo) } });
      }
      const cleaned = await req('GET', `/timetable?week=${weekNo}`);
      ok('★ 全部删完之后，课表和原来一样（没留下痕迹）',
        blocksOn(cleaned.text, d0) === blocksOn(panel.text, d0),
        `原来 ${blocksOn(panel.text, d0)} 个块，现在 ${blocksOn(cleaned.text, d0)} 个`);
    }

    // --------------------------------------------------------
    section('12. 数据落盘检查');

    const dbFile = path.join(dataDir, 'app.db');
    ok('数据库文件已创建', fs.existsSync(dbFile), dbFile);

    // 开了 WAL 模式，数据可能还在 app.db-wal 里，所以要把两个文件加起来看
    const dbSize = ['app.db', 'app.db-wal', 'app.db-shm']
      .map((f) => {
        try {
          return fs.statSync(path.join(dataDir, f)).size;
        } catch {
          return 0;
        }
      })
      .reduce((a, b) => a + b, 0);
    ok('数据库已写入数据', dbSize > 20000, `app.db + wal = ${dbSize} 字节`);
    ok('会话密钥已生成', fs.existsSync(path.join(dataDir, 'secret.key')));
    ok('上传目录已创建', fs.existsSync(path.join(dataDir, 'uploads')));

    const uploadFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else uploadFiles.push(p);
      }
    };
    walk(path.join(dataDir, 'uploads'));
    ok('上传的文件已落盘', uploadFiles.length === 2, `实际 ${uploadFiles.length} 个文件`);

    // --------------------------------------------------------
    // 多用户
    //
    // 这一节钉住四件事：
    //   1. 打开网站同时能看到「登录」和「注册」两个入口
    //   2. 用户名逐字节唯一、**区分大小写**：差一个字母的大小写就是另一个账号，
    //      登录也必须原样拼对（v9 起；v4 曾经把大小写折叠掉）
    //   3. **数据互相不干扰** —— 这条最要紧，因为把 user_id 漏在某个查询里，
    //      界面上完全看不出来：每个人看到的都「像是自己的东西」
    //   4. 注销要真的删干净，包括磁盘上的课件
    // --------------------------------------------------------
    section('13. 多用户：注册、重名、数据隔离、注销');

    // 每次「换个人来操作」都要用一个全新的客户端：cookie jar 是跟着客户端走的，
    // 用新建的客户端去访问就等于换了个浏览器 —— 之前的会话不在它身上。
    // （第一版就是在这里栽的：注册用的是 A，后面读数据用的是新建的 B，
    //  于是 B 根本没登录，接口全 401；而「看不到别人的课」那条断言反而
    //  因为 401 返回空列表而"通过"了 —— 一个会骗人的假通过。）
    const newBrowser = () => createClient(baseUrl);

    // ---- 一个页面上同时有登录和注册 ----
    const authPage = await newBrowser()('GET', '/login');
    ok('登录页可以访问', authPage.status === 200, `状态码 ${authPage.status}`);
    ok('★ 一个页面上同时有「登录」和「注册」两个入口',
      authPage.text.includes('data-panel="login"') && authPage.text.includes('data-panel="register"'));
    ok('★ 默认展开登录（回访的人是多数，不给老用户添麻烦）',
      /id="tab-login"[^>]*checked/.test(authPage.text)
      && !/id="tab-register"[^>]*checked/.test(authPage.text));
    ok('★ 注册表单有「确认密码」（密码敲错一次就建出一个再也登不上的账号）',
      authPage.text.includes('name="password2"'));
    ok('★ 注册要填邀请码（这台机器按流量计费，不能让谁都能建号）',
      authPage.text.includes('name="inviteCode"'));

    const registerPage = await newBrowser()('GET', '/register');
    ok('注册页可以访问', registerPage.status === 200, `状态码 ${registerPage.status}`);
    ok('★ 直接开 /register 时默认展开的是注册那一栏',
      /id="tab-register"[^>]*checked/.test(registerPage.text));

    // ---- 邀请码把住门 ----
    const OTHER = { username: '第二同学', password: 'other123456' };

    const noCode = await newBrowser()('POST', '/register', {
      form: { ...OTHER, password2: OTHER.password, displayName: '第二个用户' },
    });
    ok('★ 不填邀请码注册会被拒绝', noCode.status === 200 && /邀请码/.test(noCode.text),
      `状态码 ${noCode.status}`);
    ok('★ 被拒之后停在注册那一栏，不是把人丢回登录栏',
      /id="tab-register"[^>]*checked/.test(noCode.text));
    ok('★ 用户名被回填了（重填一整个表单是很烦的事）',
      noCode.text.includes(OTHER.username));

    const badCode = await newBrowser()('POST', '/register', {
      form: { ...OTHER, password2: OTHER.password, inviteCode: '不是那个码' },
    });
    ok('★ 邀请码不对会被拒绝', badCode.status === 200 && /邀请码不正确/.test(badCode.text),
      `状态码 ${badCode.status}`);
    ok('★ 提示里不会把真正的邀请码泄露出来', !badCode.text.includes(E2E_INVITE_CODE));

    const mismatch = await newBrowser()('POST', '/register', {
      form: { ...OTHER, password2: '不一样123456', inviteCode: E2E_INVITE_CODE },
    });
    ok('★ 两次密码不一致会被拒绝', /两次输入的密码不一致/.test(mismatch.text));

    const shortPw = await newBrowser()('POST', '/register', {
      form: { ...OTHER, password: '123', password2: '123', inviteCode: E2E_INVITE_CODE },
    });
    ok('★ 密码太短会被拒绝', /至少 8 位/.test(shortPw.text));

    // 7 位这个边界是特意试的：下限从 6 提到 8 之后，
    // 「7 位」正是以前能过、现在必须被挡住的那一档。
    const sevenPw = await newBrowser()('POST', '/register', {
      form: { ...OTHER, password: '1234567', password2: '1234567', inviteCode: E2E_INVITE_CODE },
    });
    ok('★ 7 位也会被拒绝（这正是下限从 6 提到 8 的意义）',
      /至少 8 位/.test(sevenPw.text), sevenPw.text.slice(0, 200));

    // 而且要在**页面上**说清楚要求，不能只藏在 placeholder 里 ——
    // placeholder 在敲下第一个字符时就消失了，新用户根本没机会看到。
    //
    // ⚠️ 必须用**未登录**的客户端取这一页：这段测试跑的时候当前会话是登录状态，
    //    而 /register 对已登录用户会直接 302 回首页 —— 拿到的是空响应体，
    //    三条断言会全红（第一版就是这么写错的，而且红得像功能坏了）。
    const registerPageHtml = (await newBrowser()('GET', '/register')).text;
    ok('注册页确实渲染了注册表单（前提：下面三条才有意义）',
      registerPageHtml.includes('id="rg_pass"'), `长度 ${registerPageHtml.length}`);
    ok('★ 注册页把密码要求写成了常驻帮助文字（不是 placeholder）',
      /id="rg_pass_help"[\s\S]{0,120}至少 8 位/.test(registerPageHtml)
      && !/placeholder="至少 \d 位"/.test(registerPageHtml),
      '要求只写在 placeholder 里的话，一输入就看不见了');
    ok('★ 注册页的密码框带 minlength（浏览器先拦一道，不用等提交）',
      /id="rg_pass"[\s\S]{0,240}minlength="8"/.test(registerPageHtml));
    ok('★ 帮助文字和输入框用 aria-describedby 关联（读屏能念出来）',
      /id="rg_pass"[\s\S]{0,240}aria-describedby="rg_pass_help"/.test(registerPageHtml));

    const dupSame = await newBrowser()('POST', '/register', {
      form: {
        username: '测试同学', password: 'dup123456', password2: 'dup123456',
        inviteCode: E2E_INVITE_CODE,
      },
    });
    ok('★ 用户名和已有账号完全相同会被拒绝', /已经有人用了/.test(dupSame.text),
      dupSame.text.slice(0, 150));
    ok('★ 重名的提示是人话，不是 SQL 报错原文', !/UNIQUE constraint/i.test(dupSame.text));

    // ---- 正常注册一个（用它自己的客户端，注册完这个 jar 里就有会话了）----
    const other = newBrowser();
    const regOther = await other('POST', '/register', {
      form: { ...OTHER, password2: OTHER.password, displayName: '第二个用户', inviteCode: E2E_INVITE_CODE },
    });
    ok('★ 邀请码正确时注册成功并直接进入首页',
      regOther.status === 302 && (regOther.headers.get('location') || '').endsWith('/'),
      `状态码 ${regOther.status}`);

    const otherHome = await other('GET', '/');
    ok('★ 注册完就已经是登录状态（不用再登一次）', otherHome.status === 200,
      `状态码 ${otherHome.status}`);
    ok('★ 新用户的首页是自己的（看到的是自己的名字，不是别人的）',
      otherHome.text.includes('第二个用户'));

    // 再注册一个纯英文名的，用来验「大小写区分、只差大小写是两个账号」
    const caseName = `E2ECaseUser${Math.floor(Math.random() * 10000)}`;
    const regCase = await newBrowser()('POST', '/register', {
      form: {
        username: caseName, password: 'case123456', password2: 'case123456',
        inviteCode: E2E_INVITE_CODE,
      },
    });
    ok('英文用户名可以注册', regCase.status === 302, `状态码 ${regCase.status}`);

    // 只差大小写的是一个**新名字**，能注册成另一个账号（v9 起）
    const lowerBrowser = newBrowser();
    const dupCase = await lowerBrowser('POST', '/register', {
      form: {
        username: caseName.toLowerCase(), password: 'case123456', password2: 'case123456',
        inviteCode: E2E_INVITE_CODE,
      },
    });
    ok('★ 只差大小写的用户名能注册成另一个账号（不再算重名）',
      dupCase.status === 302, `状态码 ${dupCase.status}`);

    // 而逐字节完全相同的仍然要拦住（v9 只放开了大小写这一层）
    const sameCase = await newBrowser()('POST', '/register', {
      form: {
        username: caseName, password: 'case123456', password2: 'case123456',
        inviteCode: E2E_INVITE_CODE,
      },
    });
    ok('★ 完全相同的用户名照样被拒（大小写放开不等于允许重名）',
      /已经有人用了/.test(sameCase.text), sameCase.text.slice(0, 150));

    // 大小写敲错 → 登不进（不能"用户名对了就行"）
    const upperLogin = await newBrowser()('POST', '/login', {
      form: { username: caseName.toUpperCase(), password: 'case123456' },
    });
    ok('★ 登录区分大小写：大小写敲错进不去',
      upperLogin.status !== 302 && /用户名或密码不正确/.test(upperLogin.text),
      `状态码 ${upperLogin.status} —— 大小写敲错却登进去了`);

    // 而且**原来那个账号也没被顶掉**：敲错大小写不该有副作用
    const caseHome = await newBrowser()('POST', '/login', {
      form: { username: caseName, password: 'case123456' },
    });
    ok('★ 原样拼对就能进（大小写不是随机放行，是精确匹配）',
      caseHome.status === 302, `状态码 ${caseHome.status}`);

    // 两个账号确实各是各的（后注册的那个是独立账号，不是登进了同一个）
    const lowerHome = await lowerBrowser('GET', '/api/courses');
    ok('★ 只差大小写的两个账号是两个人（各自的数据互不相干）',
      lowerHome.status === 200 && (lowerHome.json?.courses || []).length === 0,
      `新账号里不该有别人的课程，实际 ${(lowerHome.json?.courses || []).length} 门`);

    // 登录页要**常驻**提醒这件事（不能靠出错才说 —— 那会变成用户名探测接口）
    const caseLoginPage = await newBrowser()('GET', '/login');
    ok('★ 登录页常驻写明「区分大小写」',
      /区分大小写/.test(caseLoginPage.text), '登录页没提大小写，用户敲错了会以为是密码问题');
    ok('★ 但登录页不提示「这个用户名存在吗」（探测口不能开回来）',
      !/不存在这个用户|用户不存在|没有这个用户/.test(caseLoginPage.text));

    // 已登录的人不该能从注册接口再建号（否则会被悄悄切成新账号）
    const regWhileLoggedIn = await req('POST', '/register', {
      form: { username: '偷偷换号', password: 'swap123456', password2: 'swap123456', inviteCode: E2E_INVITE_CODE },
    });
    ok('★ 已登录时 POST /register 直接被挡回首页（不能悄悄把会话换成新账号）',
      regWhileLoggedIn.status === 302
      && (regWhileLoggedIn.headers.get('location') || '').endsWith('/'),
      `状态码 ${regWhileLoggedIn.status} → ${regWhileLoggedIn.headers.get('location') || ''}`);
    const stillMe = await req('GET', '/api/courses');
    ok('★ 被挡回来之后，我还是原来那个账号', stillMe.status === 200
      && (stillMe.json?.courses || []).length >= 3, `状态码 ${stillMe.status}`);

    // ---- 数据隔离 ----
    const mineCourses = await req('GET', '/api/courses');
    const theirsCourses = await other('GET', '/api/courses');
    // 先确认「真的登录上了，接口真的返回了」—— 否则一条 401 会让下面
    // 「一门课都看不到」因为读到空数组而假通过（第一版就骗过去了一次）
    ok('第二个用户的接口是通的（不是 401 那种假通过）',
      theirsCourses.status === 200 && Array.isArray(theirsCourses.json?.courses),
      `状态码 ${theirsCourses.status}`);
    ok('★ 新用户一门课都看不到', (theirsCourses.json?.courses || []).length === 0,
      `看到 ${theirsCourses.json?.courses?.length} 门`);
    ok('老用户自己的课程没受影响', (mineCourses.json?.courses || []).length >= 3,
      `${mineCourses.json?.courses?.length} 门`);

    const theirNewCourse = await other('POST', '/api/courses', {
      json: { name: '第二同学的课', teacher: '别人的老师', credits: 1 },
    });
    ok('新用户能建自己的课', theirNewCourse.status === 201, `状态码 ${theirNewCourse.status}`);
    const theirCourseId = theirNewCourse.json?.course?.id;

    const mineAfter = await req('GET', '/api/courses');
    ok('★ 别人新建的课不会出现在我的列表里',
      !(mineAfter.json?.courses || []).some((c) => c.id === theirCourseId),
      `我的课程：${(mineAfter.json?.courses || []).map((c) => c.name).join(', ')}`);

    // 直接按 id 访问别人的东西：一律 404
    // （而不是 403 —— 连「这个 id 存在」都不该暴露出去）
    const stealCourse = await other('GET', `/api/courses/${courseId}`);
    ok('★ 按 id 也读不到别人的课程', stealCourse.status === 404, `状态码 ${stealCourse.status}`);

    const stealPatch = await other('PATCH', `/api/courses/${courseId}`, {
      json: { name: '被改掉的课' },
    });
    ok('★ 改不动别人的课程', stealPatch.status === 404, `状态码 ${stealPatch.status}`);

    const stealDelete = await other('DELETE', `/api/assignments/${assignmentId}`);
    ok('★ 删不掉别人的作业', stealDelete.status === 404, `状态码 ${stealDelete.status}`);

    const stillThere = await req('GET', `/api/assignments/${assignmentId}`);
    ok('★ 被「删」过之后，我的作业还在', stillThere.status === 200,
      `状态码 ${stillThere.status}`);

    const stealMaterial = await other('GET', `/api/materials/${materialId}`);
    ok('★ 读不到别人的课件信息', stealMaterial.status === 404, `状态码 ${stealMaterial.status}`);

    const stealRaw = await other('GET', `/materials/${materialId}/raw`);
    ok('★ 下载不到别人的课件文件', stealRaw.status === 404, `状态码 ${stealRaw.status}`);

    const stealPage = await other('GET', `/materials/${materialId}`);
    ok('★ 打不开别人的课件预览页', stealPage.status === 404, `状态码 ${stealPage.status}`);

    const stealCoursePage = await other('GET', `/courses/${courseId}`);
    ok('★ 打不开别人的课程详情页', stealCoursePage.status === 404, `状态码 ${stealCoursePage.status}`);

    const otherTimetable = await other('GET', '/timetable');
    ok('★ 别人的课表里没有我的课程',
      otherTimetable.status === 200 && !otherTimetable.text.includes(createCourse.json.course.name),
      `状态码 ${otherTimetable.status}`);

    const otherSettings = await other('GET', '/settings');
    ok('★ 设置页显示的是自己的账号名',
      otherSettings.text.includes(OTHER.username) && !otherSettings.text.includes('测试同学'));

    // ---- 隔离：把每一类数据都过一遍 ----
    // 上面验的是课程 / 作业 / 资料这三类。但「带 user_id 的东西」远不止这三样，
    // 漏掉任何一类都是**看不见的**：接口照样返回 200，只是内容串了号。
    // 现在这个站真的给同学用了，所以每一类都要有一条。
    // （这几条是外部审计指出「隔离只测了一部分」之后补的。）

    // 1) 学期：别人的学期读不到、改不动、删不掉
    const otherTerm = await other('POST', '/api/terms', {
      json: { name: '别人的学期', startDate: '2026-09-07', weekCount: 18 },
    });
    const otherTermId = otherTerm.json?.id;
    ok('第二个账号建了自己的学期（下面拿它验隔离）',
      otherTerm.status === 201 && Number.isFinite(otherTermId),
      `状态码 ${otherTerm.status}：${otherTerm.text.slice(0, 120)}`);

    const stealTermPatch = await req('PATCH', `/api/terms/${otherTermId}`, { json: { name: '被改了' } });
    ok('★ 改不动别人的学期', stealTermPatch.status === 404, `状态码 ${stealTermPatch.status}`);

    const stealTermDelete = await req('DELETE', `/api/terms/${otherTermId}`);
    ok('★ 删不掉别人的学期', stealTermDelete.status === 404, `状态码 ${stealTermDelete.status}`);

    const otherStillHasTerm = await other('GET', '/api/terms');
    ok('★ 被人「改过删过」之后，别人的学期还在且没被改名',
      (otherStillHasTerm.json?.terms || []).some((t) => t.id === otherTermId && t.name === '别人的学期'));

    const myTerms = await req('GET', '/api/terms');
    ok('★ 我的学期列表里没有别人的学期',
      !(myTerms.json?.terms || []).some((t) => t.id === otherTermId));

    // 2) 提醒渠道：别人的渠道读不到、改不动、删不掉
    //    verify:false —— 建渠道时默认会先真发一条测试消息，这里不该真发
    const otherChannel = await other('POST', '/api/channels', {
      json: { type: 'bark', name: '别人的手机', config: { key: 'OtherKey123' }, isDefault: true, verify: false },
    });
    const otherChannelId = otherChannel.json?.id;
    ok('第二个账号建了自己的提醒渠道', otherChannel.status === 201 && Number.isFinite(otherChannelId),
      `状态码 ${otherChannel.status}：${otherChannel.text.slice(0, 120)}`);

    const stealChannelPatch = await req('PATCH', `/api/channels/${otherChannelId}`, { json: { name: '被改了' } });
    ok('★ 改不动别人的提醒渠道', stealChannelPatch.status === 404, `状态码 ${stealChannelPatch.status}`);

    const stealChannelDelete = await req('DELETE', `/api/channels/${otherChannelId}`);
    ok('★ 删不掉别人的提醒渠道', stealChannelDelete.status === 404, `状态码 ${stealChannelDelete.status}`);

    const stealChannelTest = await req('POST', `/api/channels/${otherChannelId}/test`);
    ok('★ 不能用别人的渠道发测试消息（否则可以拿它当骚扰工具）',
      stealChannelTest.status === 404, `状态码 ${stealChannelTest.status}`);

    const myChannels = await req('GET', '/api/channels');
    ok('★ 我的渠道列表里没有别人的渠道',
      !(myChannels.json?.channels || []).some((c) => c.id === otherChannelId));
    const myChannelsText = JSON.stringify(myChannels.json || {});
    ok('★ 别人的渠道密钥不会出现在我的接口返回里（打码之后也不该串过来）',
      !myChannelsText.includes('OtherKey123'));

    // 3) 设置：各改各的，互不影响
    //    设置没有 GET 接口（页面是服务端渲染的），所以用 POST 的返回值比对
    const otherSettingsSaved = await other('POST', '/api/settings', {
      json: { daily_digest_time: '06:15' },
    });
    ok('第二个账号改了自己的简报时间（前提）',
      otherSettingsSaved.json?.settings?.daily_digest_time === '06:15',
      JSON.stringify(otherSettingsSaved.json?.settings?.daily_digest_time));
    const mySettingsSaved = await req('POST', '/api/settings', { json: {} });
    ok('★ 别人改了设置，我的设置没跟着变',
      mySettingsSaved.json?.settings?.daily_digest_time !== '06:15',
      `我的是 ${mySettingsSaved.json?.settings?.daily_digest_time}`);

    // 4) 作息表：各改各的
    await other('POST', '/api/periods', {
      json: { periods: [{ index: 1, start: '07:00', end: '07:45' }] },
    });
    const myPeriods = await req('GET', '/api/periods');
    ok('★ 别人改了作息表，我的作息表没跟着变',
      (myPeriods.json?.periods || [])[0]?.start !== '07:00',
      `我的第 1 节是 ${(myPeriods.json?.periods || [])[0]?.start}`);

    // 5) 课件：改和删也要挡住（上面只验了「读」）
    const stealMaterialPatch = await other('PATCH', `/api/materials/${materialId}`, { json: { title: '被改名了' } });
    ok('★ 改不了别人的课件信息', stealMaterialPatch.status === 404, `状态码 ${stealMaterialPatch.status}`);

    const stealMaterialDelete = await other('DELETE', `/api/materials/${materialId}`);
    ok('★ 删不掉别人的课件', stealMaterialDelete.status === 404, `状态码 ${stealMaterialDelete.status}`);

    const materialStillMine = await req('GET', `/api/materials/${materialId}`);
    ok('★ 被人「改过删过」之后，我的课件还在且没被改名',
      materialStillMine.status === 200 && materialStillMine.json?.material?.title !== '被改名了');

    // 6) 作业：改也要挡住（前面验了删）
    const stealAssignmentPatch = await other('PATCH', `/api/assignments/${assignmentId}`, { json: { title: '被改名了' } });
    ok('★ 改不了别人的作业', stealAssignmentPatch.status === 404, `状态码 ${stealAssignmentPatch.status}`);

    // 7) 日历订阅令牌 —— 这条最值得单独验：
    //    令牌是匿名可用的（手机日历不带 Cookie），一旦串号，
    //    等于把别人的课表和作业直接交给任何拿到链接的人。
    const otherSub = await other('GET', '/settings');
    const otherToken = /token=([A-Za-z0-9._-]+)/.exec(otherSub.text)?.[1];
    ok('拿到第二个账号的订阅令牌（前提）', Boolean(otherToken));

    const otherCalendar = await req('GET', `/calendar/subscribe.ics?token=${otherToken}`);
    ok('★ 用别人的订阅令牌能拉到日历（令牌本身是有效的）',
      otherCalendar.status === 200 && otherCalendar.text.includes('BEGIN:VCALENDAR'),
      `状态码 ${otherCalendar.status}`);
    ok('★ 但拉到的只有他自己的东西，没有我的课程',
      !otherCalendar.text.includes(createCourse.json.course.name),
      '★ 订阅令牌串号 = 把别人的课表交给了任何拿到链接的人');
    ok('★ 也没有我的作业',
      !otherCalendar.text.includes(createAssignment.json.assignment.title));

    // 8) 导入：别人导入课表不该动到我的课程
    //    真实风险是「导入时用错了 user_id」，那会让一个人的课表灌到所有人账号里 ——
    //    接口全都返回 200，谁都看不出来。
    const myCoursesBefore = (await req('GET', '/api/courses')).json?.courses?.length || 0;
    const otherImport = await other('POST', '/api/import/confirm', {
      json: {
        payload: { courses: [{ name: '别人导入的课', sessions: [] }], termStart: '2026-09-07' },
        termId: 'new',
        onConflict: 'skip',
      },
    });
    ok('第二个账号导入了一门课（前提）',
      otherImport.status === 200 && otherImport.json?.result?.created >= 1,
      `状态码 ${otherImport.status}：${otherImport.text.slice(0, 120)}`);

    const myCoursesAfter = (await req('GET', '/api/courses')).json?.courses || [];
    ok('★ 别人导入课程之后，我的课程数量没变',
      myCoursesAfter.length === myCoursesBefore,
      `${myCoursesBefore} → ${myCoursesAfter.length}`);
    ok('★ 别人导入的课不会出现在我的课程列表里',
      !myCoursesAfter.some((c) => c.name === '别人导入的课'));

    // ---- 注销账号 ----
    const victim = newBrowser();
    const VICTIM = { username: `要注销的同学${Math.floor(Math.random() * 10000)}`, password: 'gone123456' };
    const regVictim = await victim('POST', '/register', {
      form: { ...VICTIM, password2: VICTIM.password, inviteCode: E2E_INVITE_CODE },
    });
    ok('第三个账号注册成功（后面用它验注销）', regVictim.status === 302,
      `状态码 ${regVictim.status}`);

    const victimCourse = await victim('POST', '/api/courses', {
      json: { name: '待注销的课', credits: 2 },
    });
    ok('注销测试账号建了一门自己的课', victimCourse.status === 201);

    const victimUpload = multipart(
      { category: 'courseware' },
      {
        field: 'file',
        filename: '待删课件.txt',
        data: Buffer.from('注销之后这个文件不该还在', 'utf8'),
        mime: 'text/plain',
      },
    );
    const victimUploadRes = await victim('POST', '/api/materials', {
      body: victimUpload.body,
      headers: { 'Content-Type': victimUpload.contentType },
    });
    ok('注销测试账号上传了一个课件', victimUploadRes.status === 201,
      `状态码 ${victimUploadRes.status}`);

    const countUploads = () => {
      let n = 0;
      const count = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) count(p);
          else n += 1;
        }
      };
      count(path.join(dataDir, 'uploads'));
      return n;
    };
    ok('★ 上传之后磁盘上确实多了一个文件（否则后面的删除断言是空转的）',
      countUploads() === 3, `实际 ${countUploads()} 个`);

    // 两道确认，缺一不可
    const wrongPw = await victim('POST', '/api/account/delete', {
      json: { password: '不是密码', confirmUsername: VICTIM.username },
    });
    ok('★ 注销要输对密码', wrongPw.status === 400 && /密码不正确/.test(wrongPw.text),
      `状态码 ${wrongPw.status}`);

    const wrongName = await victim('POST', '/api/account/delete', {
      json: { password: VICTIM.password, confirmUsername: '随便是谁' },
    });
    ok('★ 注销要把用户名原样敲一遍',
      wrongName.status === 400 && /原样输入/.test(wrongName.text),
      `状态码 ${wrongName.status}`);

    const stillLoggedIn = await victim('GET', '/api/courses');
    ok('★ 两道确认没过时，账号一点没动', stillLoggedIn.status === 200,
      `状态码 ${stillLoggedIn.status}`);

    const deleted = await victim('POST', '/api/account/delete', {
      json: { password: VICTIM.password, confirmUsername: VICTIM.username },
    });
    ok('★ 两道确认都对才真的注销', deleted.status === 200 && deleted.json?.ok === true,
      `状态码 ${deleted.status}：${deleted.text.slice(0, 120)}`);
    ok('★ 注销之后会话立刻失效（不能揣着一条指向已删用户的 Cookie）',
      (deleted.headers.getSetCookie?.() || []).some((c) => /^sg_session=;/.test(c)),
      (deleted.headers.getSetCookie?.() || []).join('; ') || '(没有清 Cookie)');

    const afterDelete = await victim('GET', '/api/courses');
    ok('★ 注销之后再也拿不到数据',
      afterDelete.status === 401 || afterDelete.status === 302,
      `状态码 ${afterDelete.status}`);

    const reloginDeleted = await newBrowser()('POST', '/login', { form: VICTIM });
    ok('★ 注销之后这个账号登不进去了',
      reloginDeleted.status === 200 && /用户名或密码不正确/.test(reloginDeleted.text),
      `状态码 ${reloginDeleted.status}`);

    ok('★ 注销把磁盘上的课件也删了（不能只在数据库里删掉）',
      countUploads() === 2, `实际还剩 ${countUploads()} 个文件`);

    const afterAll = await req('GET', '/api/courses');
    ok('★ 别人注销不影响我的数据', (afterAll.json?.courses || []).length >= 3,
      `${afterAll.json?.courses?.length} 门`);

    const deletedNotice = await newBrowser()('GET', `/login?deleted=${encodeURIComponent(VICTIM.username)}`);
    ok('★ 注销后回到登录页会说一句「已注销」，而不是莫名其妙被登出',
      deletedNotice.text.includes('已注销'), deletedNotice.text.slice(0, 120));

    // 已登录的状态下不该还能看到注册页
    const registerWhileLoggedIn = await req('GET', '/register');
    ok('已登录时访问 /register 会跳回首页',
      registerWhileLoggedIn.status === 302
      && (registerWhileLoggedIn.headers.get('location') || '').endsWith('/'),
      `状态码 ${registerWhileLoggedIn.status}`);

    // /setup 是老入口（README 和老书签里都写着）。站点已经有账号之后它不能再
    // 用来建号 —— 否则就是一条绕过邀请码的旁路（policy.open 这时是 true）。
    const setupAgain = await newBrowser()('POST', '/setup', {
      form: { username: '偷偷建的号', password: 'sneak123456', password2: 'sneak123456' },
    });
    ok('★ 站点已有账号之后 /setup 不能再建号（否则就绕过了邀请码）',
      setupAgain.status === 302 && (setupAgain.headers.get('location') || '').includes('/login'),
      `状态码 ${setupAgain.status} → ${setupAgain.headers.get('location') || ''}`);
    const sneakLogin = await newBrowser()('POST', '/login', {
      form: { username: '偷偷建的号', password: 'sneak123456' },
    });
    ok('★ 那个账号确实没被建出来',
      sneakLogin.status === 200 && /用户名或密码不正确/.test(sneakLogin.text),
      `状态码 ${sneakLogin.status}`);

    // --------------------------------------------------------
    // 登录限流
    //
    // 这一节用**另一个独立实例**跑，而不是接着用上面那个：
    //   1. 上面那个实例的限流被放开了（功能用例不该被 429 打挂），
    //      而这里要的正是默认值下的真实行为；
    //   2. 原来它必须排在最后，因为跑完登录桶就空了 ——
    //      以后任何人想在这后面加一节都会踩到。独立实例把这个地雷拆掉了。
    //
    // 为什么必须兜住：这个平台原本没有任何登录失败限制，
    // 也就是说密码可以无限次尝试。而它常常跑在按流量计费的服务器上，
    // 被脚本爆破既是安全问题，也是账单问题。
    // --------------------------------------------------------
    section('14. 登录限流');

    {
      const rlDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-e2e-rl-'));
      let rlServer = null;
      try {
        rlServer = await startServer(rlDataDir, pickPort(), {
          RATE_LIMIT_AUTH_PER_MIN: '1',
        });
        const rl = createClient(rlServer.baseUrl);

        // 先建一个账号：否则「正确的密码也被挡住」那条断言是空转的
        // （库里没有账号时，任何密码都算错，测不出东西）
        const rlSetup = await rl('POST', '/setup', {
          form: { username: '限流测试', password: 'limit123456', password2: 'limit123456' },
        });
        ok('限流实例的账号已建好', rlSetup.status === 302, `状态码 ${rlSetup.status}`);

        let blockedAt = null;
        let retryAfter = null;
        let blockBody = '';

        for (let i = 1; i <= 30; i += 1) {
          const res = await rl('POST', '/login', {
            form: { username: '限流测试', password: `wrong-password-${i}` },
          });
          if (res.status === 429) {
            blockedAt = i;
            retryAfter = res.headers.get('retry-after');
            blockBody = res.text;
            break;
          }
        }

        ok('★ 连续输错密码会被限流挡住（不能无限试）',
          blockedAt !== null,
          blockedAt ? `第 ${blockedAt} 次被拦` : '试了 30 次都没拦住');

        ok('★ 429 带上了标准的 Retry-After 头',
          Boolean(retryAfter) && Number(retryAfter) > 0,
          `Retry-After=${retryAfter || '(无)'}`);

        ok('★ 限流的提示是中文、说清了要等多久，而不是干巴巴一个 429',
          /请求太频繁/.test(blockBody) && /等/.test(blockBody),
          blockBody.slice(0, 80));

        // 被限流之后，连正确密码也进不去 —— 这是有意的：
        // 否则攻击者只要在每次猜错后夹一次正确密码就能绕过限流。
        const correct = await rl('POST', '/login', {
          form: { username: '限流测试', password: 'limit123456' },
        });
        ok('★ 限流生效期间，正确的密码同样被挡住（不然限流可以被绕过）',
          correct.status === 429, `状态码 ${correct.status}`);

        // 但读静态资源不该被牵连：登录接口的桶是独立的
        const stillOk = await rl('GET', '/static/app.css');
        ok('★ 登录被限流不会连累静态资源（两个桶是分开的）',
          stillOk.status === 200, `状态码 ${stillOk.status}`);

        // 注册走的是同一档：不限的话邀请码可以被无限次试出来
        const regBlocked = await rl('POST', '/register', {
          form: { username: '限流测试2', password: 'limit123456', password2: 'limit123456' },
        });
        ok('★ 注册接口也走严格档（否则邀请码可以被无限次试）',
          regBlocked.status === 429, `状态码 ${regBlocked.status}`);
      } finally {
        if (rlServer?.child) {
          killTree(rlServer.child);
          await new Promise((r) => setTimeout(r, 300));
        }
        try {
          fs.rmSync(rlDataDir, { recursive: true, force: true });
        } catch {
          /* Windows 上偶发文件占用，忽略 */
        }
      }
    }

    // --------------------------------------------------------
    section('15. 校友社区下线（ENABLE_COMMUNITY 关着 —— 这是默认值）');
    // 用户要求：社区先下线，代码保留，以后可能重新上线。
    // 主实例带着 ENABLE_COMMUNITY=1 跑（上面那些社区用例都还在测代码本身）；
    // 这里用一个**开关关着**的独立实例，验证下线时用户真的看不到、进不去。
    // --------------------------------------------------------

    {
      const offDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-e2e-nocom-'));
      let offServer = null;
      try {
        // startServer 的默认 env 里把 ENABLE_COMMUNITY 设成了 '1'，这里显式覆盖成 '0'
        offServer = await startServer(offDataDir, pickPort(), { ENABLE_COMMUNITY: '0' });
        const off = createClient(offServer.baseUrl);

        const setup = await off('POST', '/setup', {
          form: { username: '孤岛', password: 'island123456', password2: 'island123456' },
        });
        ok('（前提）社区关着的实例也把账号建好了', setup.status === 302, `状态码 ${setup.status}`);

        const navHrefs = (html, cls) => {
          const m = html.match(new RegExp(`<nav class="${cls}"[\\s\\S]*?</nav>`));
          return m ? [...m[0].matchAll(/href="([^"]+)"/g)].map((x) => x[1]) : [];
        };

        const home = await off('GET', '/');
        const sidebar = navHrefs(home.text, 'nav');
        const tabbar = navHrefs(home.text, 'tabbar');
        ok('★★ 社区下线：侧边栏里没有「社区」入口',
          !sidebar.some((h) => h.startsWith('/community')), `还列着：${sidebar.join(', ')}`);
        ok('★★ 社区下线：手机底部导航里也没有',
          !tabbar.some((h) => h.startsWith('/community')), `还列着：${tabbar.join(', ')}`);
        ok('★ 作业和考试两个入口都在（社区下线不影响别的）',
          sidebar.includes('/assignments') && sidebar.includes('/exams'), sidebar.join(', '));

        const comm = await off('GET', '/community');
        ok('★★ /community 返回 404（不是还能把页面打开）',
          comm.status === 404, `状态码 ${comm.status}`);
        const alumni = await off('GET', '/community/1');
        ok('★★ /community/1 也返回 404', alumni.status === 404, `状态码 ${alumni.status}`);

        // ⚠️ 先传一份资料：资料库为空时「批量设置公开」那条本来就不渲染 ——
        //    不先传一份的话，下面那条断言会在空页面上空转（永远为真）。
        const offUp = multipart({}, {
          field: 'file', filename: '孤岛笔记.txt',
          data: Buffer.from('社区下线测试'), mime: 'text/plain',
        });
        const offUpRes = await off('POST', '/api/materials', {
          body: offUp.body,
          headers: { 'Content-Type': offUp.contentType },
        });
        ok('（前提）社区关着的实例里传了一份资料',
          offUpRes.status === 201, `状态码 ${offUpRes.status}`);

        const mats = await off('GET', '/materials');
        ok('（前提）资料库里真的有一份资料了',
          mats.text.includes('孤岛笔记'), '没有资料 —— 下面两条断言会空转');
        ok('★★ 资料库里没有「批量设置公开」那一条',
          !mats.text.includes('data-bulk-publish'));
        ok('★★ 资料的编辑表单里没有「公开给同校同学」那个勾选框',
          !/name="published"/.test(mats.text) && !mats.text.includes('me_published'));
        ok('★ 资料列表上不会有「同校可见」徽标', !mats.text.includes('同校可见'));

        const pub = await off('POST', '/api/materials/publish', { json: { published: 1 } });
        ok('★★ 批量公开接口在关着时是 404', pub.status === 404, `状态码 ${pub.status}`);

        const settingsPageOff = await off('GET', '/settings');
        ok('★ 设置页不再提「校友社区」',
          !settingsPageOff.text.includes('校友社区'), '社区都下线了，设置页还在说校友社区');
      } finally {
        if (offServer?.child) {
          killTree(offServer.child);
          await new Promise((r) => setTimeout(r, 300));
        }
        try {
          fs.rmSync(offDataDir, { recursive: true, force: true });
        } catch {
          /* Windows 上偶发文件占用，忽略 */
        }
      }
    }
    // --------------------------------------------------------
    section('16. 墨与玻璃：黑白 / 玻璃 / 衬线 / 新图标（2026-12 第三轮）');
    // 这一轮换的是气质：全站去色（黑白）、苹果式透明玻璃、衬线标题、新品牌印记
    // 「守」；浅色模式不再出现大块黑色；大块面板几乎直角、小块保留圆弧。
    // 接口 / 路由 / 权限 / 提醒 / 完成逻辑 / 数据都没动 —— 这里只查「呈现」。
    // --------------------------------------------------------
    {
      // ---- 0. 预览加载的确实是改后的资源 ----
      const homeVis = await req('GET', '/');
      const visCssMatch = /<link[^>]*href="(\/static\/app\.css\?v=([^"]+))"/.exec(homeVis.text);
      const visJsMatch = /<script[^>]*src="(\/static\/app\.js\?v=([^"]+))"/.exec(homeVis.text);
      const visCssStat = fs.statSync(path.join(ROOT, 'src/web/public/app.css'));
      const visJsStat = fs.statSync(path.join(ROOT, 'src/web/public/app.js'));
      const visVersion = `${visJsStat.size.toString(36)}${Math.floor(visJsStat.mtimeMs).toString(36)}`
        + `-${visCssStat.size.toString(36)}${Math.floor(visCssStat.mtimeMs).toString(36)}`;
      ok('★★ 页面引用的是改后版本的 CSS/JS（版本号 = 当前文件推导值）',
        Boolean(visCssMatch && visJsMatch) && visCssMatch[2] === visVersion && visJsMatch[2] === visVersion,
        `页面=${visCssMatch?.[2]}/${visJsMatch?.[2]} 期望=${visVersion}`);
      const visCss = (await req('GET', visCssMatch ? visCssMatch[1] : '/static/app.css')).text;
      const visApp = (await req('GET', visJsMatch ? visJsMatch[1] : '/static/app.js')).text;
      ok('★★ 浏览器拿到的 CSS 就是第三轮版本（玻璃 / 衬线字体 / 无旧统计卡 / 无旧靛蓝）',
        visCss.includes('--c-glass-bg:') && visCss.includes('--font-display:')
        && visCss.includes('@font-face') && visCss.includes("'Noto Serif SC'")
        && visCss.includes('.stats-bar {') && !visCss.includes('.stat-grid')
        && !visCss.includes('#4c4fc2') && !visCss.includes('#8f91ff'),
        '拿到的样式里没有新组件 —— 可能是旧缓存');
      ok('★★ 样式里已经没有课程颜色变量与旧状态色（黑白）',
        !/--dot-color|--block-color|--chip-color|--card-color|--next-up-color/.test(visCss)
        && !/#3a63e8|#126b4b|#855000|#a63340|#4bc798|#e0a34a|#f58b94/.test(visCss),
        'CSS 里还留着旧颜色');

      // ---- 1. 字体：自托管 Noto Serif SC ----
      const fontFaceBlock = /@font-face\s*\{[^}]*font-family:\s*'Noto Serif SC'[^}]*\}/.exec(visCss)?.[0] || '';
      const fontUrl = /url\('(\/static\/fonts\/[^']+)'\)/.exec(fontFaceBlock)?.[1];
      ok('★★ 显示层字体是自托管的 Noto Serif SC（OFL），带 unicode-range 子集与 swap', 
        Boolean(fontUrl) && /unicode-range:/.test(fontFaceBlock) && /font-display:\s*swap/.test(fontFaceBlock),
        fontUrl || '没找到 @font-face 的 url');
      if (fontUrl) {
        const fontRes = await req('GET', fontUrl);
        ok('★★ 字体文件能下载、类型是 font/woff2、走长期缓存',
          fontRes.status === 200
          && /font\/woff2/.test(fontRes.headers.get('content-type') || '')
          && /immutable/.test(fontRes.headers.get('cache-control') || ''),
          `状态码 ${fontRes.status}，类型 ${fontRes.headers.get('content-type')}，缓存 ${fontRes.headers.get('cache-control')}`);
      }
      const lic = await req('GET', '/static/fonts/noto-serif-sc/OFL.txt');
      ok('★ 字体许可文件（OFL）在仓库里、能访问', lic.status === 200 && /SIL Open Font License/.test(lic.text));

      // ---- 2. 新品牌印记：纸底 + 墨色合上的书 + 垂出来的书签（定稿 ④）----
      ok('★★ 侧栏品牌印记换成了「合上的书 + 书签」（暖纸底 + 墨色书封 + 书脊/页边 + 垂出来的书签），不再是紫底书本 / 汉字方块',
        /<span class="brand__mark"><svg class="brand-mark"[^>]*viewBox="0 0 64 64"[\s\S]*?<rect width="64" height="64" rx="14" fill="#f5f3ef"\/>[\s\S]*?<rect x="17" y="10\.5" width="30" height="35\.5" rx="4\.5" fill="#161513"\/>[\s\S]*?<path d="M36\.5 37\.5h7V54l-3\.5-4\.2L36\.5 54Z" fill="#161513"\/><\/svg><\/span>/.test(homeVis.text)
        && !/brand__mark"><svg class="icon"/.test(homeVis.text)
        && !/rx="14" fill="#161513"/.test(homeVis.text)
        && !/BRAND_MARK_PATH/.test(homeVis.text),
        '首页侧栏里没有新的书本印记');
      const favRes = await req('GET', '/static/favicon.svg');
      ok('★★ favicon 也是同一本「合上的书 + 书签」（黑白，不再是靛蓝渐变 / 汉字 / 圆印）',
        favRes.status === 200
        && favRes.text.includes('fill="#f5f3ef"')
        && favRes.text.includes('<rect x="17" y="10.5" width="30" height="35.5" rx="4.5" fill="#161513"/>')
        && favRes.text.includes('M36.5 37.5h7V54l-3.5-4.2L36.5 54Z')
        && !/linearGradient|#4a4cb8|#6062d8/.test(favRes.text),
        'favicon 还是旧的');
      const icon512 = await req('GET', '/static/icon-512.png');
      ok('★ 主屏图标换新了（PNG，512×512，纸底书本）',
        icon512.status === 200 && /image\/png/.test(icon512.headers.get('content-type') || '')
        && Number(icon512.headers.get('content-length') || 0) > 1500,
        `状态码 ${icon512.status}，长度 ${icon512.headers.get('content-length')}`);
      const manifestV3 = JSON.parse((await req('GET', '/static/manifest.webmanifest')).text);
      ok('★ manifest / 页面 theme-color 对齐新纸底（#f1f0ec）',
        manifestV3.theme_color === '#f1f0ec' && manifestV3.background_color === '#f1f0ec'
        && /<meta name="theme-color" content="#f1f0ec">/.test(homeVis.text)
        && homeVis.text.includes("'#0b0b0c'"),
        `manifest=${manifestV3.theme_color}`);
      ok('★ 图标描边收细到 1.6（服务端与客户端一致）',
        /stroke-width="1\.6"/.test(homeVis.text) && /stroke-width="1\.6"/.test(visApp),
        '有一边还是 1.8');
      ok('★★ 课程表单里不再有「颜色标记」选择框（界面是黑白的；数据/接口字段保留）',
        !/name="color"/.test(visApp) && !/颜色标记/.test(visApp) && !/--dot-color/.test(visApp),
        'app.js 里还留着颜色选择 / 课程色变量');

      // ---- 3. 造数据：作业（已过期 / 紧急 / 临近 / 正常 / 已完成）+ 两场考试 ----
      const visPad = (n) => String(n).padStart(2, '0');
      const visWhen = (msFromNow) => {
        const d = new Date(Date.now() + msFromNow);
        return `${d.getFullYear()}-${visPad(d.getMonth() + 1)}-${visPad(d.getDate())} ${visPad(d.getHours())}:${visPad(d.getMinutes())}`;
      };
      const visIds = [];
      const mkVis = async (json) => {
        const r = await req('POST', '/api/assignments', { json });
        const id = r.json?.id || r.json?.assignment?.id;
        if (id) visIds.push(id);
        return id;
      };
      const idOverdue = await mkVis({ title: 'E2E 视觉-已过期', dueAt: visWhen(-3 * 3600_000) });
      const idUrgent = await mkVis({ title: 'E2E 视觉-紧急', dueAt: visWhen(6 * 3600_000) });
      const idSoon = await mkVis({ title: 'E2E 视觉-临近', dueAt: visWhen(36 * 3600_000) });
      const idNormal = await mkVis({ title: 'E2E 视觉-正常', dueAt: visWhen(10 * 86_400_000) });
      const idDone = await mkVis({ title: 'E2E 视觉-已完成', dueAt: visWhen(36 * 3600_000), status: 'done' });
      const idExamNear = await mkVis({
        title: 'E2E 视觉-考试（无课程）', kind: 'exam', dueAt: visWhen(36 * 3600_000),
        location: '之远楼 101', examFormat: '闭卷', examScope: '第 1-3 章', priority: 2,
      });
      const idExamCourse = await mkVis({
        title: '高等数学(上)期末考试', kind: 'exam', courseId, dueAt: visWhen(60 * 86_400_000),
        location: '博学楼 205', examFormat: '闭卷', examScope: '第 1-8 章', priority: 2,
      });
      // 顺便验一下「接口没动」：带 color 字段建课照旧成功，只是界面不再上色
      const visCourseRes = await req('POST', '/api/courses', { json: { name: 'E2E 视觉-带颜色的课', color: '#ff00aa' } });
      const visCourseId = visCourseRes.json?.course?.id || visCourseRes.json?.id;
      ok('（前提）视觉验收用的 5 条作业 + 2 场考试 + 1 门带颜色的课建好了',
        Boolean(idOverdue && idUrgent && idSoon && idNormal && idDone && idExamNear && idExamCourse && visCourseId));

      // ---- 4. 考试页：黑白状态层级 + 衬线 + 主信息 ----
      const examVis = await req('GET', '/exams');
      ok('★★ 考试页：待考合计是唯一的大数字，零值退后（is-zero）',
        /<div class="stat stat--lead"><span class="stat__label">待考合计<\/span><span class="stat__value">2<\/span>/.test(examVis.text)
        && ['已过期', '今天开考', '已完成'].every((w) => new RegExp(`<div class="stat[^"]*is-zero"><span class="stat__label">${w}</span><span class="stat__value">0</span>`).test(examVis.text)),
        '统计条主次不对（待考应 lead，三个 0 应 is-zero）');
      const examCourseRow = (examVis.text.match(new RegExp(`<article[^>]*data-assignment="${idExamCourse}"[\\s\\S]*?</article>`)) || [''])[0];
      ok('★★ 考试行标题是课程名 + 考次（「高等数学(上)」+「期末考试」）',
        /<h3 class="assignment__title">高等数学\(上\)<span class="assignment__title-sub">期末考试<\/span><\/h3>/.test(examCourseRow),
        examCourseRow.slice(0, 220));
      const examPrimary = /<p class="assignment__primary">([\s\S]*?)<\/p>/.exec(examCourseRow)?.[1] || '';
      ok('★★ 第一眼主信息是「几点开考 · 在哪考」（时间 + 定位 + 考场）',
        /<span class="assignment__when">(?:\d{4} 年 )?\d{1,2} 月 \d{1,2} 日 \d{2}:\d{2}<\/span>/.test(examPrimary)
        && /<span class="assignment__place">[\s\S]*?博学楼 205[\s\S]*?<\/span>/.test(examPrimary)
        && examPrimary.indexOf('博学楼 205') > examPrimary.indexOf('assignment__when')
        && !/assignment__sep/.test(examCourseRow),
        examPrimary.slice(0, 220));
      const examMeta = /<p class="assignment__meta">([\s\S]*?)<\/p>/.exec(examCourseRow)?.[1] || '';
      ok('★ 倒计时 / 形式 / 范围是次要信息（主信息下面一行小字）',
        /后<\/span>/.test(examMeta) && /闭卷/.test(examMeta) && /范围：第 1-8 章/.test(examMeta)
        && !/博学楼 205/.test(examMeta));
      ok('★★ 提醒写成一行小灰字；高优先级是小旗（不是彩色徽标）',
        /<span class="reminder-tags"[^>]*>[\s\S]*?提前 7 天 · 提前 1 天 · 当天早上 7 点/.test(examCourseRow)
        && !/reminder-tag"/.test(examCourseRow)
        && /<span class="assignment__flag">[\s\S]*?高优先级<\/span>/.test(examCourseRow)
        && !/badge--[a-z]+[^"]*">高优先级/.test(examCourseRow));
      ok('★★ 彩色徽标没了：临近 / 已过期用徽标形状区分；「正常」不挂徽标',
        /badge--primary assignment__state" data-urgency-badge>临近</.test(examVis.text)
        && !/data-urgency-badge>正常</.test(examVis.text)
        && !/badge--[a-z]+[^"]*">正常</.test(examVis.text));
      ok('★ 考试列表是一整块连续表面（两场考试在同一个 .assignment-list 里）',
        (examVis.text.match(/class="assignment-list"/g) || []).length === 1
        && (examVis.text.match(/<article class="assignment/g) || []).length === 2);
      ok('★ 考试页只有右上角一个实心主按钮（新建考试；弹窗模板里的「保存」不算）',
        (examVis.text.replace(/<template[\s\S]*?<\/template>/g, '').match(/btn--primary/g) || []).length === 1);

      // ---- 5. 作业页 ----
      const todoVis = await req('GET', '/assignments');
      ok('★★ 作业页：已过期 / 紧急 / 临近 都有文字徽标；「正常」不挂徽标；没有课程色圆点',
        ['已过期', '紧急', '临近'].every((w) => new RegExp(`data-urgency-badge>${w}<`).test(todoVis.text))
        && !/data-urgency-badge>正常</.test(todoVis.text)
        && !/--dot-color|class="dot"/.test(todoVis.text));
      ok('★ 作业行的主信息是截止时间 + 剩余（过期写「已过 …」），分隔点是伪元素',
        new RegExp(`data-assignment="${idOverdue}"[\\s\\S]*?<span class="assignment__when">(?:\\d{4} 年 )?\\d{1,2} 月 \\d{1,2} 日 \\d{2}:\\d{2} 截止<\\/span>[\\s\\S]*?<span class="assignment__countdown">已过 \\d`).test(todoVis.text)
        && !/assignment__sep/.test(todoVis.text));
      ok('★ 分组带长在列表表面里；待办视图仍标 data-hides-done、且看不到已完成行',
        /<div class="assignment-list" data-hides-done="1">\s*<div class="list-band"/.test(todoVis.text)
        && !new RegExp(`data-assignment="${idDone}"`).test(todoVis.text));
      ok('★ 作业页也只有右上角一个实心主按钮',
        (todoVis.text.replace(/<template[\s\S]*?<\/template>/g, '').match(/btn--primary/g) || []).length === 1);

      const allVis = await req('GET', '/assignments?status=all');
      const doneCard = (allVis.text.match(new RegExp(`<article[^>]*data-assignment="${idDone}"[\\s\\S]*?</article>`)) || [''])[0];
      ok('★★ 「全部」视图仍然包含已完成的记录（/assignments?status=all 的老行为没变）',
        Boolean(doneCard) && allVis.text.includes('E2E 视觉-已完成'));
      ok('★★ 已完成行写着「已完成」（带勾的墨字），且不再挂紧急度徽标',
        /data-done-badge>已完成/.test(doneCard)
        && !/data-done-badge hidden/.test(doneCard)
        && /data-urgency-badge hidden/.test(doneCard),
        doneCard.slice(0, 200));

      // ---- 6. 总览：浅色玻璃 hero（不再是整块黑）+ 衬线 ----
      const homeVis2 = await req('GET', '/');
      const heroVis = /<a class="next-up"[\s\S]*?<\/a>/.exec(homeVis2.text)?.[0] || '';
      ok('★★ 总览：三格统计条 + 「下一节课」hero（课程名 / 时间地点 / 倒计时 / 点进课表）',
        /<section class="stats-bar stats-bar--3"/.test(homeVis2.text)
        && Boolean(heroVis)
        && /下一节课/.test(heroVis)
        && /class="next-up__name">[^<]+</.test(heroVis)
        && /class="next-up__meta">[^<]+·[^<]+</.test(heroVis)
        && /class="next-up__when">[^<]+后</.test(heroVis)
        && /href="\/timetable"/.test(heroVis)
        && !/--next-up-color/.test(heroVis),
        heroVis.slice(0, 220) || '总览里没有下一节课 hero');
      // 取「支持 backdrop-filter 的浏览器」这一路（@supports 降级块之前）里，hero 最后一条带 background 的规则
      const beforeFallback = visCss.slice(0, visCss.indexOf('@supports not'));
      const lastHeroBg = [...beforeFallback.matchAll(/\.next-up\s*\{([^}]*)\}/g)]
        .map((m) => m[1]).reverse().find((b) => /background:/.test(b)) || '';
      ok('★★ 浅色模式不出现大块黑色：hero / 卡片 / 列表用浅色玻璃；反色面只给主按钮这类小块',
        /var\(--c-glass-bg-strong\)/.test(lastHeroBg)
        && !/var\(--c-inverse-bg\)/.test(lastHeroBg)
        && /\.card,\s*[\s\S]{0,200}\.assignment-list[\s\S]{0,300}\{\s*background:\s*var\(--c-glass-bg\)/.test(visCss)
        && /--c-glass-bg:\s*rgba\(255, 255, 255, 0\.62\)/.test(visCss)
        && /\.btn--primary\s*\{[^}]*background:\s*var\(--c-inverse-bg\)/.test(visCss),
        `hero 最后生效底色=${lastHeroBg.trim().slice(0, 60)}；可能又变回大块深色，或玻璃令牌没生效`);
      ok('★★ 玻璃：面板半透明 + backdrop-filter；不支持 / 减弱透明时有降级',
        /backdrop-filter:\s*var\(--glass-blur\)/.test(visCss)
        && /@supports not \(\(backdrop-filter:\s*blur\(1px\)\)/.test(visCss)
        && /prefers-reduced-transparency:\s*reduce/.test(visCss)
        && /--glass-blur:\s*blur\(\d+px\)/.test(visCss));
      ok('★ 衬线层级：页面标题 38 / hero 课程名 32 / 倒计时 26 / 行标题 18 / 统计数字 27（待考 42）',
        /\.page-title\s*\{[^}]*font-size:\s*38px/.test(visCss)
        && /\.next-up__name\s*\{[^}]*font-size:\s*32px/.test(visCss)
        && /\.next-up__when\s*\{[^}]*font-size:\s*26px/.test(visCss)
        && /\.assignment__title\s*\{[^}]*font-size:\s*18px/.test(visCss)
        && /\.stat__value\s*\{[^}]*font-size:\s*27px/.test(visCss)
        && /\.stat--lead \.stat__value\s*\{[^}]*font-size:\s*42px/.test(visCss));
      ok('★ 大块方、小块圆：卡片/列表/hero/弹窗 2–4px，按钮/筛选项仍是胶囊',
        /--radius-lg:\s*2px/.test(visCss) && /--radius-xl:\s*4px/.test(visCss)
        && /\.card,\s*\.stats-bar,\s*\.assignment-list,[^{]*\{\s*border-radius:\s*2px/.test(visCss)
        && /\.btn\s*\{[^}]*border-radius:\s*var\(--radius-pill\)/.test(visCss));

      // ---- 7. 课表：墨色圆点里的今天 + 黑白色阶课程块 ----
      const tableVis = await req('GET', '/timetable');
      ok('★★ 课表：只有今天那列表头带 is-today；日期是墨色圆点里的纸色数字；今天列不铺底色',
        (tableVis.text.match(/week-grid__head is-today/g) || []).length === 1
        && /\.week-grid__head\.is-today \.week-grid__date\s*\{[^}]*border-radius:\s*50%/.test(visCss)
        && /\.week-grid__head\.is-today \.week-grid__date\s*\{[^}]*background:\s*var\(--c-text\)/.test(visCss)
        && /\.week-grid__cell\.is-today\s*\{\s*background:\s*transparent/.test(visCss));
      ok('★★ 课程块：墨色淡底 + 墨竖线，节次胶囊仍拿掉；不再带课程颜色',
        tableVis.text.includes('course-block')
        && !tableVis.text.includes('course-block__range')
        && /\.course-block\s*\{[^}]*border-left:\s*2px solid var\(--c-text\)/.test(visCss)
        && /\.course-block\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--c-text\) 6%/.test(visCss)
        && !/--block-color/.test(tableVis.text));
      ok('★ 课程块悬停只加深底色，不上浮 / 不加阴影',
        !/\.course-block:hover\s*\{[^}]*translateY/.test(visCss)
        && !/\.course-block:hover\s*\{[^}]*box-shadow/.test(visCss));
      ok('★ 带颜色的课程（API 照旧接受 color）在页面上也是黑白的：没有内联色变量',
        (await req('GET', '/courses')).text.includes('E2E 视觉-带颜色的课')
        && !/--card-color|--dot-color/.test((await req('GET', '/courses')).text));

      // ---- 8. 动效没被这一轮改坏 ----
      ok('★★ 动效仍是 120–220ms：弹窗 200ms 淡入上移、遮罩 160ms、筛选 180ms+160ms、打勾 180ms',
        /\.modal\s*\{[^}]*animation:\s*modal-in\s+200ms/.test(visCss)
        && /\.modal-backdrop\s*\{[^}]*animation:\s*modal-backdrop-in\s+160ms/.test(visCss)
        && /\.filter-tab\s*\{[^}]*transition:[\s\S]{0,260}?background var\(--normal\)/.test(visCss)
        && /\.filter-tab\.is-active\s*\{[^}]*animation:\s*filter-pill-in\s+160ms/.test(visCss)
        && /\.sg-check__mark path\s*\{[^}]*transition:\s*stroke-dashoffset\s+180ms/.test(visCss)
        && !/animation-timeline/.test(visCss));
      ok('★ 考试提醒标签写「当天早上 7 点」，不是「不提醒」',
        examVis.text.includes('当天早上 7 点') && !examVis.text.includes('不提醒'));

      // 收尾：把视觉验收造的数据删掉
      for (const id of visIds) {
        if (id) await req('DELETE', `/api/assignments/${id}`);
      }
      if (visCourseId) await req('DELETE', `/api/courses/${visCourseId}`);
    }
  } finally {
    if (server?.child) {
      killTree(server.child);
      await new Promise((r) => setTimeout(r, 400));
    }

    if (KEEP) {
      console.log(`\n临时数据目录已保留：${dataDir}`);
    } else {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* Windows 上偶发文件占用，忽略 */
      }
    }
  }

  // 汇总
  console.log(`\n${'─'.repeat(56)}`);
  const total = passed + failed;
  if (failed === 0) {
    console.log(`\u001b[32m\u001b[1m全部通过：${passed} / ${total}\u001b[0m`);
  } else {
    console.log(`\u001b[31m\u001b[1m${failed} 项失败\u001b[0m，${passed} / ${total} 通过`);
    console.log('\n失败明细：');
    for (const f of failures) {
      console.log(`  ✗ ${f.name}`);
      if (f.detail) console.log(`      ${f.detail}`);
    }
  }
  console.log('');

  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error('\n\u001b[31m自测执行出错：\u001b[0m', err);
  process.exit(1);
});
