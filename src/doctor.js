import { spawnSync } from 'node:child_process';
import { clients, findCommand, gmaxCommand, handshake, root } from './setup-clients.js';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { aiModeStatus } from './aimode-accounts.js';
import { studioStatus } from './aistudio-accounts.js';
import { flowStatus } from './flow-accounts.js';
import { flowMusicStatus } from './flowmusic-accounts.js';
import { submissionGate } from './submission-gate.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { readConnection } from './stdio.js';
import { loginNotices } from './login-watch.js';
import { localLoginState } from './login-status.js';
import { chromeInstalled, installerFix, mac, poolSupported, setupScript, venvPython, windows } from './platform.js';

export function localAccountStatus(home) {
  const { accounts } = accountReader(home, definitions)();
  return accounts.filter(row => row.transport === 'gemini-webapi').map(row => ({
    ...(row.displayName && { displayName: row.displayName }), id: row.id, login: localLoginState(home, row),
  }));
}

// Only the authenticated loopback heartbeat. /tools can start live probes.
function heartbeat({ port, token }) {
  return new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/status', agent: false,
      signal: AbortSignal.timeout(2000), headers: { Authorization: 'Bearer ' + token } }, res => {
      let data = '';
      res.on('data', chunk => {
        if (data.length + chunk.length > 1024) res.destroy();
        else data += chunk;
      });
      res.on('error', () => resolve(false));
      res.on('close', () => {
        try { resolve(res.complete && res.statusCode === 200 && JSON.parse(data).status === 'ok'); }
        catch { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
  });
}

async function switches(home) {
  const file = join(home, 'tasks.sqlite');
  if (!existsSync(file)) return;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return new Map(db.prepare("SELECT id, enabled FROM preferences WHERE kind='pool'").all()
        .map(row => [row.id, Boolean(row.enabled)]));
    } finally { db.close(); }
  } catch { /* unknown, never create or repair a database */ }
}

const pools = [
  ['gemini', 'Gemini'],
  ['notebook', 'Notebook'],
  ['aistudio', 'AI Studio', studioStatus],
  ['aimode', 'AI Mode', aiModeStatus],
  ['flow', 'Flow', flowStatus],
  ['flowmusic', 'Flow Music', flowMusicStatus],
];

export async function diagnose(home, { ping = heartbeat, env = process.env,
  python = venvPython(root) } = {}) {
  const notes = [(mac ? 'macOS' : 'Windows') + ' 本机诊断（不访问 Google，登录和额度以本机记录为准）'];
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major > 24 || major === 24 && minor >= 14;
  notes.push('Node.js ' + process.versions.node + (supported ? ' 符合版本要求' : ' 请升级至 24.14 或以上'));
  const chrome = chromeInstalled(env);
  notes.push(chrome ? '已找到 Chrome' : '默认位置未找到 Chrome。');
  const exe = python instanceof URL ? fileURLToPath(python) : python;
  const missing = (windows ? ['node.exe', 'npm.cmd', 'uv.exe'] : ['node', 'npm', 'uv']).filter(name => !findCommand(env, [name]));
  if (missing.length) notes.push('当前 PATH 未找到 ' + missing.join('、') + '。');
  const component = existsSync(exe) && spawnSync(exe, ['-I', '-B', '-c',
    'import sys,tomllib;sys.exit(sys.version_info[:2] != (3,13))'],
    { env, windowsHide: true, timeout: 4000 }).status === 0;
  notes.push(component ? '登录组件已找到' : '缺少登录组件。');
  const { command, onPath } = gmaxCommand(env);
  if (!onPath) notes.push(command ? 'gmax 指向其他程序。' : '当前 PATH 未找到 gmax。');
  let online = false;
  try {
    online = await ping(await readConnection(join(home, 'connection.json')));
    notes.push(online ? '本机服务已连接' : '本机服务未响应。');
  } catch { notes.push('服务连接配置缺失或无效。'); }
  const rows = clients({ env, python: exe });
  notes.push(...rows.map(row => row.text));
  const registered = rows.some(row => row.state === 'ready');
  const connected = registered && online && await handshake(home, env);
  if (registered) notes.push(connected ? '本机 MCP 桥接能握手，客户端若未显示工具需重启。'
    : online ? '本机 MCP 桥接握手失败。' : '服务未连接，未验证 MCP 握手。');

  const { accounts, reason } = accountReader(home, definitions)();
  const invalid = reason && reason !== 'No accounts configured';
  if (invalid) notes.push('账号清单无效。');
  else if (!accounts.length) notes.push('尚未登记账号。');
  const direct = accounts.filter(row => row.transport === 'gemini-webapi');
  let needsLogin = false;
  for (const row of direct) {
    const state = localLoginState(home, row);
    const name = row.displayName ?? row.id;
    needsLogin ||= row.enabled && /未完成|需要登录/.test(state);
    notes.push(name + ' · 本机登录记录 · ' + state);
  }
  const notices = loginNotices(home);
  for (const row of direct) {
    if (!row.enabled) continue;
    for (const notice of notices) {
      if (notice.accountId !== row.id) continue;
      const label = pools.find(([id]) => id === notice.pool)?.[1] ?? notice.pool;
      notes.push([row.displayName ?? row.id, label, notice.message].join(' · '));
    }
  }
  const enabled = id => direct.some(row => row.id === id && row.enabled);
  const settings = await switches(home);
  for (const [id, label, status] of pools) {
    if (!poolSupported(id)) {
      notes.push(label + ' · 这台电脑的系统暂不支持');
      continue;
    }
    const off = settings?.get(id) === false || existsSync(join(home, id + '.off'));
    const toggle = off ? '关闭' : settings ? '开启' : '开关未知';
    let availability = '可用性未知';
    try {
      let rows = status ? status(home, enabled) : id === 'notebook' ? direct : accounts;
      if (id === 'flow' || id === 'aistudio') rows = submissionGate(home, id, { inspectOnly: true }).report(rows);
      if (off) availability = '不可用';
      else if (!invalid) {
        if (!rows.length) availability = '未开通';
        else if (!rows.some(row => row.enabled)) availability = '没有启用的账号';
        else if (rows.some(row => row.paused)) {
          const pause = rows.find(row => row.pausedUntil);
          availability = pause ? pause.reason : '整池暂停，请稍后再查';
        }
        else if (rows.every(row => !row.enabled || row.quotaExhausted)) availability = '额度已用完，请等恢复';
        else {
          const checked = rows.filter(row => row.enabled).map(row =>
            notices.find(notice => notice.pool === id && notice.accountId === row.id));
          availability = checked.every(notice => notice && notice.state !== 'unknown')
            ? '本机已配置，登录情况见上方，额度和服务状态以使用时为准'
            : '本机已配置，当前可用性未知';
        }
      }
    } catch { availability = '状态未知'; }
    notes.push(label + ' · ' + toggle + ' · ' + availability);
  }
  const problem = rows.find(row => row.state === 'stale') ?? rows.find(row => row.state === 'missing');
  const fix = target => onPath ? 'gmax doctor --fix ' + target : '在安装目录运行 ' + installerFix(target);
  let next;
  if (command && !onPath) next = '请先检查 PATH 中冲突的 gmax 命令。';
  else if (missing.length || !supported || !chrome || !component || !onPath || rows.some(row => row.state === 'unavailable')) next = fix('environment');
  else if (!online) next = fix('service');
  else if (registered && !connected) next = '在安装目录检查桥接版本和服务日志。';
  else if (!registered && problem) next = fix(problem.id);
  else if (!registered) next = rows.every(row => row.state === 'absent')
    ? '安装或打开 Claude Code、Codex 或 Cursor 后重新诊断。'
    : '检查客户端中 google_ai_maximize 的自定义配置和读取权限。';
  else if (invalid) next = '检查本机账号清单。';
  else if (!direct.some(row => row.enabled)) next = accounts.length ? '检查账号启用状态。' : '在 AI 客户端说「登录」。';
  else if (needsLogin) next = '在 AI 客户端说「登录」，选择需要重新登录的账号。';
  else next = '在 AI 客户端查看可用工具，若未出现请重连 MCP。';
  notes.unshift('优先下一步 · ' + next);
  return notes;
}

export async function repair(home, target, { run = spawnSync } = {}) {
  if (!['service', 'environment', 'claude', 'codex', 'cursor'].includes(target)) throw Error('未知修复目标。');
  const [program, args] = windows
    ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'setup.ps1'), '-Fix', target]]
    : setupScript(root, 'setup', ['-Fix', target]);
  const result = run(program, args,
    { cwd: root, windowsHide: true, stdio: 'inherit', env: { ...process.env, GAM_REPAIR_HOME: home } });
  if (result.status !== 0) throw Error('修复未完成，请按上方提示处理后重试。');
  return target === 'environment' ? ['请新开终端运行 gmax doctor。'] : diagnose(home);
}
