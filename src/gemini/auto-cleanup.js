// Letting the service delete the web conversations it opened once nobody needs them any more.
// Off unless the owner turns it on; while it is off nothing here queues, writes or sends.
// Deleting reuses the manual cleanup path in full, judgement included. See docs/cleanup.md.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replace } from '../aistudio-accounts.js';
import { localTime, planCleanup } from './cleanup.js';

const settingsFile = home => join(home, 'gemini-auto-cleanup.json');
const stateFile = home => join(home, 'gemini-auto-cleanup-state.json');

// Long enough that a caller can still follow up on the same conversation the next day.
export const defaultDelayMinutes = 24 * 60;
export const maxDelayMinutes = 7 * 24 * 60;
// One sweep deletes at most this many, the same ceiling the gateway puts on a manual batch.
export const perRound = 10;
// A deletion that did not go through waits, then waits longer, and is given up on in the end.
// The owner can still delete it by hand, and the preview says so. A conversation the rules
// turned down behind the queue counts the same way: asking Google about it every minute for
// ever would be worse than leaving it alone.
export const retryDelaysMinutes = [10, 30, 120, 360];
export const maxAttempts = retryDelaysMinutes.length;
// A batch that never reached Google is different: nothing was learnt about the conversation,
// so it is not counted as an attempt. An account can be busy for hours and still come back.
export const notSentDelayMinutes = retryDelaysMinutes[0];
const sweepEveryMs = 60_000;

// Conversations that are never swept, whatever their state: a reminder lives on past the request
// that made it, and an agent run may have acted outside Gemini. Deleting either by hand stays
// possible; doing it unasked could take away something still in use.
const keptTools = new Set(['gemini.schedule', 'gemini.agent']);

const stateKey = (accountId, id) => JSON.stringify([accountId, id]);

export function autoCleanupSettings(home) {
  try {
    const saved = JSON.parse(readFileSync(settingsFile(home), 'utf8'));
    const minutes = saved?.delayMinutes;
    return {
      enabled: saved?.enabled === true,
      delayMinutes: Number.isInteger(minutes) && minutes >= 0 && minutes <= maxDelayMinutes
        ? minutes : defaultDelayMinutes,
    };
  } catch {
    return { enabled: false, delayMinutes: defaultDelayMinutes };
  }
}

export function autoCleanupStatus(home) {
  const { enabled, delayMinutes } = autoCleanupSettings(home);
  return { autoCleanup: enabled ? 'on' : 'off', deleteAfterMinutes: delayMinutes };
}

/** Turns the sweep on or off, or changes the delay, leaving the other setting as it was. */
export function setAutoCleanup(home, change) {
  const current = autoCleanupSettings(home);
  const next = { ...current, ...change };
  if (!Number.isInteger(next.delayMinutes) || next.delayMinutes < 0 || next.delayMinutes > maxDelayMinutes) {
    throw new Error('延时要写成 0 到 ' + maxDelayMinutes + ' 之间的整数分钟。');
  }
  // Off with the default delay is how the service ships, and then no file is kept at all.
  if (!next.enabled && next.delayMinutes === defaultDelayMinutes) rmSync(settingsFile(home), { force: true });
  else replace(settingsFile(home), next);
  return autoCleanupStatus(home);
}

function readState(home) {
  try {
    const saved = JSON.parse(readFileSync(stateFile(home), 'utf8'));
    return { entries: saved?.entries && typeof saved.entries === 'object' ? saved.entries : {},
      lastSweep: saved?.lastSweep };
  } catch {
    return { entries: {}, lastSweep: undefined };
  }
}

/**
 * Read-only. Says of every conversation in a plan whether the sweep would take it, and when.
 * `never`: out of scope for good. `waiting`: the manual rules say not yet, with their reason.
 * `queued`: counting down. `due`: this sweep takes it. `gaveUp`: tried often enough.
 */
export function annotateAuto(home, plan, { now = Date.now(), settings = autoCleanupSettings(home),
  state = readState(home) } = {}) {
  // Off means off: nothing is queued, so there is nothing to say about any line.
  if (!settings.enabled) return plan;
  const delayMs = settings.delayMinutes * 60_000;
  const judge = item => {
    if (item.status === 'deleted') return undefined;
    const kept = item.tools?.find(tool => keptTools.has(tool));
    if (kept) return { state: 'never', reason: kept + ' 建的对话不自动删，需要时手动删。' };
    if (item.uncertain) return { state: 'never', reason: '有结果不明的请求指向它，不自动删。' };
    if (item.status !== 'deletable') return { state: 'waiting', reason: item.reason };
    const last = Date.parse(item.lastActivityAt);
    if (!Number.isFinite(last)) return { state: 'never', reason: '没有记到最后活动时间，不自动删。' };
    const record = state.entries[stateKey(item.accountId, item.id)];
    const attempts = Number.isInteger(record?.attempts) ? record.attempts : 0;
    const extra = { ...(attempts && { attempts }), ...(record?.reason && { lastFailure: record.reason }) };
    if (attempts >= maxAttempts) {
      return { state: 'gaveUp', ...extra, reason: '自动删除失败 ' + attempts + ' 次，不再重试，需要时手动删。' };
    }
    const waited = Date.parse(record?.at);
    // Records written before the wait was stored keep the old schedule, read off the attempts.
    const wait = Number.isInteger(record?.waitMinutes) ? record.waitMinutes
      : attempts ? retryDelaysMinutes[attempts - 1] : 0;
    const due = Math.max(last + delayMs, Number.isFinite(waited) ? waited + wait * 60_000 : 0);
    return { state: due > now ? 'queued' : 'due', dueAt: localTime(due), ...extra };
  };
  const conversations = plan.conversations.map(item => {
    const auto = judge(item);
    return auto ? { ...item, auto } : item;
  });
  return { ...plan, conversations };
}

/** The conversations this round would delete, oldest due first, up to the per-round ceiling. */
export function dueNow(plan) {
  return plan.conversations.filter(item => item.auto?.state === 'due')
    .sort((a, b) => String(a.auto.dueAt).localeCompare(String(b.auto.dueAt)) || a.id.localeCompare(b.id))
    .slice(0, perRound);
}

/** What the preview puts above the list, so the owner can see the queue without the service. */
export function autoCleanupSummary(home, plan, options) {
  const status = autoCleanupStatus(home);
  if (status.autoCleanup !== 'on') return status;
  const count = state => plan.conversations.filter(item => item.auto?.state === state).length;
  const next = plan.conversations.filter(item => item.auto?.state === 'queued')
    .map(item => item.auto.dueAt).sort()[0];
  const { lastSweep } = options?.state ?? readState(home);
  return { ...status, due: count('due'), queued: count('queued'), gaveUp: count('gaveUp'),
    ...(next && { nextDueAt: next }), ...(lastSweep && { lastSweep }) };
}

/**
 * One round: reads the records, deletes what is due through the ordinary cleanup path, and notes
 * what came of each. Returns without reading or writing anything while the setting is off.
 */
export async function sweepAutoCleanup(home, removeConversations, { now = Date.now() } = {}) {
  const settings = autoCleanupSettings(home);
  if (!settings.enabled) return { autoCleanup: 'off' };
  const state = readState(home);
  const plan = annotateAuto(home, planCleanup(home), { now, settings, state });
  const due = dueNow(plan);
  if (!due.length) return { autoCleanup: 'on', deleted: 0, failed: 0, skipped: 0 };
  // The service re-judges every one of them behind the account queue, these rules included,
  // before it deletes anything.
  const report = await removeConversations({ ids: due.map(item => item.id) }, { auto: true, now });
  const at = new Date(now).toISOString();
  const outcome = { deleted: 0, failed: 0, skipped: 0 };
  for (const item of report.conversations ?? []) {
    const key = stateKey(item.account, item.id);
    const attempts = Number.isInteger(state.entries[key]?.attempts) ? state.entries[key].attempts : 0;
    if (item.status === 'deleted') {
      outcome.deleted += 1;
      delete state.entries[key];
    } else if (item.notSent) {
      outcome.failed += 1;
      state.entries[key] = { status: 'failed', reason: item.reason, at, attempts,
        waitMinutes: notSentDelayMinutes };
    } else {
      const next = attempts + 1;
      outcome[item.status === 'failed' ? 'failed' : 'skipped'] += 1;
      state.entries[key] = { status: item.status, reason: item.reason, at, attempts: next,
        waitMinutes: retryDelaysMinutes[Math.min(next, maxAttempts) - 1] };
    }
  }
  // Records of conversations no longer on the books would pile up otherwise.
  const known = new Set(plan.conversations.map(item => stateKey(item.accountId, item.id)));
  for (const key of Object.keys(state.entries)) if (!known.has(key)) delete state.entries[key];
  replace(stateFile(home), { entries: state.entries, lastSweep: { at: localTime(now), ...outcome } });
  return { autoCleanup: 'on', ...outcome };
}

/**
 * Runs for as long as the service does. Each round costs two local database reads, and only
 * while the setting is on; off, it reads one small file and stops there.
 */
export function watchAutoCleanup(home, removeConversations, { everyMs = sweepEveryMs } = {}) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // A sweep is maintenance: a failure waits for the next round rather than reaching anyone.
    Promise.resolve().then(() => sweepAutoCleanup(home, removeConversations))
      .catch(() => {}).finally(() => { running = false; });
  }, everyMs);
  timer.unref();
  return { close: () => clearInterval(timer) };
}
