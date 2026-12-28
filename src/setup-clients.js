import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';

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

function locations(env) {
  const user = env.USERPROFILE;
  if (!user || !isAbsolute(user)) return {};
  const claude = env.CLAUDE_CONFIG_DIR || user;
  const cursor = join(user, '.cursor');
  const codex = env.CODEX_HOME || join(user, '.codex');
  const locations = {
    claude: [join(claude, '.claude.json'), env.CLAUDE_CONFIG_DIR || join(user, '.claude')],
    codex: [join(codex, 'config.toml'), codex],
    cursor: [join(cursor, 'mcp.json'), cursor],
  };
  for (const base of [env.LOCALAPPDATA, env.ProgramFiles].filter(Boolean)) {
    locations.cursor.push(join(base, 'Programs', 'cursor', 'Cursor.exe'), join(base, 'Cursor', 'Cursor.exe'));
  }
  return locations;
}

// Only launch the installed bridge, never commands copied from client configuration.
export async function handshake(home, env = process.env) {
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gmax-doctor', version: '1' },
  } };
  const result = await new Promise(resolve => {
    const child = execFile(process.execPath, [bridge], {
      env: { ...env, GAM_HOME: home }, encoding: 'utf8', timeout: 4500, windowsHide: true, maxBuffer: 65536,
    }, (error, data) => resolve(error ? null : data));
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request) + '\n');
  });
  try {
    const reply = JSON.parse(result);
    return reply.id === 1 && reply.jsonrpc === '2.0' && !reply.error
      && /^\d{4}-\d{2}-\d{2}$/.test(reply.result.protocolVersion) && !!reply.result.capabilities.tools;
  } catch { return false; }
}

export function clients({ env = process.env, action = 'inspect', target,
  python = join(root, 'direct', '.venv', 'Scripts', 'python.exe') } = {}) {
  const paths = locations(env);
  return Object.keys(labels).filter(id => !target || id === target).map(id => {
    const files = paths[id];
    let state = 'absent';
    if (files && (files.some(f => isAbsolute(f) && existsSync(f)) || findCommand(env, [id + '.cmd', id + '.exe']))) {
      const child = spawnSync(python, ['-I', '-B', join(root, 'scripts', 'setup-client.py'), id, files[0],
        process.execPath, bridge, action], { env, encoding: 'utf8', windowsHide: true, timeout: 8000 });
      const code = child.stdout?.trim();
      state = child.status === 0 && Object.hasOwn(details, code) ? code : 'unavailable';
    }
    return { id, state, text: labels[id] + ' · ' + details[state] };
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const target = process.argv[2];
  const rows = clients({ target, action: target ? 'repair' : 'install' });
  for (const row of rows) console.log(row.text);
  if (!rows.length || (target && !['changed', 'ready'].includes(rows[0].state))) process.exitCode = 1;
  else if (rows.some(row => ['changed', 'ready'].includes(row.state))) {
    const ok = await handshake(dataHome());
    console.log(ok ? '本机 MCP 桥接握手成功，已打开的客户端需重连。' : '本机 MCP 握手失败，请运行 gmax doctor。');
    if (!ok) process.exitCode = 1;
  }
  if (!target) {
    console.log('手动配置（仅复制到受信任的客户端）');
    console.log(JSON.stringify({ mcpServers: { google_ai_maximize: { command: process.execPath, args: [bridge] } } }));
  }
}
