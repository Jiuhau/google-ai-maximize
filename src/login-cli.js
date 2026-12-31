import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptLoginHandoff, loginSelection, withLoginLock } from './login-tool.js';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { dataHome } from './data-home.js';
import { readConnection, forward } from './stdio.js';
import { installer, nodePath, venvPython, windows } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function finishWindow(success, {
  automatic, input = process.stdin, write = process.stdout.write.bind(process.stdout), wait = delay,
}) {
  if (!automatic || !success) {
    write('这个窗口可以关了。\n');
    // Keep the dedicated console alive after releasing the maintenance lock.
    if (automatic && input.isTTY) input.resume();
    return;
  }
  const stop = new AbortController();
  const close = () => stop.abort();
  input.setRawMode(true);
  input.once('data', close);
  try {
    for (let seconds = 30; seconds > 0 && !stop.signal.aborted; seconds--) {
      write('\r这个窗口可以关了。' + seconds + ' 秒后自动关闭，按任意键立即关闭。 ');
      await wait(1000, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    input.off('data', close);
    input.pause();
    input.setRawMode(false);
  }
}

export async function runLogin(args) {
  // Only a Windows console closes with its command. A Terminal window stays for its owner.
  const automatic = process.env.GAM_LOGIN_WINDOW === '1' && windows;
  let success;
  try {
    success = await login(args);
  } catch (error) {
    console.error('登录未完成。' + (error.cliHint ?? error.message ?? String(error)));
    console.error('请重新运行 gmax login。');
    process.exitCode = 1;
    success = false;
  }
  if (success !== undefined) await finishWindow(success, { automatic });
}

async function login(args) {
  const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
  if (args.length > 1) {
    throw Error('用法为 gmax login 或 gmax login 本机账号名。密码和验证码只填在 Google 页面上。');
  }
  const home = dataHome();
  return withLoginLock(home, async () => {
    if (process.env.GAM_LOGIN_HANDOFF) {
      await acceptLoginHandoff(process.env.GAM_LOGIN_HANDOFF);
    }
    return runLocked(home, args, interactive);
  });
}

async function runLocked(home, args, interactive) {
  let selection = loginSelection(home, { accountId: args[0] });
  if (selection.menu) {
    if (!interactive || process.env.GAM_LOGIN_WINDOW) throw Error(selection.menu);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await terminal.question(selection.menu + '\n输入序号，回车取消：');
      if (!answer) return;
      const row = /^[1-9]\d*$/.test(answer) && selection.rows[Number(answer) - 1];
      if (!row) throw Error('序号无效，未打开登录窗口。请重新运行 gmax login 选择。');
      selection = loginSelection(home, { accountId: row.id }, row);
    } finally { terminal.close(); }
  }
  const { id: accountId, name } = selection;
  if (interactive) {
    const env = { ...process.env, GAM_HOME: home, GAM_LOGIN_NAME: name, PYTHONUTF8: '1' };
    // Outside Windows a PATH may list an older Node.js first: the enrollment that follows uses this one.
    if (!windows) env.GAM_NODE = nodePath();
    delete env.GAM_LOGIN_HANDOFF;
    for (const key of Object.keys(env)) if (/^(https?_proxy|all_proxy)$/i.test(key)) delete env[key];
    if (existsSync(join(home, 'legacy-proxy'))) env.GAM_PROXY ||= 'http://127.0.0.1:7897';
    const result = spawnSync(venvPython(root),
      ['-I', join(root, 'direct', 'login.py'), '--', accountId], { cwd: root, env, stdio: 'inherit' });
    if (result.error) throw Error('登录组件未安装，请在项目目录运行 ' + installer + '。');
    if (![0, 1, 2].includes(result.status)) throw Error('登录程序中断，请检查本机安装。');
    // A skipped authorization can leave a successful receipt but needs manual follow-up.
    process.exitCode = result.status;
    return result.status === 0;
  }
  if (process.env.GAM_LOGIN_WINDOW) throw Error('没有可用的交互终端，请在本机普通终端运行 gmax login。');
  // Ask the limited, interactive logon task to create the console even if the caller is elevated.
  let reply;
  try {
    const connection = await readConnection(join(home, 'connection.json'));
    reply = await forward(connection, { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'account.login', arguments: { accountId } } });
  } catch { /* handled below */ }
  const text = reply?.result?.content?.[0]?.text;
  if (!text) throw Error('登录服务未连接，请在项目目录运行 ' + installer + ' 后再试。');
  if (reply.result.isError) throw Error(text);
  console.log(text.startsWith('演练模式') ? text : '已在新窗口打开登录，本机账号为 ' + name
    + '。请按终端指引操作，密码和验证码只填在 Google 页面。结束后可以说「查登录状态和六个额度池」。');
}
