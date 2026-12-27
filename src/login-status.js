import { directory, localNames } from './account-names.js';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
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
      if (record.code === 'OK') return '上次登录检查通过';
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
