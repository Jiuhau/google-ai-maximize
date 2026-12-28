import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import * as login from './login-status.js';
import { notebookPrices } from './quota-status.js';

const digest = value => createHash('sha256').update(value).digest('hex');

// A checkpoint alone may describe a failed login or a different pool.
// Match the final receipt, including the current binding, before using it.
function receipt(home, account) {
  try {
    const path = join(home, 'direct', digest(account.id));
    const checkpoint = JSON.parse(readFileSync(path + '.login.json', 'utf8'));
    const time = Date.parse(checkpoint.time);
    if (checkpoint.account !== account.id || !(time <= Date.now())) return;
    if (checkpoint.code === 'INTERRUPTED') return { time, interrupted: true };
    const data = JSON.parse(readFileSync(path + '.login-pools.json', 'utf8'));
    if (data.time === checkpoint.time && data.binding === digest(account.identity)) {
      return { time, pools: data.pools };
    }
  } catch { /* No attributable evidence. */ }
}

const passive = pool => pool === 'notebook' || pool === 'aistudio';

export function quotaLogins(home, store) {
  const read = home && accountReader(home, definitions);
  const before = read?.().accounts ?? [];
  return (readings, notices) => {
    const current = read?.().accounts ?? [];
    const stable = new Map(current.filter(a => a.enabled && a.transport === 'gemini-webapi'
      && before.some(b => b.enabled && b.id === a.id && b.identity === a.identity)).map(a => [a.id, a]));
    const receipts = new Map();
    const evidence = id => {
      if (!receipts.has(id) && stable.has(id)) receipts.set(id, receipt(home, stable.get(id)));
      return receipts.get(id);
    };
    const observed = new Map();
    for (const { id: pool, shown, note } of readings) {
      for (const [index, row] of shown.entries()) {
        const { accountId } = row;
        if (!row.enabled) continue;
        if (!stable.has(accountId) && before.some(a => a.id === accountId && a.transport === 'gemini-webapi')) {
          shown[index] = { accountId, enabled: false, usable: false, reason: '账号绑定或开关变化，请核对原账号后重新查询。' };
          continue;
        }
        if (!passive(pool) || !stable.has(accountId)) continue;
        // The six-pool login module also tracks failed permission checks in
        // memory. Consult its local summary, never launch another probe.
        if (login.loginStatus) {
          const summary = login.loginStatus({ home, store }, accountId).accounts[0];
          const check = summary?.pools.find(item => item.pool === pool);
          if (!['verified', 'configured'].includes(check?.state)) {
            row.reason ??= check?.next ?? '请核对原账号和该池权限。';
            row.usable = false;
          }
        }
        const last = evidence(accountId);
        const state = last?.pools?.[pool];
        if (pool === 'notebook' && !row.reason && !row.error && !note && row.windows?.length === 2 && notebookPrices(row) !== null) {
          observed.set(accountId, Date.parse(row.observedAt));
        }
        if (last?.interrupted || (['authorizationRequired', 'unknown'].includes(state)
            && !(pool === 'notebook' && observed.get(accountId) > last.time))) {
          row.reason ??= '请本人核对登录终端的检查结果和该池授权，不自动重登。';
          row.usable = false;
        }
      }
    }
    return notices.filter(alert => {
      const { pool, accountId, state } = alert;
      if (!readings.some(r => r.id === pool)) return false;
      // These pools have no scheduled probe. Silence is neither a failure nor verification.
      if (state === 'unknown' && passive(pool)) return Boolean(alert.reason || alert.error);
      if (state === 'ok') return true;
      const since = Date.parse(alert.checkedAt);
      const last = evidence(accountId);
      if (last?.interrupted) return true;
      if (pool === 'notebook' && observed.get(accountId) > since) return false;
      return !(last?.time > since && last.pools?.[pool] === 'verified');
    }).sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  };
}
