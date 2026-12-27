import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A Chinese display name can never become a new SDK profile (IDs are ASCII).
export const validName = value => typeof value === 'string' && value.normalize('NFKC') === value
  && /^[\p{Script=Han}a-zA-Z0-9_][\p{Script=Han}a-zA-Z0-9_-]{0,31}$/u.test(value) && /\p{Script=Han}/u.test(value);
const key = s => s.normalize('NFKC').toLowerCase();
const ambiguous = '本机账号名重复或无效，请核对账号清单，改用唯一的中文名。';

export function directory(accounts) {
  const ids = new Map();
  const names = new Map();
  for (const { id, displayName } of accounts) {
    for (const value of displayName === undefined ? [id] : [id, displayName]) {
      if (ids.has(key(value))) throw Error(ambiguous);
      ids.set(key(value), id);
    }
    if (displayName !== undefined) {
      if (!validName(displayName)) throw Error(ambiguous);
      names.set(id, displayName);
    }
  }
  return {
    name: id => names.get(id) ?? id,
    resolve(value) {
      const id = ids.get(key(value));
      if (id && id !== value && names.get(id) !== value && !/^[A-Za-z0-9_-]+$/.test(value)) {
        throw Error('账号名写法不一致，请按账号清单原样输入。');
      }
      if (!id && validName(value)) throw Error('本机没有这个中文名，请用 gmax accounts 核对。');
      return id ?? value;
    },
    show(row) {
      const name = names.get(row.accountId ?? row.id);
      return name ? { displayName: name, ...row } : row;
    },
  };
}

export function localNames(home) {
  if (!home) return directory([]);
  try {
    return directory(JSON.parse(readFileSync(join(home, 'accounts.json'), 'utf8').replace(/^\uFEFF/, '')).accounts);
  } catch (error) {
    if (error.code === 'ENOENT') return directory([]);
    throw Error('本机账号清单无法读取或名字有冲突，请检查账号配置和读取权限。');
  }
}
