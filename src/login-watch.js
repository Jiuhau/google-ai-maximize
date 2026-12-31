import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loginTime, sessionChecked } from './login-status.js';
import { venvPython } from './platform.js';

const names = { notebook: 'Notebook', gemini: 'Gemini', flow: 'Flow', flowmusic: 'Flow Music', aimode: 'AI Mode', aistudio: 'AI Studio' };
const period = 15 * 60_000;
const filename = home => join(home, 'login-alerts.json');
const key = (pool, id) => JSON.stringify([pool, id]);
const messages = {
  loginRequired: '上次确认登录失效，尚未确认恢复。请跟我说「登录」，或运行 gmax login。',
  refreshNeeded: '本机保存的会话需要刷新，下次使用自动检查，暂时不用重新登录',
  unknown: '无法确认登录状态。下次使用时会再检查。',
  ok: '检查时登录有效。',
};

export function loginNotices(home, accountId) {
  try {
    const rows = JSON.parse(readFileSync(filename(home), 'utf8'));
    return rows.filter(row => Object.hasOwn(names, row.pool) && Object.hasOwn(messages, row.state)
      && typeof row.accountId === 'string' && (!accountId || row.accountId === accountId)
      && Number.isFinite(Date.parse(row.checkedAt))).map(row => {
      const { pool, accountId, checkedAt } = row;
      // Legacy alerts mixed saved-session failures with worker failures.
      const ambiguous = row.state === 'loginRequired' && row.confirmed !== true
        && ['aimode', 'flow', 'gemini'].includes(pool);
      const expired = row.state !== 'loginRequired' && (Date.now() - Date.parse(checkedAt) > 2 * period
        || loginTime(home, accountId) > Date.parse(checkedAt));
      const state = ambiguous || expired ? 'unknown' : row.state;
      return { pool, accountId, state, checkedAt, message: messages[state] };
    });
  } catch { return []; }
}

async function probe(home, accountId, pools, signal) {
  const { environmentKeys } = await import('./gemini/direct.js');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
  return new Promise(resolveProbe => {
    const child = execFile(python, ['-I', '-B', join(root, 'direct', 'login_watch.py')], {
      cwd: root, signal, windowsHide: true, timeout: 50_000, maxBuffer: 4096,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => environmentKeys.test(k))),
        GAM_HOME: resolve(home), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    }, (error, out) => {
      try { resolveProbe(error ? {} : JSON.parse(out)); } catch { resolveProbe({}); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ accountId, pools }) + '\n');
  });
}

function accounts(home, store, gemini) {
  const catalog = store.describe();
  const selected = new Map();
  for (const { id: pool, enabled } of catalog.pools) {
    const tool = catalog.tools.find(item => item.pool === pool && item.effective);
    if (!enabled || !tool || !Object.hasOwn(names, pool)) continue;
    const rows = pool === 'gemini'
      ? JSON.parse(readFileSync(join(home, 'accounts.json'), 'utf8').replace(/^\uFEFF/, '')).accounts
      : store.getTool(tool.id)?.poolAccounts?.() ?? [];
    for (const row of rows) {
      if (!row.enabled || !gemini.dedicated(row.id)) continue;
      if (!selected.has(row.id)) selected.set(row.id, new Map());
      selected.get(row.id).set(pool, row[sessionChecked]);
    }
  }
  return selected;
}

export function watchLogins(home, store, gemini, {
  notify = message => console.error(message), read = probe, intervalMs = period,
} = {}) {
  let previous = new Map(loginNotices(home).map(row => [key(row.pool, row.accountId), row]));
  const consumed = new WeakSet();
  const lifetime = new AbortController();
  let running = false;
  async function check() {
    if (running || lifetime.signal.aborted) return;
    running = true;
    try {
      const next = new Map();
      const changes = [];
      const receipts = [];
      for (const [accountId, observations] of accounts(home, store, gemini)) {
        const active = [...observations.keys()].filter(pool => pool !== 'aistudio' && pool !== 'notebook');
        const stamp = loginTime(home, accountId);
        const checkedAt = new Date().toISOString();
        let result = {};
        if (active.length) {
          try { result = await read(home, accountId, active, lifetime.signal); } catch { /* unknown */ }
        }
        if (lifetime.signal.aborted) return;
        for (const [pool, seen] of observations) {
          const id = key(pool, accountId);
          const last = previous.get(id);
          let state = result?.[pool];
          // The worker sees the outcome of automatic retries, unlike the saved-session probe.
          const fresh = seen && !consumed.has(seen) && seen.at >= (Date.parse(last?.checkedAt) || 0)
            && Date.now() - seen.at < 2 * period;
          if (fresh) {
            state = seen.state;
            receipts.push(seen);
          }
          if (stamp !== loginTime(home, accountId) || !['ok', 'loginRequired', 'refreshNeeded'].includes(state)) {
            state = 'unknown';
          }
          const keepFailure = last?.state === 'loginRequired' && ['unknown', 'refreshNeeded'].includes(state);
          if (keepFailure || (last && state === 'unknown' && pool !== 'aistudio')) {
            next.set(id, last);
            continue;
          }
          next.set(id, { pool, accountId, state, checkedAt });
          if (state === 'loginRequired' && last?.state !== state) changes.push(names[pool] + ' 有账号需要重新登录，请运行 gmax status 查看。');
          if (state === 'ok' && last?.state === 'loginRequired') changes.push(names[pool] + ' 有账号已恢复登录。');
        }
      }
      const file = filename(home);
      const saved = [...next.values()].map(({ pool, accountId, state, checkedAt }) =>
        ({ pool, accountId, state, checkedAt, ...(state === 'loginRequired' && { confirmed: true }) }));
      writeFileSync(file + '.tmp', JSON.stringify(saved), { mode: 0o600 });
      renameSync(file + '.tmp', file);
      previous = next;
      receipts.forEach(seen => consumed.add(seen));
      changes.forEach(message => notify(message));
    } catch { /* Preserve the last complete reading on configuration or storage failure. */ }
    finally { running = false; }
  }
  const first = setTimeout(check, Math.min(60_000, intervalMs));
  const timer = setInterval(check, intervalMs);
  first.unref();
  timer.unref();
  return {
    check,
    list: id => loginNotices(home, id),
    close() {
      clearTimeout(first);
      clearInterval(timer);
      lifetime.abort();
    },
  };
}
