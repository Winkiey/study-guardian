/**
 * 双击「推送到GitHub.cmd」时真正干活的脚本。
 *
 * 为什么不再把逻辑写在 .cmd 里：
 *   cmd.exe 按**控制台代码页**读 .cmd 文件，UTF-8 的中文会被拆成乱码甚至乱命令 ——
 *   所以那个 .cmd 只能写纯英文。但「它卡住了吗」「它在等什么」这种话用英文说不清，
 *   而用户不是开发者。搬到 Node 脚本里就没这个问题：UTF-8 中文直接打印，逻辑也好测。
 *
 * 为什么不能只写一句 `git push`：
 *   国内网络访问 github.com 有几个坑，2026-12-17 凌晨在用户电脑（手机热点）上全踩了：
 *     1. **DNS 给了一个连不上的 IP。** 系统 DNS 把 github.com 解析到 20.247.166.64，
 *        那个 IP 的 443 一直超时；而另外几个 GitHub IP（140.82.113.3 等）是通的。
 *        于是 git 一直等 TCP 超时（每次约 21 秒），窗口看起来像死机。
 *     2. **同一个 IP 时通时不通。** 就算拿到了能连的 IP，TLS 握手也常被重置；
 *        过一两分钟又好了。所以「一次失败 = 网络不行」不成立，要换地址多试几次。
 *     3. **完全不通时要快点说。** 用户对着不动的窗口干等，会以为脚本坏了。
 *
 *   所以这里的做法：
 *     · 先并发**探测**一组 GitHub IP（TLS 握手 + 拿到 HTTP 响应才算通，
 *       不再只信 DNS 给的那一个）；每个最多等 5 秒；
 *     · 用 git 的 `http.curloptResolve` 把 github.com 指到一个**探通过的** IP 上推
 *       （`git -c http.curloptResolve=github.com:443:<ip> push`，git ≥ 2.44 支持）；
 *     · 一个地址推不动就换下一个，最后再交回给 git 直连（不强制 IP）；
 *     · 一个地址都不通 → 几秒内明确告诉用户「现在连不上，晚点再试」，而不是干等；
 *     · DNS 给的 IP 排最前 —— 网络正常时它就是最快的那条路。
 *
 * 日志还是写到 tmp-push-log.txt（.gitignore 里盖住了它）。日志里这次是真的
 * 「unpushed commits」（以前那节写的是整个历史，名字起错了）。
 *
 * 调试用开关（平时用不到）：
 *   --dry-run            只探测连通性，不推送
 *   --always             本地没有新提交也走一遍推送（验证脚本用）
 *   PUSH_IPS=ip1,ip2     只用这几个地址（测试「全都不通」的分支用）
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import dns from 'node:dns/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_FILE = path.join(ROOT, 'tmp-push-log.txt');

/**
 * 已知的 GitHub 地址（取自 https://api.github.com/meta 的 git 段，
 * 2026-12 实测过其中好几个能从国内连上）。别怕这个列表旧：
 * DNS 给的地址会排在它前面一起探测，这里只是「DNS 给错的时候」的备选。
 */
const KNOWN_GITHUB_IPS = [
  '140.82.112.3',
  '140.82.113.3',
  '140.82.114.3',
  '140.82.116.3',
  '20.205.243.166',
  '20.27.177.113',
  '20.200.245.247',
  '20.207.73.82',
];

const PROBE_TIMEOUT_MS = 5000;
const PUSH_TIMEOUT_MS = 45000;
const MAX_PUSH_ATTEMPTS = 4;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const DRY_RUN = flags.has('--dry-run');
const ALWAYS_PUSH = flags.has('--always') || process.env.PUSH_ALWAYS === '1';
// 调试用：设了 PUSH_IPS 就只探测这几个地址（不再加 DNS 和已知列表）
const ONLY_IPS = String(process.env.PUSH_IPS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

// ============================================================
// 输出：屏幕上是给人看的中文；日志里保持原来的分节格式
// ============================================================

function say(line = '') {
  console.log(line);
}

function writeLog(text) {
  try {
    fs.appendFileSync(LOG_FILE, text);
  } catch {
    /* 日志写不了不该让推送失败 */
  }
}

function firstLine(text) {
  return String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '（没有任何输出）';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================
// 跑 git
// ============================================================

/**
 * 跑一条 git 命令，返回 { code, output, timedOut }。
 *
 * ⚠️ stdin 是继承的（不是管道）：万一需要用户在终端里输入什么（比如凭据提示），
 *    它得能读到键盘 —— 管道会让它直接读到空、卡住。
 * ⚠️ 超时要连**子进程树**一起杀：Windows 上 git 会再起 git-remote-https，
 *    只 kill 父进程的话那个孩子还挂着连接。
 */
function git(args, { timeoutMs = 30000, echo = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, {
        cwd: ROOT,
        stdio: ['inherit', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: -1, output: String(err?.message || err), timedOut: false });
      return;
    }

    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        /* 杀不掉也继续往下走：下面的 close/error 会收尾 */
      }
    }, timeoutMs);

    const onData = (buf) => {
      const text = buf.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      out += text;
      if (echo) process.stdout.write(text);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, output: `${out}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output: out, timedOut });
    });
  });
}

// ============================================================
// 探测：哪个 GitHub 地址真的能连
// ============================================================

/**
 * 向某个 IP 发一个真的 HTTPS 请求（SNI 用 github.com）。
 *
 * 为什么不只看 TCP 通不通：实测 20.205.243.166 的 443 端口 TCP 是能连上的，
 * 但 TLS 一直握手不完 —— 只看 TCP 会把它当「可用」，然后 git 又卡 20 秒。
 * 拿到 HTTP 状态码才算真通。
 */
function probe(ip) {
  return new Promise((resolve) => {
    const started = Date.now();
    let finished = false;
    const finish = (ok, detail) => {
      if (finished) return;
      finished = true;
      resolve({ ip, ok, ms: Date.now() - started, detail });
    };

    const req = https.request({
      host: ip,
      port: 443,
      path: '/',
      method: 'GET',
      servername: 'github.com',
      headers: { Host: 'github.com', 'User-Agent': 'study-guardian-push-check' },
      timeout: PROBE_TIMEOUT_MS,
    }, (res) => {
      res.resume(); // 不要响应体，拿到状态码就够了
      finish(true, `HTTP ${res.statusCode}`);
    });
    req.on('timeout', () => {
      req.destroy();
      finish(false, '超时');
    });
    req.on('error', (err) => finish(false, err.code || err.message || '连接失败'));
    req.end();
  });
}

/** 待探测的地址：DNS 给的 → 已知列表（或调试用的 PUSH_IPS） */
async function candidates() {
  if (ONLY_IPS.length) return [...new Set(ONLY_IPS)];
  const list = [];
  const add = (ip) => {
    if (ip && !list.includes(ip)) list.push(ip);
  };
  try {
    for (const ip of await dns.resolve4('github.com')) add(ip);
  } catch {
    // DNS 自己挂了也不怕：下面还有已知地址
  }
  for (const ip of KNOWN_GITHUB_IPS) add(ip);
  return list;
}

// ============================================================
// 主流程
// ============================================================

async function main() {
  try {
    fs.writeFileSync(LOG_FILE, '==== push attempt ====\n');
  } catch {
    /* ignore */
  }

  say('  ============================================');
  say('     推送代码到 GitHub');
  say('  ============================================');
  say('');

  // ---- 先看 git 在不在、要推什么（这一步不碰网络） ----
  const version = await git(['--version'], { timeoutMs: 10000 });
  if (version.code !== 0) {
    say('  ✗ 跑不起来 git。');
    say(`    具体原因：${firstLine(version.output)}`);
    say('    如果是「找不到命令」，请装 Git for Windows：https://git-scm.com');
    writeLog(`--- git version ---\n${version.output}\n`);
    return 1;
  }
  writeLog(`--- git version ---\n${version.output}\n`);
  writeLog('--- remote ---\n');
  writeLog((await git(['remote', '-v'])).output + '\n');

  const branchRes = await git(['branch', '--show-current']);
  const branch = branchRes.output.trim() || 'main';
  writeLog('--- branch ---\n');
  writeLog(`${branch}\n\n`);

  // 真的「还没推上去的提交」：有上游就看 @{u}..HEAD，没有上游就列最近几个
  const upstreamRes = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = upstreamRes.code === 0 ? upstreamRes.output.trim() : '';
  let ahead = [];
  if (upstream) {
    const logRes = await git(['log', '--oneline', `${upstream}..HEAD`]);
    if (logRes.code === 0) ahead = logRes.output.trim().split('\n').filter(Boolean);
  } else {
    const logRes = await git(['log', '--oneline', '-5']);
    ahead = logRes.output.trim().split('\n').filter(Boolean);
  }
  writeLog('--- unpushed commits ---\n');
  writeLog(`${ahead.join('\n')}\n\n`);

  const statusRes = await git(['status', '--porcelain']);
  const dirty = statusRes.output.trim().split('\n').filter(Boolean).length;
  writeLog('--- dirty files (not pushed) ---\n');
  writeLog(`${statusRes.output.trim() || '（没有）'}\n\n`);

  say(`  分支：${branch}${upstream ? `（跟踪 ${upstream}）` : '（第一次推，还没有上游）'}`);
  if (ahead.length) {
    say(`  本地有 ${ahead.length} 个提交要推：`);
    for (const line of ahead.slice(0, 5)) say(`    ${line}`);
    if (ahead.length > 5) say(`    …还有 ${ahead.length - 5} 个`);
  } else {
    say('  本地没有新提交要推。');
  }
  if (dirty) {
    say('');
    say(`  提醒：还有 ${dirty} 个文件改了但没提交（git commit）—— 它们不会被推上去。`);
  }
  if (!ahead.length && !ALWAYS_PUSH) {
    say('');
    say('  已经是最新的了，什么也不用做。');
    say('  （服务器那边直接 git pull 就行。）');
    return 0;
  }

  // ---- 探测 GitHub 连通性 ----
  const ips = await candidates();
  say('');
  say(`  正在检测 GitHub 能不能连上（${ips.length} 个地址，最多 ${PROBE_TIMEOUT_MS / 1000} 秒）…`);
  const probed = await Promise.all(ips.map(probe));
  for (const r of probed) {
    say(`    ${r.ok ? '✓' : '✗'} ${r.ip.padEnd(16)} ${r.ok ? `${r.detail}，${(r.ms / 1000).toFixed(1)} 秒` : r.detail}`);
  }
  const reachable = probed.filter((r) => r.ok);
  writeLog(`--- probe ---\n${probed.map((r) => `${r.ok ? 'OK ' : 'BAD'} ${r.ip} ${r.detail}`).join('\n')}\n\n`);

  if (DRY_RUN) {
    say('');
    say('  --dry-run：只探测，不推送。');
    return reachable.length ? 0 : 1;
  }

  if (!reachable.length) {
    say('');
    say('  ✗ 现在连不上 GitHub：上面这些地址一个都没响应。');
    say('');
    say('  这不是脚本坏了，也不是电脑有问题 —— 国内网络访问 github.com 常常这样，');
    say('  时通时不通（尤其是手机热点）。可以做的两件事，任选：');
    say('    · 等几分钟，再双击一次这个文件；');
    say('    · 或者换个网络 —— 比如家里 Wi-Fi ↔ 手机热点 换一下再试。');
    say('');
    say('  新提交已经安全地存在电脑上了，不会丢；等网通了再推就行。');
    writeLog('--- all probes failed ---\n');
    return 1;
  }

  // ---- 推送：挨个用探通过的地址 ----
  writeLog('--- push output (this is the important part) ---\n');
  const attempts = reachable.slice(0, MAX_PUSH_ATTEMPTS);
  let pushed = false;
  let usedIp = '';
  let lastReason = '';

  for (let i = 0; i < attempts.length; i += 1) {
    const ip = attempts[i].ip;
    if (i > 0) await sleep(2000);
    writeLog(`\n--- attempt ${i + 1} (via ${ip}) ---\n`);
    say('');
    say(`  第 ${i + 1} 次推送（走 ${ip}）… 最多等 ${PUSH_TIMEOUT_MS / 1000} 秒`);
    const res = await git(
      ['-c', `http.curloptResolve=github.com:443:${ip}`, 'push', '-u', 'origin', branch],
      { timeoutMs: PUSH_TIMEOUT_MS, echo: true },
    );
    writeLog(res.output);
    writeLog(`--- attempt ${i + 1} exit code: ${res.code}${res.timedOut ? ' (timed out, killed)' : ''} ---\n`);

    if (res.code === 0) {
      pushed = true;
      usedIp = ip;
      break;
    }

    lastReason = res.timedOut
      ? `等了 ${PUSH_TIMEOUT_MS / 1000} 秒没结果`
      : firstLine(res.output);

    // 登录/权限/远程拒绝 —— 换 IP 没用，别白试
    if (/Authentication failed|Invalid username or token|could not read Username|terminal prompts disabled/i.test(res.output)) {
      say('');
      say('  ✗ GitHub 登录/令牌没过 —— 这不是网络问题，换地址也没用。');
      say('    如果浏览器弹出了 GitHub 登录窗口，要登录完成；还不行就在「凭据管理器」里');
      say('    重新登录一次 GitHub（Windows 搜索「凭据管理器」→ Windows 凭据）。');
      break;
    }
    if (/non-fast-forward|rejected|fetch first|protected branch|Permission to .* denied|denied to/i.test(res.output)) {
      say('');
      say('  ✗ 远程拒绝了这次推送 —— 不是网络问题，换地址也没用。');
      say('    多半是：GitHub 上有别人推的新提交（先在电脑上 git pull 合一下），');
      say('    或者这个账号没有推送权限。');
      break;
    }

    say(`  ✗ 第 ${i + 1} 次没成：${lastReason}`);
    if (i + 1 < attempts.length) say('  换下一个能连的地址再试…');
  }

  if (!pushed) {
    say('');
    say('  ✗ 这次没推上去。');
    say(`    原因：${lastReason}`);
    say('');
    say('  如果上面是连接被重置/超时，那还是网络的事 —— 等一两分钟再双击一次，');
    say('  或者换个网络（家里 Wi-Fi ↔ 手机热点）再试。本地提交不会丢。');
    writeLog('\n--- all attempts failed ---\n');
    return 1;
  }

  // ---- 成功 ----
  say('');
  say('  ✓ 推上去了！代码已经在 GitHub 上。');
  writeLog('\n--- remote branches after push ---\n');
  const ls = await git(
    ['-c', `http.curloptResolve=github.com:443:${usedIp}`, 'ls-remote', '--heads', 'origin'],
    { timeoutMs: 15000 },
  );
  writeLog(ls.code === 0 ? ls.output : `（没查到：${firstLine(ls.output)}）\n`);
  writeLog('\n--- tracking status after push ---\n');
  writeLog((await git(['status', '-sb'])).output + '\n');

  say('');
  say('  日志在 tmp-push-log.txt。');
  say('  接下来：去服务器上 git pull → pm2 restart study-guardian（顺序不能反）。');
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error('\n  推送脚本自己出错了：', err);
    process.exitCode = 1;
  });
