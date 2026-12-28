import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { aiModeAccounts } from './aimode-accounts.js';
import { flowAccounts } from './flow-accounts.js';
import { flowMusicAccounts } from './flowmusic-accounts.js';
import { studioAccounts } from './aistudio-accounts.js';
import { directory, localNames } from './account-names.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataHome } from './data-home.js';

export function loginCommand(id, home = dataHome()) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return 'gmax login';
  try {
    const config = JSON.parse(readFileSync(join(home, 'accounts.json'), 'utf8').replace(/^\uFEFF/, ''));
    const ids = config.accounts.filter(a => a.transport === 'gemini-webapi');
    const name = directory(config.accounts).name(id);
    if (name !== id) return 'gmax login ' + name;
    if (ids.length === 1 && ids[0].id === id) return 'gmax login';
  } catch { /* Keep the explicit account if the list cannot be read. */ }
  return 'gmax login ' + id;
}

export function loginMessage(id, home) {
  return '还没登录 Google：跟我说「登录」，或在本机运行 ' + loginCommand(id, home);
}

const checkpoint = (home, id) => join(home, 'direct', createHash('sha256').update(id).digest('hex') + '.login.json');

export function localLoginState(home, { id, enabled }) {
  if (!enabled) return '已停用';
  try {
    const file = checkpoint(home, id);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (record.account === id && typeof record.code === 'string') {
      if (record.code === 'OK') return record.stage === '完成' ? '上次登录流程已完成，请分池核对' : '上次登录检查通过';
      if (record.code === 'LOGIN_REQUIRED') return '上次检查需要登录';
      return '上次登录未完成';
    }
  } catch { /* No local login record. */ }
  return '登录状态未知';
}

export function loginTime(home, id) {
  try { return statSync(checkpoint(home, id)).mtimeMs; } catch { return 0; }
}

export function lastFailure(home, id) {
  try {
    const { account, stage, code, reason } = JSON.parse(readFileSync(checkpoint(home, id), 'utf8'));
    if (account === id && code !== 'OK' && /^[A-Z_]{2,48}$/.test(code)
        && [stage, reason].every(s => typeof s === 'string' && s.length <= 160 && !/[\p{Cc}@]/u.test(s))) {
      return '上次登录未完成（' + localNames(home).name(id) + '）' + stage + ' [' + code + '] ' + reason;
    }
  } catch { /* No prior attempt. */ }
}

// One tracker per pool. AI Studio and AI Mode have no quota probe, so report the
// last worker's sign-in failure until a successful call or another local login.
export const sessionChecked = Symbol('sessionChecked');

export function loginTracker(home) {
  const observations = new Map();
  const failed = new Map();
  return {
    async track(id, work, observe = true) {
      const stamp = loginTime(home, id);
      try {
        const result = await work;
        failed.delete(id);
        if (observe) observations.set(id, { stamp, at: Date.now(), state: 'ok' });
        return result;
      } catch (error) {
        if (error?.code === 'LOGIN_REQUIRED') {
          failed.set(id, stamp);
          if (observe) observations.set(id, { stamp, at: Date.now(), state: 'loginRequired' });
        }
        throw error;
      }
    },
    report(rows) {
      return rows.map(row => {
        if (!row.enabled) return row;
        const stamp = loginTime(home, row.id);
        const shown = failed.get(row.id) === stamp
          ? { ...row, reason: 'LOGIN_REQUIRED: ' + loginMessage(row.id, home) } : { ...row };
        const observation = observations.get(row.id);
        if (observation?.stamp === stamp) Object.defineProperty(shown, sessionChecked, { value: observation });
        return shown;
      });
    },
  };
}

const pools = {
  gemini: ['Gemini', 'gemini.chat', '让 Gemini 用三句话解释彩虹是怎么形成的。'],
  aimode: ['AI Mode', 'aimode.search', '用 AI Mode 查月食的成因，列出来源。'],
  flow: ['Flow', 'flow.image', '用 Flow 画一张水彩山景，只用每日图片额度。'],
  flowmusic: ['Flow Music', 'flowmusic.song', '查 Flow Music 还剩多少积分，先别生成。'],
  aistudio: ['AI Studio', 'aistudio.generate', '用 AI Studio 免费额度写一句春游邀请。'],
  notebook: ['Notebook', 'notebook.manage', '列出我的 Notebook 笔记本，不新建。'],
};

function terminalSettings(home) {
  const filename = join(home, 'tasks.sqlite');
  const disabled = new Set();
  if (existsSync(filename)) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      for (const { id } of db.prepare('SELECT id FROM preferences WHERE enabled=0').all()) disabled.add(id);
    } finally { db.close(); }
  }
  return {
    pools: Object.keys(pools).map(id => ({ id, enabled: !disabled.has(id) })),
    tools: Object.entries(pools).map(([pool, [, id]]) => ({ pool, id, effective: !disabled.has(id) })),
  };
}

const labels = { disabled: '已停用', configured: '已配置', verified: '已实核', unknown: '不明', authorizationRequired: '需授权' };

function receipt(home, account) {
  const file = checkpoint(home, account.id);
  try {
    const row = JSON.parse(readFileSync(file, 'utf8'));
    if (row.account !== account.id || !Number.isFinite(Date.parse(row.time))) return {};
    const time = Date.parse(row.time);
    if (time > Date.now()) return {};
    if (row.code === 'INTERRUPTED') return { interrupted: true };
    const data = JSON.parse(readFileSync(file.replace(/\.login\.json$/, '.login-pools.json'), 'utf8'));
    if (data.time !== row.time || data.binding !== createHash('sha256').update(account.identity).digest('hex')) return {};
    return { checkedAt: new Date(time).toISOString(), results: data.pools };
  } catch { return {}; }
}

// The login receipt only attests to a read at that time. Never use it for routing or billing.
export function loginStatus({ home, store, logins }, accountId) {
  const { accounts, reason } = accountReader(home, definitions)();
  if (reason && reason !== 'No accounts configured') return { accounts: [], next: '无法读取账号清单，请检查本机配置和读取权限。' };
  const names = directory(accounts);
  let id;
  try { if (accountId !== undefined) id = names.resolve(accountId); }
  catch { return { accounts: [], next: '请用 gmax accounts 核对本机账号名。' }; }
  const rows = accounts.filter(a => a.transport === 'gemini-webapi' && (id === undefined || id === a.id));
  if (!rows.length) return { accounts: [], next: id === undefined ? loginMessage() : '请用 gmax accounts 核对本机账号名。' };
  let settings;
  try { settings = store?.describe() ?? terminalSettings(home); }
  catch { return { accounts: [], next: '无法读取本机工具开关，请检查数据目录权限。' }; }
  const enrolled = { aimode: aiModeAccounts(home), flow: flowAccounts(home),
    flowmusic: flowMusicAccounts(home), aistudio: studioAccounts(home) };
  return {
    accounts: rows.map(account => {
      const { checkedAt = null, results, interrupted } = receipt(home, account);
      const notices = logins?.list?.(account.id) ?? [];
      const summary = Object.entries(pools).map(([pool, [label, tool, example]]) => {
        const tools = settings.tools.filter(t => t.pool === pool);
        const show = (state, next) => ({ pool, label, state, status: labels[state], next,
          ...(['configured', 'verified'].includes(state) && tools.some(t => t.id === tool && t.effective) && { example }) });
        if (!account.enabled) return show('disabled', '账号已停用，请先核对账号开关。');
        if (existsSync(join(home, pool + '.off')) || settings.pools.some(p => p.id === pool && !p.enabled)
            || (store && tools.length && !tools.some(t => t.effective))) return show('disabled', '请核对额度池和工具开关。');
        if (interrupted) return show('unknown', '登录仍在进行或已中断，请查看本机登录终端。');
        const notice = notices.find(n => n.accountId === account.id && n.pool === pool && Date.parse(n.checkedAt) > (Date.parse(checkedAt) || 0));
        const result = results?.[pool];
        if (notice?.state === 'loginRequired' || (!notice && result === 'authorizationRequired')) {
          return show('authorizationRequired', pool === 'aistudio' ? '请本人在登录终端查看并决定是否同意 AI Studio 条款。'
            : pool === 'flowmusic' ? '请本人在 Flow Music 选择同一个 Google 账号并授权。' : '请本人确认 Google 登录。');
        }
        if (enrolled[pool] && !enrolled[pool].includes(account.id)) return show('unknown', '此账号未接入该池，请核对账号范围或首次授权。');
        if (notice && notice.state !== 'ok') return show('unknown', '会话待核，请先查额度，无需自动重登。');
        if (!notice && result === 'unknown') return show('unknown', '请查看登录终端的提示并核对额度和权限。');
        if (!notice && result === 'verified' && !['notebook', 'aistudio'].includes(pool)
            && Date.now() - Date.parse(checkedAt) < 30 * 60_000) return show('verified', '登录时只读检查通过，使用前仍需核对额度和权限。');
        return show('configured', pool === 'notebook' ? '沿用已启用的 Google 账号，请先查 Notebook 用量，首次条款由本人处理。'
          : '仅确认本机配置，请先查额度和权限。');
      });
      return { accountId: names.name(account.id), enabled: account.enabled, checkedAt, pools: summary };
    }),
    next: rows.some(a => a.enabled) ? '可以说「查六个池的额度和使用限制」。登录检查不保证当前可生成。' : '请先核对本机账号开关。',
  };
}
