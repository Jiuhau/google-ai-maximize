// Which remote conversations this service opened, and which of them may be deleted.
// Only the service's own records count. See docs/cleanup.md.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { accountReader } from './access/accounts.js';
import { chatId } from './browser/session.js';
import { definitions } from './contracts.js';
import { directFeatures } from './direct/registry.js';

// The operations that open a new conversation. All others read or continue an existing one, and
// `schedule list` also reports conversations the user opened on the web, so it proves nothing.
const creating = {
  'gemini.chat': ['new'],
  'gemini.search': ['search'],
  'gemini.analyze': ['analyze'],
  'gemini.research': ['run'],
  'gemini.agent': ['start'],
  'gemini.schedule': ['create'],
  ...Object.fromEntries(Object.values(directFeatures).map(feature => [feature.name, feature.operations])),
};
// Operations whose reported turn ID is the reply to their own message. A result read back later
// (research, audio, video, agent) can name a turn someone added on the web: it vouches for nothing.
const answering = {
  'gemini.chat': ['new', 'continue'],
  'gemini.search': ['search'],
  'gemini.analyze': ['analyze', 'followUp'],
  'gemini.research': ['followUp'],
  ...Object.fromEntries(Object.values(directFeatures).filter(feature => !feature.deferred)
    .map(feature => [feature.name, feature.operations])),
};
// Results that can outlive their task: the ID naming one, and the field telling how far it got.
const longRunning = {
  'gemini.research': ['researchId', 'researchState'],
  'gemini.agent': ['agentId', 'agentState'],
  'gemini.podcast': ['podcastId', 'podcastState'],
  'gemini.music': ['musicId', 'mediaState'],
  'gemini.video': ['videoId', 'mediaState'],
};
// Anything else (running, awaiting confirmation, unknown...) may still produce something.
const ended = ['completed', 'failed', 'cancelled'];
const maxIds = 100;
const maxRangeMs = 7 * 24 * 60 * 60 * 1000;
const timeText = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/;

export class CleanupError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

// Local wall-clock time with its offset, e.g. 2026-12-22T21:05:11+08:00.
export function localTime(value) {
  const date = new Date(value);
  const pad = number => String(number).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    + (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
}

// A selector picks conversations by ID, or by account and time span. There is deliberately no
// "everything": deleting needs one of the two.
export function parseSelector(selector, { apply = false } = {}) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)
      || Object.keys(selector).some(key => !['ids', 'accountId', 'from', 'to'].includes(key))) {
    throw new CleanupError('范围只能用对话号（ids），或账号加时间段（accountId、from、to）。');
  }
  const { ids, accountId, from, to } = selector;
  if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > maxIds || !ids.every(chatId))) {
    throw new CleanupError('对话号列表无效，一次 1 到 ' + maxIds + ' 个。');
  }
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
    throw new CleanupError('账号别名无效。');
  }
  const [start, end] = [from, to].map(value => {
    if (value === undefined) return undefined;
    const time = typeof value === 'string' && timeText.test(value) ? Date.parse(value) : NaN;
    if (!Number.isFinite(time)) throw new CleanupError('时间要写成 2026-01-31T21:00 或带时区的 2026-01-31T21:00:00+08:00。');
    return time;
  });
  if (ids !== undefined && (start !== undefined || end !== undefined)) {
    throw new CleanupError('对话号列表和时间段只能选一种。');
  }
  if (start !== undefined && end !== undefined && start > end) throw new CleanupError('开始时间晚于结束时间。');
  if (apply && ids === undefined) {
    if (accountId === undefined || start === undefined || end === undefined) {
      throw new CleanupError('真删必须指定范围：--ids 对话号列表，或 --account 加 --from 和 --to。不提供全部删除。');
    }
    if (end - start > maxRangeMs) throw new CleanupError('按时间段删除一次最多 7 天。');
  }
  return { ids: ids && new Set(ids), accountId, start, end };
}

function readDatabase(home, name, work) {
  const file = path.join(home, name);
  if (!existsSync(file)) throw new CleanupError('找不到服务记录 ' + name + '，请确认 GAM_HOME 指向服务的数据目录。');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    const has = table => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    return work(table => has(table) ? db.prepare('SELECT * FROM ' + table).all() : []);
  } finally {
    db.close();
  }
}

function json(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

// The receipt written around one send: no conversation before it, a new one bound after it.
function openedByReceipt(home, taskId) {
  const key = createHash('sha256').update(taskId).digest('hex');
  const load = suffix => {
    try {
      const record = JSON.parse(readFileSync(path.join(home, 'gemini-receipts', key + suffix), 'utf8'));
      return record?.taskId === taskId ? record : undefined;
    } catch { return undefined; }
  };
  const attempt = load('.json');
  const bound = attempt?.externalConversationId === null && load('.remote.json');
  return bound && chatId(bound.externalConversationId) ? bound.externalConversationId : undefined;
}

function inventory(home) {
  const tasks = readDatabase(home, 'tasks.sqlite', rows => rows('tasks').map(row => json(row.data)))
    .filter(task => task?.tool?.startsWith('gemini.'));
  const tables = readDatabase(home, 'gemini.sqlite', rows => Object.fromEntries(
    ['owners', 'conversations', 'analyses', 'objects', 'pending', 'awaited', 'removals'].map(name => [name, rows(name)])));

  const entries = new Map();
  const entry = (accountId, externalId) => {
    const key = JSON.stringify([accountId, externalId]);
    if (!entries.has(key)) {
      entries.set(key, { id: externalId, accountId, createdAt: undefined, lastActivityAt: undefined,
        tools: new Set(), prompt: undefined, turnIds: new Set(), taskIds: new Set() });
    }
    return entries.get(key);
  };

  // 1. Conversations a task of this service opened.
  const receipts = new Map();
  for (const task of tasks) {
    if (!task.accountId || !creating[task.tool]?.includes(task.input?.operation)) continue;
    const cid = openedByReceipt(home, task.id);
    if (!cid) continue;
    receipts.set(task.id, cid);
    const found = entry(task.accountId, cid);
    found.tools.add(task.tool);
    if (!found.createdAt || task.createdAt < found.createdAt) {
      found.createdAt = task.createdAt;
      const prompt = task.input.prompt ?? task.input.query ?? task.input.topic ?? task.input.goal;
      if (typeof prompt === 'string') found.prompt = prompt.replace(/\s+/g, ' ').trim().slice(0, 40);
    }
  }
  // 2. Chat and analysis bindings, which only a new submission of this service creates.
  const analyses = new Set(tables.analyses.map(row => row.id));
  const localIds = new Map();
  for (const row of tables.conversations) {
    localIds.set(row.id, row.externalId);
    const found = entry(row.accountId, row.externalId);
    found.tools.add(analyses.has(row.id) ? 'gemini.analyze' : 'gemini.chat');
    found.turnIds.add(row.turnId);
  }

  const objects = tables.objects.map(row => ({ ...row, meta: json(row.metadata) ?? {} }));
  for (const object of objects) localIds.set(object.id, object.meta.externalConversationId ?? object.externalId);
  return { tables, tasks, receipts, entries: [...entries.values()], objects, localIds };
}

// Every conversation a task points at: what it reported, what its receipt bound, what it was asked about.
function touched(task, { receipts, localIds }) {
  const values = [...Object.values(task.input ?? {}), ...Object.values(task.progress ?? {})];
  return new Set([task.result?.externalConversationId, task.progress?.externalConversationId,
    receipts.get(task.id), ...values.map(value => localIds.get(value))].filter(Boolean));
}

/**
 * Read-only. Returns the recorded conversations matching the selector, each with the reason it
 * may not be deleted if there is one, plus the requested IDs this service has no record of.
 */
export function planCleanup(home, selector = {}, options) {
  const { ids, accountId, start, end } = parseSelector(selector, options);
  const records = inventory(home);
  const { tables, tasks, objects, entries } = records;
  const { accounts } = accountReader(home, definitions)();
  const owners = new Map(tables.owners.map(row => [row.accountId, row.fingerprint]));

  const busy = new Set();
  const unresolved = new Set();
  const openSchedules = new Set();
  // Reported, not acted on: a request whose outcome was never settled. Deleting by hand stays
  // allowed, the automatic sweep leaves these alone. See auto-cleanup.js.
  const uncertain = new Set();
  // Long-running results by conversation: open once seen unfinished, closed once seen ended.
  const open = new Map();
  const closed = new Set();
  // One conversation can hold several audio overviews; the other kinds have one each.
  const note = (cid, tool, item, state) => {
    if (!state) return;
    const key = JSON.stringify([cid, tool, tool === 'gemini.podcast' ? item : '']);
    if (ended.includes(state)) closed.add(key);
    else open.set(key, cid);
  };
  const pending = new Set(tables.pending.map(row => row.taskId));
  // A reply still being fetched from its conversation.
  for (const row of tables.awaited) unresolved.add(row.externalId);
  for (const task of tasks) {
    const cids = touched(task, records);
    for (const cid of cids) {
      if (['queued', 'running'].includes(task.status)) busy.add(cid);
      if (pending.has(task.id)) unresolved.add(cid);
      if (task.remoteState === 'unknown') uncertain.add(cid);
    }
    for (const found of entries) {
      if (!cids.has(found.id) || found.accountId !== task.accountId) continue;
      found.taskIds.add(task.id);
      // When this conversation was last worked on, which is what the delay before an automatic
      // deletion counts from.
      const at = task.updatedAt ?? task.createdAt;
      if (typeof at === 'string' && !(found.lastActivityAt >= at)) found.lastActivityAt = at;
      if (longRunning[task.tool]) {
        const [id, field] = longRunning[task.tool];
        note(found.id, task.tool, task.result?.[id] ?? task.progress?.[id] ?? task.input?.[id],
          task.result?.[field] ?? task.progress?.[field]);
      }
      if (answering[task.tool]?.includes(task.input?.operation) && task.result?.turnId) {
        found.turnIds.add(task.result.turnId);
      }
      // A created task whose schedule cannot be found again may still be waiting to run.
      if (task.tool === 'gemini.schedule' && task.input?.operation === 'create' && task.status === 'succeeded'
          && !objects.some(object => object.id === task.result?.scheduleId)) openSchedules.add(found.id);
    }
  }
  for (const object of objects) {
    const cid = object.meta.externalConversationId;
    if (object.tool === 'gemini.schedule' && cid && object.meta.state !== 'deleted') openSchedules.add(cid);
    // The service's own record of research and agent tasks holds the last state it read.
    if (['gemini.research', 'gemini.agent'].includes(object.tool)) note(cid, object.tool, '', object.meta.state);
  }
  const undelivered = new Set(objects.filter(object => object.meta.undelivered)
    .map(object => object.meta.externalConversationId));
  const unfinished = new Set([...open].filter(([key]) => !closed.has(key)).map(([, cid]) => cid));

  function judge(found) {
    const removal = tables.removals.find(row => row.accountId === found.accountId && row.externalId === found.id);
    if (removal?.deletedAt) return { status: 'deleted', reason: '已于 ' + localTime(removal.deletedAt) + ' 删除' };
    const skip = reason => ({ status: 'skipped', reason });
    const account = accounts.find(item => item.id === found.accountId);
    if (!account) return skip('账号已不在配置里');
    if (account.transport !== 'gemini-webapi') return skip('只支持直连账号');
    if (!account.enabled) return skip('账号已停用');
    if (!account.identity || owners.get(account.id) !== createHash('sha256').update(account.identity).digest('hex')) {
      return skip('账号绑定和服务记录对不上');
    }
    if (entries.some(other => other !== found && other.id === found.id)) return skip('同一对话号记在多个账号下');
    if (busy.has(found.id)) return skip('还有任务在用这个对话');
    if (unresolved.has(found.id)) return skip('有结果未决的请求，先核对');
    if (openSchedules.has(found.id)) return skip('对话里的定时任务还没删除');
    if (undelivered.has(found.id)) return skip('成品还没取到本机，先用 get 回读');
    if (unfinished.has(found.id)) return skip('长任务还没有最终结果，先用 get 回读');
    return { status: 'deletable', attempted: Boolean(removal) };
  }

  const selected = entries.filter(found => {
    if (accountId !== undefined && found.accountId !== accountId) return false;
    if (ids) return ids.has(found.id);
    if (start === undefined && end === undefined) return true;
    // Without a creating task there is no creation time: only an explicit ID selects it.
    const created = Date.parse(found.createdAt);
    return Number.isFinite(created) && !(created < start) && !(created > end);
  });
  return {
    conversations: selected
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
      .map(found => ({ id: found.id, accountId: found.accountId, createdAt: found.createdAt,
        lastActivityAt: found.lastActivityAt ?? found.createdAt, uncertain: uncertain.has(found.id),
        tools: [...found.tools].sort(), prompt: found.prompt, turnIds: [...found.turnIds],
        taskIds: [...found.taskIds], ...judge(found) })),
    notRecorded: ids ? [...ids].filter(id => !selected.some(found => found.id === id)) : [],
  };
}

// What a person reads: no local turn or task identifiers.
export function cleanupReport(plan, extra) {
  // `auto` is there only once the automatic sweep is on; see auto-cleanup.js.
  // `notSent` marks a deletion that never reached Google; `auto` is there only once the
  // automatic sweep is on. See auto-cleanup.js.
  const conversations = plan.conversations.map(({ id, accountId, createdAt, tools, prompt, status, reason, auto, notSent }) =>
    ({ id, account: accountId, createdAt: createdAt && localTime(createdAt), tools, prompt, status, reason,
      ...(notSent && { notSent: true }), ...(auto && { auto }) }));
  const summary = {};
  for (const { status } of conversations) summary[status] = (summary[status] ?? 0) + 1;
  return { ...extra, conversations, notRecorded: plan.notRecorded, summary };
}

// `deletedAt` stays empty while a deletion was sent but not confirmed by reading back.
export function recordRemoval(home, accountId, externalId, deletedAt = null) {
  const db = new DatabaseSync(path.join(home, 'gemini.sqlite'), { timeout: 5000 });
  try {
    db.prepare('INSERT INTO removals VALUES (?,?,?,?) ON CONFLICT(accountId,externalId)'
      + ' DO UPDATE SET deletedAt=excluded.deletedAt')
      .run(accountId, externalId, new Date().toISOString(), deletedAt);
  } finally {
    db.close();
  }
}
