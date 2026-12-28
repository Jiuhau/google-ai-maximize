import { createInterface } from 'node:readline/promises';
import { loginStatus } from './login-status.js';
import { acceptLoginHandoff, loginSelection, withLoginLock } from './login-tool.js';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { dataHome } from './data-home.js';
import { readConnection, forward } from './stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));

export function printLoginStatus(home, accountId, success, say = console.log) {
  const { accounts, next } = loginStatus({ home }, accountId);
  if (!accounts.length && success) say(next);
  for (const row of accounts) {
    if (!success && !row.checkedAt) continue;
    say('六池登录状态（本机账号 ' + row.accountId + '）');
    for (const pool of row.pools) {
      say(pool.label + ' · ' + pool.status + '  ' + pool.next);
      if (pool.example) say('  可以说「' + pool.example + '」');
    }
    say(next);
  }
}

export async function runLogin(args) {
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
    delete env.GAM_LOGIN_HANDOFF;
    for (const key of Object.keys(env)) if (/^(https?_proxy|all_proxy)$/i.test(key)) delete env[key];
    if (existsSync(join(home, 'legacy-proxy'))) env.GAM_PROXY ||= 'http://127.0.0.1:7897';
    const result = spawnSync(join(root, 'direct', '.venv', 'Scripts', 'python.exe'),
      ['-I', join(root, 'direct', 'login.py'), '--', accountId], { cwd: root, env, stdio: 'inherit' });
    if (result.error) throw Error('登录组件未安装，请在项目目录运行 .\\install.cmd。');
    process.exitCode = result.status ?? 1;
    if (result.status === 0 || result.status === 1) {
      try { printLoginStatus(home, accountId, result.status === 0); }
      catch { console.log('暂时无法读取六池状态，请检查本机数据目录权限。'); }
    }
    return;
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
  if (!text) throw Error('登录服务未连接，请在项目目录运行 .\\install.cmd 后再试。');
  if (reply.result.isError) throw Error(text);
  console.log(text.startsWith('演练模式') ? text : '已在新窗口打开登录，本机账号为 ' + name
    + '。请按终端指引操作，密码和验证码只填在 Google 页面。结束后可以说「查登录状态和六个额度池」。');
}
