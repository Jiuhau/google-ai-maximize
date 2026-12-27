import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { dataHome } from './data-home.js';
import { readConnection, forward } from './stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function runLogin(args) {
  const [accountId] = args;
  if (args.length > 1 || (args.length && !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId))) {
    throw Error('用法为 gmax login 或 gmax login 本机账号名。密码和验证码只填在 Google 页面上。');
  }
  if (process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) {
    const env = { ...process.env, PYTHONUTF8: '1' };
    for (const key of Object.keys(env)) if (/^(https?_proxy|all_proxy)$/i.test(key)) delete env[key];
    if (existsSync(join(dataHome(), 'legacy-proxy'))) env.GAM_PROXY ||= 'http://127.0.0.1:7897';
    const result = spawnSync(join(root, 'direct', '.venv', 'Scripts', 'python.exe'),
      ['-I', join(root, 'direct', 'login.py'), '--', ...args], { cwd: root, env, stdio: 'inherit' });
    if (result.error) throw Error('登录组件未安装，请在项目目录运行 .\\install.cmd。');
    process.exitCode = result.status ?? 1;
    return;
  }
  if (process.env.GAM_LOGIN_WINDOW) throw Error('没有可用的交互终端，请在本机普通终端运行 gmax login。');
  // Ask the limited, interactive logon task to create the console even if the caller is elevated.
  let reply;
  try {
    const connection = await readConnection(join(dataHome(), 'connection.json'));
    reply = await forward(connection, { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'account.login', arguments: { accountId } } });
  } catch { /* handled below */ }
  const text = reply?.result?.content?.[0]?.text;
  if (!text) throw Error('登录服务未连接，请在项目目录运行 .\\install.cmd 后再试。');
  if (reply.result.isError) throw Error(text);
  console.log(text.startsWith('演练模式') ? text : '已在新窗口打开登录');
}
