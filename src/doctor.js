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
  python = new URL('../direct/.venv/Scripts/python.exe', import.meta.url) } = {}) {
  const notes = ['Windows 本机诊断（不访问 Google，登录和额度以本机记录为准）'];
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major > 24 || major === 24 && minor >= 14;
  notes.push('Node.js ' + process.versions.node + (supported ? ' 符合版本要求' : ' 请升级至 24.14 或以上'));
  const browser = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
    .some(base => base && (existsSync(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      || existsSync(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))));
  notes.push(browser ? '已找到 Chrome 或 Edge' : '默认位置未找到浏览器，请检查 Chrome 或 Edge 安装。');
  notes.push(existsSync(python)
    ? '登录组件已找到' : '缺少登录组件，请在项目目录运行 .\\install.cmd。');
  try {
    const online = await ping(await readConnection(join(home, 'connection.json')));
    notes.push(online ? '本机服务已连接' : '本机服务未响应，请检查服务是否启动。');
  } catch { notes.push('服务连接配置缺失或无效，请在项目目录运行 .\\install.cmd。'); }

  const { accounts, reason } = accountReader(home, definitions)();
  const invalid = reason && reason !== 'No accounts configured';
  if (invalid) notes.push('账号清单无效，请检查配置、重名和读取权限。');
  else if (!accounts.length) notes.push('尚未登记账号，请运行 gmax login。');
  const direct = accounts.filter(row => row.transport === 'gemini-webapi');
  for (const row of direct) {
    const state = localLoginState(home, row);
    const name = row.displayName ?? row.id;
    notes.push(name + ' · 本机登录记录 · ' + state + (/未完成|需要登录/.test(state) ? '，需要登录时运行 gmax login ' + name : ''));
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
    const off = settings?.get(id) === false || existsSync(join(home, id + '.off'));
    const toggle = off ? '关闭' : settings ? '开启' : '开关未知';
    let availability = '可用性未知';
    try {
      let rows = status ? status(home, enabled) : id === 'notebook' ? direct : accounts;
      if (id === 'flow' || id === 'aistudio') rows = submissionGate(home, id, { inspectOnly: true }).report(rows);
      if (off) availability = '不可用，需要时检查池配置和 gmax pool ' + id + ' on';
      else if (!invalid) {
        if (!rows.length) availability = '未开通，请检查登录和开通记录';
        else if (!rows.some(row => row.enabled)) availability = '没有启用的账号，请核对账号清单';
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
    } catch { availability = '状态未知，请检查池配置和读取权限'; }
    notes.push(label + ' · ' + toggle + ' · ' + availability);
  }
  return notes;
}
