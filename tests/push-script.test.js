/**
 * 双击的推送脚本：`推送到GitHub.cmd` + `scripts/push-github.mjs`。
 *
 * 来历（2026-12-17 凌晨）：用户双击 `推送到GitHub.cmd`，**窗口一直不动**。
 * 查下来不是脚本坏了 —— 是当前网络（手机热点）把 github.com 的 DNS 解析到
 * 一个连不上的 IP（20.247.166.64），而别的 GitHub IP 是通的；`git push`
 * 于是每次干等 ~21 秒 TCP 超时，而脚本把 git 的输出全写进日志、窗口里
 * 什么都不显示。看起来就是死机，用户按了 Ctrl+C。
 *
 * 修法：`.cmd` 只留一个纯 ASCII 的壳，逻辑搬进 `scripts/push-github.mjs`
 * （UTF-8 中文输出）—— 先并发探测 GitHub IP（TLS 拿到 HTTP 响应才算通），
 * 再用 `http.curloptResolve` 走探通的地址推；全都不通就几秒内说明白。
 *
 * 这里盯的是那些「改回去就会再犯」的点。脚本行为本身（探测/推送/报错）
 * 靠手动跑 `node scripts/push-github.mjs --dry-run --always`、
 * `PUSH_IPS=192.0.2.1 node scripts/push-github.mjs --always` 验证过。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const cmd = fs.readFileSync(path.join(ROOT, '推送到GitHub.cmd'), 'utf8');
const helper = fs.readFileSync(path.join(ROOT, 'scripts', 'push-github.mjs'), 'utf8');

describe('★ 推送脚本（双击那个）', () => {
  test('★★ .cmd 必须是纯 ASCII（cmd.exe 按控制台代码页读它，UTF-8 中文会变成乱命令）', () => {
    const bad = [...cmd].filter((ch) => ch.charCodeAt(0) > 0x7f);
    assert.deepEqual(
      bad,
      [],
      `.cmd 里混进了非 ASCII 字符（cmd 会把它们读成乱命令）：${bad.slice(0, 12).join('')}`,
    );
  });

  test('★ .cmd 只是壳：真正干活的是 node scripts\\push-github.mjs，退出码要传出去', () => {
    // ⚠️ 要认「一整行就是那条命令」——注释里也提到了这个文件名，
    //    只查子串的话把调用删了、注释还在，断言照样是绿的。
    assert.match(cmd, /^node scripts\\push-github\.mjs\s*$/m, '.cmd 没有调用 scripts\\push-github.mjs');
    assert.match(cmd, /set PUSHCODE=%ERRORLEVEL%/, '没有接住 node 的退出码');
    assert.match(cmd, /exit \/b %PUSHCODE%/, '没有把退出码传出去（双击的人看不到失败）');
    assert.ok(cmd.includes('chcp 65001'), '没切到 UTF-8 代码页的话，Node 打的中文会显示成乱码');
  });

  test('★★ 先探测再推：不能傻等 DNS 给的那个 IP（网络坑的核心）', () => {
    assert.match(helper, /https\.request\(/, '探测得走真的 HTTPS 请求（只看 TCP 通不通不够）');
    assert.match(helper, /servername: 'github\.com'/, '探测时没有用 github.com 作为 SNI');
    // ⚠️ 必须盯住**push 那一条命令**用的就是 curloptResolve：
    //    注释和后面的 ls-remote 也写了 curloptResolve，只查子串会被它们骗绿。
    assert.match(
      helper,
      /\['-c', `http\.curloptResolve=github\.com:443:\$\{ip\}`, 'push', '-u', 'origin', branch\]/,
      '推送时没用 curloptResolve 指定探通过的 IP —— 那又会连回 DNS 给的那个死地址',
    );
    const known = /const KNOWN_GITHUB_IPS = \[([\s\S]*?)\];/.exec(helper)?.[1] || '';
    const count = (known.match(/\d+\.\d+\.\d+\.\d+/g) || []).length;
    assert.ok(count >= 4, `KNOWN_GITHUB_IPS 只有 ${count} 个地址 —— DNS 给错时没有备选`);
  });

  test('★★ 连不上时要在几秒内说清楚（不能把「一直在等」当成失败）', () => {
    assert.match(
      helper,
      /一个都没响应|连不上 GitHub/,
      '没有一句让用户看懂的话（「现在连不上 GitHub」）',
    );
    const probe = Number(/const PROBE_TIMEOUT_MS = (\d+);/.exec(helper)?.[1]);
    assert.ok(
      probe > 0 && probe <= 8000,
      `PROBE_TIMEOUT_MS=${probe}：探测每个地址最多等 5 秒左右，再久就又像死机了`,
    );
    assert.match(helper, /DRY_RUN/, '缺少 --dry-run（排查连通性要用）');
  });

  test('★ 日志里「unpushed commits」得是真的没推的提交（以前那节列的是整个历史）', () => {
    // ⚠️ 同样要认代码那一行（注释里也写着 @{u}..HEAD，只查子串会被注释骗绿）
    assert.match(
      helper,
      /await git\(\['log', '--oneline', `\$\{upstream\}\.\.HEAD`\]\)/,
      '没用 @{u}..HEAD 取「本地领先远程」的提交',
    );
    assert.ok(helper.includes('tmp-push-log.txt'), '日志文件名变了？AGENTS / 备忘里写的还是它');
  });

  test('★ 推送失败时不能静默：要打印原因并返回非 0', () => {
    assert.match(helper, /process\.exitCode = code/, '没把失败码传出去');
    assert.match(helper, /这次没推上去|连不上 GitHub/, '失败时没有一句人话');
  });
});
