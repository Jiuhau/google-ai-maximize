import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const hour = 60 * 60_000;
// Covers a 30 minute worker, its balance check and the whole refusal pause.
const recoveryWindow = 95 * 60_000;

// One instance per pool under the service's exclusive instance lock. Serialize
// admission, not long-running work already in flight.
export function submissionGate(home, pool, { now = Date.now, wait = delay, rename = renameSync, inspectOnly = false } = {}) {
  // CLI help builds schemas without opening a data directory.
  const file = home && join(home, pool + '-submissions.json');
  let tail = Promise.resolve();
  let state = { next: 0, until: 0 };
  let damaged = false;
  let active = 0;
  function restore() {
    if (!file) return;
    try {
      state = JSON.parse(readFileSync(file, 'utf8'));
      const times = [state.next, state.until, state.pendingUntil ?? 0];
      if (!times.every(n => Number.isSafeInteger(n) && n >= 0 && n <= now() + 24 * hour)) damaged = true;
      // A live worker is not a crash. Only the next owner of the service lock
      // interprets a leftover marker, never the read-only doctor.
      if (!damaged && !inspectOnly && state.pendingUntil > state.until) {
        state.until = state.pendingUntil;
        state.recovery = true;
        delete state.pendingUntil;
        save();
      }
    } catch (error) { damaged = error.code !== 'ENOENT'; }
  }
  restore();

  function save() {
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      rename(tmp, file);
      return true;
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* keep the in-memory hold */ }
      return false;
    }
  }

  function reason() {
    if (damaged) return '无法读取提交间隔记录，已暂停发送。请检查数据目录权限和记录后再启动服务。';
    if (state.until > now()) return (state.recovery ? '上次检查或提交未能保存最终状态' : 'Google 要求验证或拒绝访问')
      + '，整个池暂停到 ' + new Date(state.until).toLocaleString('zh-CN') + '。请先核对原任务，不要换号重发。';
  }

  function check() {
    const message = reason();
    if (message) throw Object.assign(Error(message), { code: 'VERIFICATION_REQUIRED', statusCode: 409, remoteState: 'notStarted' });
  }

  // Record before starting I/O. Never let a concurrent success clear another
  // worker's marker or shorten a refusal. Reads skip the submission queue.
  async function observe(work, sending = false) {
    if (!file || damaged || inspectOnly) {
      check();
      throw Error('只读诊断不能发起请求。');
    }
    const old = state;
    state = { ...state, pendingUntil: now() + recoveryWindow };
    if (sending) state.next = now() + 3000;
    if (!save()) {
      state = old;
      throw Object.assign(Error('无法保存请求保护记录，未发送。请检查数据目录写入权限。'),
        { remoteState: 'notStarted', statusCode: 503 });
    }
    active++;
    let refusal;
    try {
      return await work();
    } catch (error) {
      if (error.code === 'VERIFICATION_REQUIRED' || pool === 'aistudio' && error.code === 'PERMISSION_DENIED') {
        // Concurrent denials and further quota reads share the same pause.
        const at = now();
        if (state.until <= at) {
          state.until = at + hour;
          state.recovery = false;
        }
        refusal = error;
        error.message += reason();
      }
      throw error;
    } finally {
      active--;
      if (!active) delete state.pendingUntil;
      if (!save() && refusal) refusal.message += '暂停记录写入失败，请检查数据目录权限。重启后按未决记录保守暂停。';
    }
  }

  async function run(signal, work, prepare) {
    check();
    // Flow preparation uses observe() itself. Do not count a refusal twice.
    const before = await prepare?.();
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
      return observe(() => work(before), true);
    } finally { release(); }
  }

  return { check, run, observe, report(rows) {
    const message = reason();
    return message ? rows.map(row => ({ ...row, paused: true, reason: message,
      ...(!damaged && { pausedUntil: new Date(state.until).toISOString() }) })) : rows;
  } };
}
