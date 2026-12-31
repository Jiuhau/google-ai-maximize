import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { directAlias, accountReader, directOperations } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { directory, validName } from './account-names.js';
import { localLoginState, loginMessage, loginCommand } from './login-status.js';
import { installer, nodePath, poolSupported, unsupportedPool, venvPython, windows } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) });
export const loginSchema = z.strictObject({
  accountId: z.union([directAlias, z.string().refine(validName)]).optional().describe('账号在本机的名字。首次可省略，多账号时请先让用户选定中文名或原 ID。'),
});

// MCP results can be retained by the client. Keep the full address in the local console.
// A profile hint never authorizes a change to a binding.
function emailHint(home, id) {
  try {
    let path = join(home, 'direct');
    if (lstatSync(path).isSymbolicLink()) return;
    for (const part of ['browser-profiles', id, 'data', 'Default', 'Preferences']) {
      path = join(path, part);
      if (lstatSync(path).isSymbolicLink()) return;
    }
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > 4 * 1024 * 1024) return;
    const info = JSON.parse(readFileSync(path, 'utf8')).account_info;
    if (!Array.isArray(info) || info.length !== 1) return;
    const match = /^([\w.+-])[\w.+-]{0,127}@([\w.-])[\w.-]{0,127}$/.exec(info[0]?.email);
    if (match) return match[1] + '***@' + match[2] + '***';
  } catch { /* First login or profile currently being written. */ }
}

export function loginSelection(home, input, expected) {
  const parsed = loginSchema.safeParse(input);
  if (!parsed.success) throw Error('请只提供本机中文名或有效账号 ID，密码只填在 Google 页面上。');
  const { accounts, reason } = accountReader(home, definitions)();
  if (reason && reason !== 'No accounts configured') throw Error('账号清单无法读取，请检查账号配置、重名和读取权限后再登录。');
  if (expected && !accounts.some(a => a.id === expected.id && a.identity === expected.identity
      && a.displayName === expected.displayName && a.transport === 'gemini-webapi')) {
    throw Error('账号清单已更改，未打开窗口。请重新运行 gmax login 选择。');
  }
  const names = directory(accounts);
  const rows = accounts.filter(a => a.transport === 'gemini-webapi');
  if (!parsed.data.accountId && rows.length > 1) {
    const choices = rows.map((row, i) => (i + 1) + '. ' + names.name(row.id) + '  '
      + (emailHint(home, row.id) ?? '邮箱未登记') + '  ' + localLoginState(home, row));
    return { rows, menu: ['请选择要登录的本机账号，或运行 gmax login 本机账号名。', ...choices].join('\n') };
  }
  const id = names.resolve(parsed.data.accountId ?? rows[0]?.id ?? 'personal');
  if (!directAlias.safeParse(id).success || accounts.some(a => a.id === id && a.transport !== 'gemini-webapi')) {
    throw Error('这个名字没有对应的直连账号，请用 gmax accounts 核对账号名。');
  }
  return { id, name: names.name(id) };
}

const maintenance = '服务维护中或无法安全取得登录锁，请稍后再试。';

// Outside Windows a file can always be opened by someone else. There the same is said through
// a database beside the lock file: every login holds a read transaction on it, the updater's
// exclusive one fails while any is open, and none can begin while the updater holds its own.
// The system ends either with its process. direct/login.py and scripts/setup-mac.mjs do the same.
async function sharedHold(home) {
  if (windows) return;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(home, 'mcp-maintenance.sqlite'), { timeout: 0 });
  try {
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

// Windows shares Node's read handle with other logins. The updater requests FileShare.None.
// Never truncate or remove this file: all processes must open the same object.
export async function withLoginLock(home, work) {
  const file = join(home, 'mcp-maintenance.lock');
  let fd;
  let hold;
  try {
    try {
      mkdirSync(home, { recursive: true });
      const before = lstatSync(file, { throwIfNoEntry: false });
      if (before && !before.isFile()) throw Error();
      fd = openSync(file, constants.O_RDONLY | constants.O_CREAT, 0o600);
      const stat = fstatSync(fd);
      const path = lstatSync(file);
      if (!stat.isFile() || stat.size || stat.nlink !== 1 || !path.isFile()
          || path.dev !== stat.dev || path.ino !== stat.ino) throw Error();
      hold = await sharedHold(home);
    } catch { throw Error(maintenance); }
    return await work();
  } finally {
    hold?.close();
    if (fd !== undefined) closeSync(fd);
  }
}

// The detached console must take its own shared handle before the launcher lets go.
// Only an ephemeral rendezvous name crosses the process boundary, never login data.
// A named pipe on Windows. Elsewhere a socket in this user's own temporary directory.
const pipe = id => windows ? '\\\\.\\pipe\\gmax-login-' + id : join(tmpdir(), 'gmax-login-' + id);
export async function handoffLogin(start) {
  const id = randomUUID();
  const server = createServer(socket => {
    socket.on('error', () => {}).setTimeout(8000, () => socket.destroy()).end('1');
  });
  try {
    server.listen(pipe(id));
    await once(server, 'listening');
    await Promise.all([once(server, 'connection', { signal: AbortSignal.timeout(10000) }), start(id)]);
  } finally { server.close(); }
}

export async function acceptLoginHandoff(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error(maintenance);
  const socket = connect(pipe(id));
  try {
    const [ack] = await once(socket, 'data', { signal: AbortSignal.timeout(8000) });
    if (ack.toString() !== '1') throw Error();
  } catch { throw Error('登录窗口交接失败，请稍后在新终端重试。'); }
  finally { socket.destroy(); }
}

const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";

// Terminal runs a .command file in a window of its own, with the rights of the user at the
// screen and no permission prompt. The file holds no login data and removes itself.
async function launchTerminal(home, id) {
  if (process.getuid() === 0) throw Error();
  const folder = join(home, 'login-windows');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (lstatSync(folder).isSymbolicLink()) throw Error();
  await handoffLogin(async token => {
    const file = join(folder, token + '.command');
    writeFileSync(file, ['#!/bin/sh', 'rm -f "$0"',
      // The same temporary directory, so that both ends name the same socket.
      'export GAM_HOME=' + quote(home) + ' GAM_LOGIN_WINDOW=1 GAM_LOGIN_HANDOFF=' + quote(token) + ' TMPDIR=' + quote(tmpdir()),
      // id is restricted to letters, digits, hyphens and underscores.
      'cd ' + quote(root) + ' && GAM_NODE=' + quote(nodePath()) + ' exec ' + quote(nodePath()) + ' src/main.js login ' + quote(id), ''].join('\n'),
    { mode: 0o700, flag: 'wx' });
    try {
      await promisify(execFile)('/usr/bin/open', ['-a', 'Terminal', file], { timeout: 8000 });
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
  });
}

async function launch(home, id) {
  if (!windows) return launchTerminal(home, id);
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await handoffLogin(token => promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()',
    'if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {exit 2}',
    // id is restricted to letters, digits, hyphens and underscores. Never interpolate the checkout path.
    "Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\cmd.exe') -WorkingDirectory $PWD -WindowStyle Normal -ArgumentList '/d /k call .\\login.cmd " + id + " & set GAM_LOGIN_HANDOFF='",
  ].join('\n')], { cwd: root, env: { ...process.env, GAM_HOME: home, GAM_LOGIN_WINDOW: '1', GAM_LOGIN_HANDOFF: token },
    timeout: 8000, windowsHide: true }));
}

export function loginTool(home, { rehearse = false, open = launch } = {}) {
  return {
    name: 'account.login',
    description: '只在用户明确说要登录或重新登录 Google 时调用。打开本机登录窗口，不接收密码、验证码或登录凭据。请勿因其他工具报错而自动调用。',
    inputSchema: loginSchema,
    async call(input) {
      try { return await withLoginLock(home, () => signIn(input)); }
      catch { return reply(maintenance, true); }
    },
  };

  async function signIn(input) {
    let selection;
    try { selection = loginSelection(home, input); }
    catch (error) { return reply(error.message, true); }
    const { menu, id, name } = selection;
    if (menu) return reply(menu, true);
    if (rehearse) return reply('演练模式，未打开登录窗口。本机账号名为 ' + name + '。');
    try {
      if (open === launch && !existsSync(venvPython(root))) {
        return reply('登录组件还没装好，请在项目目录运行 ' + installer + '。', true);
      }
      const email = emailHint(home, id);
      await open(home, id);
      const who = email ? '上次使用 ' + email + '（本机叫 ' + name + '），完整邮箱见终端首行。'
        : '本机账号名为 ' + name + '。';
      return reply('已打开 Google AI Maximize 登录窗口。' + who
        + '先等自动检查。没有弹出 Chrome 就看终端结果。弹出时只做「你要做的」里列的步骤，完成后'
        + (windows ? '关掉专用 Chrome' : '按 ⌘Q 退出专用 Chrome，或回到终端按回车') + '。密码和验证码只填在 Google 页面上。'
        + '终端会显示各池状态。换个对话也可以说「查登录状态和六个额度池」或「查 Notebook 用量」，查状态无需再开登录窗口。');
    } catch {
      return reply('无法打开普通权限的登录窗口，请在本机普通终端运行 ' + loginCommand(id, home) + '。', true);
    }
  }
}

// Discovery is local. Live eligibility, credits and request replay are checked by tasks.submit.
export function onboarding(home, store) {
  const read = accountReader(home, definitions);
  const direct = new Map(definitions.flatMap(def => {
    const ops = directOperations[def.name];
    return ops ? [[def.name, def.schemaFor(ops, { direct: ops })]] : [];
  }));
  return {
    catalog() {
      const { accounts } = read();
      const browser = accounts.some(a => a.transport === 'browser' && a.enabled);
      return store.listTools().flatMap(tool => {
        if (tool.pool === 'gemini' && !browser) {
          const inputSchema = direct.get(tool.name);
          return inputSchema ? [{ ...tool, inputSchema }] : [];
        }
        if (!poolSupported(tool.pool)) return [];
        if (tool.pool !== 'test' && tool.pool !== 'gemini' && existsSync(join(home, tool.pool + '.off'))) return [];
        return [tool];
      });
    },
    explain(reason = '') {
      if (reason.startsWith('LOGIN_REQUIRED: ')) return reason.slice('LOGIN_REQUIRED: '.length);
      if (/paid fallback/i.test(reason)) return '没有确认额外扣费已关闭，已拦住请求，请在 Google 订阅设置里关闭额外扣费后再试。';
      if (/quota exhausted/i.test(reason)) return '订阅额度已用完，请查额度确认恢复时间或换账号。';
      if (/quota/i.test(reason)) return '读不到订阅额度，已拦住请求，请检查网络后再查额度。';
      if (/dependency|worker or/i.test(reason)) return '登录组件还没装好，请在项目目录运行 ' + installer + '。';
      if (reason && /[\u4e00-\u9fff]/.test(reason)) return reason;
      return '当前账号暂时无法使用这个工具，请让我查额度，核对登录和订阅状态。';
    },
    problem(tool, input) {
      if (tool.pool === 'test') return;
      if (!poolSupported(tool.pool)) return unsupportedPool;
      const { accounts, reason } = read();
      if (reason && reason !== 'No accounts configured') return '账号清单无法读取，请检查数据目录里的 accounts.json 和读取权限后再试。';
      if (!accounts.length) return loginMessage();
      const selected = accounts.filter(a => !input.accountId || input.accountId === a.id);
      if (!selected.length) return '本机没有这个账号，请核对账号名或跟我说「登录」。';
      if (!selected.some(a => a.enabled)) return '账号已停用，需要使用时请先运行 node src/accounts-cli.js enable ' + selected[0].id + '。';
      const missing = input.accountId && tool.poolAccounts && !tool.poolAccounts().some(a => a.id === input.accountId);
      if (missing || tool.unavailable?.()) {
        const id = selected.find(a => a.enabled).id;
        if (tool.pool === 'aistudio') return 'AI Studio 尚未开通，请在本机运行 node src/accounts-cli.js aistudio-setup ' + id + '，亲自阅读并决定是否同意条款。';
        if (tool.pool === 'flowmusic') return 'Flow Music 尚未开通，请跟我说「登录」，在 Flow Music 标签页选择同一个 Google 账号并亲自授权。';
        return '这个额度池尚未开通，请跟我说「登录」，或在本机运行 ' + loginCommand(id, home) + '。';
      }
    },
  };
}
