import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// One instance per pool under the service's exclusive instance lock. Serialize
// admission, not long-running work already in flight.
export function submissionGate(home, pool, { now = Date.now, wait = delay } = {}) {
  const file = join(home, pool + '-submissions.json');
  let tail = Promise.resolve();
  let state = {};
  let damaged = false;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
    if (![state.next, state.until].every(n => Number.isSafeInteger(n) && n >= 0 && n <= now() + 24 * 60 * 60_000)) damaged = true;
  } catch (error) { damaged = error.code !== 'ENOENT'; }

  function save(next, until = 0) {
    state = { next, until };
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* keep the in-memory hold */ }
      return false;
    }
  }

  function reason() {
    if (damaged) return '无法读取提交间隔记录，已暂停发送。请检查数据目录权限和记录后再启动服务。';
    if (state.until > now()) return 'Google 要求验证或拒绝访问，整个池暂停到 '
      + new Date(state.until).toLocaleString('zh-CN') + '。请先核对原任务，不要换号重发。';
  }

  function check() {
    const message = reason();
    if (message) throw Object.assign(Error(message), { code: 'VERIFICATION_REQUIRED', statusCode: 409, remoteState: 'notStarted' });
  }

  function refused(error) {
    if (error.code === 'VERIFICATION_REQUIRED' || pool === 'aistudio' && error.code === 'PERMISSION_DENIED') {
      const saved = save(state.next ?? 0, now() + 60 * 60_000);
      error.message += reason() + (saved ? '' : '暂停记录未保存，请检查数据目录权限，暂停期间不要重启。');
    }
    throw error;
  }

  async function run(signal, work, prepare) {
    check();
    let before;
    try { before = await prepare?.(); } catch (error) { refused(error); }
    const prior = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    try {
      await prior;
      check();
      signal?.throwIfAborted();
      const remaining = state.next - now();
      if (remaining > 0) await wait(remaining, undefined, { signal });
      signal?.throwIfAborted();
      check();
      if (!save(now() + 3000)) throw Object.assign(Error('提交间隔无法保存，未发送。请检查数据目录写入权限。'),
        { remoteState: 'notStarted', statusCode: 503 });
    } finally { release(); }
    try { return await work(before); } catch (error) { refused(error); }
  }

  return { check, run, report(rows) {
    const message = reason();
    return message ? rows.map(row => ({ ...row, paused: true, reason: message,
      ...(!damaged && { pausedUntil: new Date(state.until).toISOString() }) })) : rows;
  } };
}
