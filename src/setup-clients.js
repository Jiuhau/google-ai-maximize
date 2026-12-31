import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';
import { commandNames, nodePath, venvPython, windows } from './platform.js';

export const root = fileURLToPath(new URL('..', import.meta.url));
const bridge = join(root, 'src', 'stdio.js');
const labels = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const details = {
  missing: '未登记', stale: '已登记，路径失效', ready: '已登记，路径有效',
  changed: '已登记，需重启客户端', other: '已登记到其他位置，未改动',
  custom: '已有自定义登记，未改动', unknown: '配置格式或权限无法确认，未改动或需核对备份',
  absent: '未探测到客户端', unavailable: '检查组件不可用',
};

export function findCommand(env, names) {
  const dirs = (env.PATH || env.Path || '').split(delimiter).map(p => p.replace(/^"|"$/g, ''));
  for (const dir of dirs) {
    if (!isAbsolute(dir) || /^(\\\\|\/\/)/.test(dir)) continue;
    for (const name of names) if (existsSync(join(dir, name))) return join(dir, name);
  }
}

// Where the installer puts the command on macOS, and what it writes there: the Node.js it was
// run with and this installation, by full path.
export const gmaxLink = env => join(env.HOME || '', '.local', 'bin', 'gmax');
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
// `base` is the installation the command is for. An update runs from a download beside it.
export const gmaxLauncher = (node = nodePath(), base = root) =>
  '#!/bin/sh\n# Google AI Maximize. Written by install.sh, which also replaces it.\n'
  + 'GAM_NODE=' + quote(node) + ' exec ' + quote(node) + ' ' + quote(join(base, 'src', 'main.js')) + ' "$@"\n';

// The gmax a terminal would run, and whether it is this installation's.
export function gmaxCommand(env = process.env, base = root) {
  if (windows) {
    const command = findCommand(env, ['gmax.exe', 'gmax.bat', 'gmax.cmd']);
    return { command, onPath: command?.toLowerCase() === join(root, 'bin', 'gmax.cmd').toLowerCase() };
  }
  const command = findCommand(env, ['gmax']);
  let onPath = false;
  try {
    // Either a link straight into this checkout, or the launcher the installer wrote for it,
    // whichever Node.js that names.
    const linked = join(base, 'bin', 'gmax');
    onPath = Boolean(command) && (existsSync(linked) && realpathSync(command) === realpathSync(linked)
      || readFileSync(command, 'utf8').endsWith(' ' + quote(join(base, 'src', 'main.js')) + ' "$@"\n'));
  } catch { /* unreadable: not ours */ }
  return { command, onPath };
}

function locations(env) {
  const user = windows ? env.USERPROFILE : env.HOME;
  if (!user || !isAbsolute(user)) return {};
  const claude = env.CLAUDE_CONFIG_DIR || user;
  const cursor = join(user, '.cursor');
  const codex = env.CODEX_HOME || join(user, '.codex');
  const locations = {
    claude: [join(claude, '.claude.json'), env.CLAUDE_CONFIG_DIR || join(user, '.claude')],
    codex: [join(codex, 'config.toml'), codex],
    cursor: [join(cursor, 'mcp.json'), cursor],
  };
  if (!windows) locations.cursor.push('/Applications/Cursor.app', join(user, 'Applications', 'Cursor.app'));
  else for (const base of [env.LOCALAPPDATA, env.ProgramFiles].filter(Boolean)) {
    locations.cursor.push(join(base, 'Programs', 'cursor', 'Cursor.exe'), join(base, 'Cursor', 'Cursor.exe'));
  }
  return locations;
}

// Only launch the installed bridge, never commands copied from client configuration.
export async function handshake(home, env = process.env) {
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gmax-doctor', version: '1' },
  } };
  const child = spawn(process.execPath, [bridge], {
    env: { ...env, GAM_HOME: home }, timeout: 6500, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise(resolve => {
    child.on('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  try {
    send(request);
    let initialized = false;
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.jsonrpc !== '2.0' || reply.error || !reply.result) return false;
      if (!initialized) {
        if (reply.id !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(reply.result.protocolVersion)
          || !reply.result.capabilities?.tools) return false;
        // Old services may probe live accounts when listing. Never do so in doctor.
        if (!reply.result.capabilities.experimental?.['gam/localList'] && existsSync(join(home, 'accounts.json'))) return false;
        initialized = true;
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { 'gam/localList': true } } });
      } else {
        child.stdin.end();
        const tools = reply.result.tools;
        return reply.id === 2 && Array.isArray(tools) && ['account_login', 'task_get'].every(name =>
          tools.some(tool => tool.name === name && tool.inputSchema?.type === 'object')) && await closed;
      }
    }
    return false;
  } catch { return false; }
  finally {
    lines.close();
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

export function clients({ env = process.env, action = 'inspect', target,
  python = venvPython(root) } = {}) {
  const paths = locations(env);
  return Object.keys(labels).filter(id => !target || id === target).map(id => {
    const files = paths[id];
    let state = 'absent';
    if (files && (files.some(f => isAbsolute(f) && existsSync(f)) || findCommand(env, commandNames(id).reverse()))) {
      const child = spawnSync(python, ['-I', '-B', join(root, 'scripts', 'setup-client.py'), id, files[0],
        nodePath(env), bridge, action], { env, encoding: 'utf8', windowsHide: true, timeout: 8000 });
      const code = child.stdout?.trim();
      state = child.status === 0 && Object.hasOwn(details, code) ? code : 'unavailable';
    }
    return { id, state, text: labels[id] + ' · ' + details[state] };
  });
}

export function noUsableRegistration(rows) {
  return rows.some(row => row.state !== 'absent') && !rows.some(row => ['changed', 'ready'].includes(row.state));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const target = process.argv[2];
  const rows = clients({ target, action: target ? 'repair' : 'install' });
  for (const row of rows) console.log(row.text);
  if (!rows.length || (target && !['changed', 'ready'].includes(rows[0].state))) process.exitCode = 1;
  else if (!rows.some(row => ['changed', 'ready'].includes(row.state))) {
    if (noUsableRegistration(rows)) {
      const stale = rows.find(row => row.state === 'stale');
      console.error(stale ? '连接未完成。请运行 gmax doctor --fix ' + stale.id : '连接未完成，请检查客户端配置后运行 gmax doctor。');
      process.exitCode = 1;
    } else console.log('未发现客户端，服务已安装，可按以下配置手动连接。');
  } else {
    const ok = await handshake(dataHome());
    console.log(ok ? '本机 MCP 桥接握手成功，已核对登录和取件入口。已打开的客户端需重连。' : '本机 MCP 握手或关键工具清单验证失败，请运行 gmax doctor。');
    if (!ok) process.exitCode = 1;
  }
  if (!target) {
    console.log('手动配置（仅复制到受信任的客户端）');
    console.log(JSON.stringify({ mcpServers: { google_ai_maximize: { command: nodePath(), args: [bridge] } } }));
  }
}
