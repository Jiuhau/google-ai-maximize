import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { loginTime } from '../../login-status.js';
import { accountReader, activatesSchedule, assess, routes, unavailable, directProbeReason, directSubmissionReason } from './accounts.js';
import { conversations, failure } from './conversations.js';
import { createReceipt } from '../browser/receipt.js';
import { planCleanup, recordRemoval } from '../cleanup.js';
import { annotateAuto } from '../auto-cleanup.js';
import { permissionDiagnostic } from '../browser/session.js';
import { requiresConsent, consumeConsent } from '../consent.js';
import { materials, outputs, references } from './materials.js';
import { published as modelNames } from '../model-names.js';
import { followMedia, nextLook } from './media-follow.js';
import { renderKeys } from '../direct/registry.js';
import { keys } from './objects.js';
import { longrunFollows } from '../longrun/registry.js';
import { boundTools, switchableCodes, switchableNotice } from './failover.js';
import { compare, rank } from './selection.js';
import { quoted, toolLimitMs, toolLimitReached } from '../direct/limits.js';
import { modelChoices } from '../contracts.js';
import { tasksHint, tasksMark, tasksMarkMs } from '../longrun/tasks-link.js';

const displayBudget = 150;
const research = 'gemini.research';
const queries = new Set(['get', 'versions', 'status', 'list', 'history']);
// Replies one account may still be receiving while it already takes the next request. With this
// many open, a further one keeps the account until it is over.
const maxOpenReplies = 3;
// Lookups one account may run beside its other work, each in a worker of its own.
const maxSideReads = 2;
// A side read that turns out to need the account to itself takes its turn after all.
const needsTurn = Symbol('needsTurn');
const states = ['mediaState', 'researchState', 'agentState', 'podcastState'];
// Finished turns that delivered nothing, each with its own reason and next step.
const explained = new Set(['REFUSED', 'TOOL_LIMIT', 'CAPACITY_BUSY', 'NO_DELIVERABLE', 'INCOMPLETE_DELIVERABLE',
  'UNUSABLE_REPLY', 'SEARCH_UNANSWERED']);
// One worker run deletes at most this many, then lets other work on the account continue.
const removalBatch = 10;
// What the worker saw for each conversation, as a result and its explanation.
const removalOutcomes = {
  deleted: ['deleted', '已删除，回读确认读不到了'],
  changed: ['skipped', '对话里有服务记录之外的新内容（可能在网页上接着聊过），没有删'],
  unreadable: ['skipped', '读不到这个对话（可能已在网页上删掉），没有做任何改动'],
  stillPresent: ['failed', '发了删除请求，回读时对话还在'],
  unconfirmed: ['failed', '发了删除请求，回读失败，结果不明；再执行一次即可核对'],
};
// A submission counts as never having reached Google once complete checks found no trace of it
// this long after it was sent, twice this far apart. Google stores a turn only when it is over.
const absentAfterMs = 15 * 60_000;
const absentGapMs = 4 * 60_000;
// A lost reply is looked for this many times at least before the service stops looking.
const lostChecks = 3;
// Results still being made when the submission itself is settled: [state field, value, ID to read back].
const unfinished = [['researchState', 'planning', 'researchId'], ['researchState', 'researching', 'researchId'],
  ['researchState', 'unknown', 'researchId'], ['agentState', 'running', 'agentId'], ['podcastState', 'generating', 'podcastId']];
// Deep research and agent tasks: what the sending operation may end as without having an answer.
const runs = {
  [research]: { operation: 'run', field: 'researchState', open: ['planning', 'researching', 'unknown'], key: 'researchId', what: '这次调研' },
  'gemini.agent': { operation: 'start', field: 'agentState', open: ['running'], key: 'agentId', what: '这个多步任务' },
};
// Music, video and audio overviews: what may still be on the way when the sending request ends.
const rendering = name => Object.hasOwn(renderKeys, name)
  ? { key: renderKeys[name], field: 'mediaState', open: ['generating', 'unknown', 'downloadFailed'] }
  : name === 'gemini.podcast' ? { key: 'podcastId', field: 'podcastState', open: ['generating'] } : undefined;
// Only creating needs Google Tasks; reading and changing existing tasks are left alone.
const createsSchedule = (name, operation) => name === 'gemini.schedule' && operation === 'create';

function scheduleGuard(home, name, input, previous, status) {
  if (!activatesSchedule(name, input.operation)) return;
  const tasks = (previous?.kind ?? input.kind) === 'tasks';
  const dependency = tasks ? 'gemini.agent' : 'gemini.chat';
  if (!status.supportedOperations[dependency]?.includes(tasks ? 'start' : 'new')) {
    throw failure(403, 'Schedule dependency unavailable');
  }
  let db;
  try {
    db = new DatabaseSync(path.join(home, 'tasks.sqlite'), { readOnly: true });
    if (db.prepare("SELECT 1 FROM preferences WHERE kind='tool' AND id=? AND enabled=0").get(dependency)) {
      throw failure(403, 'Disabled');
    }
  } catch {
    throw failure(403, 'Schedule dependency unavailable');
  } finally {
    db?.close();
  }
}

function providerInput(input, previous, origin) {
  const request = structuredClone(input);
  if (previous?.turnId) request.externalConversationId = previous.externalId;
  else {
    if (previous?.externalId) request.externalId = previous.externalId;
    if (previous?.externalConversationId) request.externalConversationId = previous.externalConversationId;
    if (input.planId) request.planId = previous.externalPlanId;
    if (previous?.cursor) request.cursor = previous.cursor;
    if (origin?.externalId) request.externalId = origin.externalId;
  }
  return request;
}

function checkSwitch(assertEnabled) {
  const enabled = assertEnabled?.();
  if (enabled === false || enabled?.then) {
    if (enabled?.then) Promise.resolve(enabled).catch(() => {});
    throw failure(403, 'Gemini switch status unavailable');
  }
}

// Reasons are constructed here or by assess(), which emits only fixed strings.
function probePermissionReason(status) {
  return status?.transport === 'gemini-webapi' || status?.pending ? status.reason
    : status?.reason?.startsWith('BrowserSkill permission_denied') ? status.reason : undefined;
}

export function createAccess(home, provider, definitions, {
  loadDirect = async () => (await import('../direct.js')).createDirectProvider(home),
  // Research usually takes 2-10 minutes, but 31-40 has been seen on an Ultra account.
  researchPollMs = 60_000, researchWaitMs = 60 * 60_000,
  mediaPollMs = 15_000, mediaWaitMs = 10 * 60_000, longPollMs = 20_000, longWaitMs,
  // How long a reply lost in a known conversation is fetched again before the task stays unknown.
  lostWindowMs = 2 * 60 * 60_000,
  // How long a listing waits for an account it has no answer for yet. The tool list limit stays
  // inside the bridge's 5 s first discovery; a live probe takes about 2-4 s.
  listWaitMs = 4_000, describeWaitMs = 15_000,
  // How long admission waits for an account whose queue is occupied and that has no usable answer.
  busyWaitMs = 4_000,
} = {}) {
  let direct;
  function adapter(account) {
    return account.transport === 'gemini-webapi' ? (direct ??= Promise.resolve().then(loadDirect)) : provider;
  }
  const implemented = routes(definitions);
  const read = accountReader(home, definitions);
  const history = conversations(home);
  const shutdown = new AbortController();
  const tails = new Map();
  const working = new Map();
  // Replies still arriving per account after it was given back, and everything not yet finished.
  const replies = new Map();
  const inFlight = new Set();
  // The latest scheduled-task creation per account: they are told apart by what the list gained.
  const creations = new Map();
  // Queued or running work per account other than eligibility probes: a new probe would wait for it.
  const occupied = new Map();
  // Side reads per account: how many run, and who waits to.
  const sideReads = new Map();
  // Resolved by the next finished inspection of an account, whoever asked for it.
  const inspections = new Map();
  // The submission each account is sending right now. Its pending row is not a block.
  const sending = new Map();
  // Tasks whose request is still running: their awaited reply is not lost.
  const live = new Set();
  // The latest answer per account, kept after its snapshot expires or is dropped for a submission.
  const last = new WeakMap();
  let cache = new WeakMap();
  let closing;

  function invalidate() {
    // In-flight probes still settle on their original entries, outside the new cache.
    cache = new WeakMap();
  }

  function checkOpen(signal) {
    if (shutdown.signal.aborted || signal?.aborted) throw failure(503, 'Gemini operation stopped');
  }

  // The server holds the exclusive home lock. Serialize both probes and submissions
  // by local account ID even if a new config was loaded while a call was running.
  // Work may call the function it is given to let the next one start before it is done itself.
  function enqueue(account, work, probing = false) {
    const id = account.id;
    const early = Promise.withResolvers();
    const next = (tails.get(id) ?? Promise.resolve()).then(() => work(early.resolve));
    const leave = probing ? () => {} : count(occupied, id);
    function release() {
      leave();
      if (tails.get(id) === tail) tails.delete(id);
    }
    const tail = Promise.race([next, early.promise]).then(release, release);
    tails.set(id, tail);
    inFlight.add(next);
    next.catch(() => {}).finally(() => inFlight.delete(next));
    return next;
  }

  const dedicated = id => read().accounts.find(a => a.id === id && a.enabled && a.transport === 'gemini-webapi');

  // Other work in the account's dedicated browser takes its turn in the same queue.
  function occupy(id, work) {
    checkOpen();
    const account = dedicated(id);
    if (!account) throw failure(404, 'Account unavailable');
    return enqueue(account, () => { checkOpen(); return work(); });
  }

  // Count one more for this account. The returned function takes it back, once.
  function count(map, id) {
    map.set(id, (map.get(id) ?? 0) + 1);
    let counted = true;
    return () => {
      if (!counted) return;
      counted = false;
      const left = map.get(id) - 1;
      if (left) map.set(id, left);
      else map.delete(id);
    };
  }

  // A free, read-only request need not wait for a generation: a subscription worker can look
  // without taking the account. Web accounts share one page and keep their queue.
  function besides(account, operation) {
    return account.transport === 'gemini-webapi' && queries.has(operation) && occupied.has(account.id);
  }

  // Run `work` outside the account queue. Returns needsTurn when it turns out to need the queue.
  function aside(account, work) {
    let lane = sideReads.get(account.id);
    if (!lane) sideReads.set(account.id, lane = { running: 0, waiting: [] });
    const next = (async () => {
      if (lane.running < maxSideReads) lane.running++;
      else await new Promise(resolve => lane.waiting.push(resolve));
      try { return await work(); } catch (error) {
        if (error === needsTurn || error?.code === 'ACCOUNT_BUSY') return needsTurn;
        throw error;
      } finally {
        const waiting = lane.waiting.shift();
        if (waiting) waiting();
        else lane.running--;
      }
    })();
    inFlight.add(next);
    next.catch(() => {}).finally(() => inFlight.delete(next));
    return next;
  }

  function disabled(account) {
    if (!account.enabled) return 'Disabled';
    if (![...implemented].some(([name, ops]) => ops.some(op => account.verified[name]?.includes(op)))) {
      return 'No verified operation implemented';
    }
  }

  // The submission holding this account back, if any.
  function stuck(account) {
    const row = history.pending(account.id);
    return row && row.taskId !== sending.get(account.id) ? row : undefined;
  }

  function stuckReason(account, { taskId }) {
    return '账号 ' + account.id + ' 暂不接新的生成：任务 ' + taskId + ' 提交后没拿到结果，还不清楚 Google 有没有收到。'
      + (account.transport === 'gemini-webapi' ? '服务正在后台只读核对，确认后自动放开；只读查询照常可用。立即核对：node src/main.js pending check ' + taskId
        : '请到 Gemini 网页核对后运行：node src/main.js pending release ' + taskId + ' --confirm');
  }

  // What an account can do right now, given its latest answer: reading stays possible while a
  // submission is unresolved, sending does not. Web accounts share one page, so they do neither.
  function restrict(account, status) {
    const row = stuck(account);
    if (!row) return status;
    const direct = account.transport === 'gemini-webapi';
    return { ...status, reason: stuckReason(account, row),
      pending: { taskId: row.taskId, checks: row.checks ?? 0,
        ...(row.checkedAt && { checkedAt: new Date(row.checkedAt).toISOString() }), ...(row.finding && { finding: row.finding }) },
      supportedOperations: direct ? Object.fromEntries(Object.entries(status.supportedOperations)
        .map(([name, ops]) => [name, ops.filter(op => queries.has(op))]).filter(([, ops]) => ops.length)) : {} };
  }

  function checkCurrent(account, signal) {
    checkOpen(signal);
    if (!read().accounts.includes(account)) throw failure(503, 'Account configuration changed');
  }

  // Free, read-only and restricted to a conversation this service started itself.
  async function readResearch(account, previous, signal) {
    const { externalId, externalConversationId } = previous;
    const verified = { ...account.verified, [research]: ['get'] };
    return (await adapter(account)).execute({ ...structuredClone(account), verified }, research,
      { operation: 'get', externalId, externalConversationId }, { signal });
  }

  function saveResearch(account, previous, result) {
    return history.finish({ account, previous, name: research, result, refs: previous.refs ?? [],
      input: { operation: 'get', researchId: previous.id }, outputs: outputs(), readOnly: true });
  }

  async function inspect(account, signal, shared) {
    const status = await evaluate(account, signal, shared);
    last.set(account, status);
    inspections.get(account.id)?.resolve(status);
    inspections.delete(account.id);
    return status;
  }

  async function evaluate(account, signal, shared) {
    checkCurrent(account, signal);
    const reason = disabled(account) ?? history.blocked(account)
      ?? (account.transport === 'gemini-webapi' ? undefined : stuck(account) && 'Previous submission unresolved');
    if (reason) return unavailable(account, reason);
    try {
      const result = await (await adapter(account)).probe(structuredClone(account), { signal, ...(shared && { shared }) });
      return assess(account, result, implemented);
    } catch (error) {
      if (shared && error?.code === 'ACCOUNT_BUSY') throw needsTurn;
      return unavailable(account, account.transport === 'gemini-webapi'
        ? directProbeReason(error, account.id)
        : permissionDiagnostic(error) ?? 'Account probe failed');
    }
  }

  function probe(account, fresh) {
    const entry = cache.get(account);
    if (entry?.pending) return entry.pending;
    if (!fresh && entry?.until > Date.now() && entry.login === loginTime(home, account.id)) return Promise.resolve(entry.status);

    const next = { login: loginTime(home, account.id) };
    next.pending = enqueue(account, async () => {
      const status = await inspect(account, shutdown.signal);
      checkCurrent(account);
      next.status = status;
      next.until = status.expiresAt ? Date.parse(status.expiresAt) : Date.now() + 5000;
      return status;
    }, true).finally(() => { delete next.pending; });
    cache.set(account, next);
    return next.pending;
  }

  // Evidence for choosing an account. A free account is probed. One that is generating or reading
  // back would answer only after that work, minutes later, so the task is accepted on the last
  // answer instead. Nothing is sent on it: dispatch() takes fresh evidence once the queue is
  // free, checks every condition again, and fails the task unsent if one no longer holds.
  async function evidence(account, name, input) {
    const usable = status => status?.supportedOperations[name]?.includes(input.operation)
      && fits(status, name, input);
    const blocked = () => {
      const row = stuck(account);
      return history.blocked(account)
        ?? (row && !(account.transport === 'gemini-webapi' && queries.has(input.operation)) ? stuckReason(account, row) : undefined);
    };
    const held = blocked();
    if (held) return { status: restrict(account, unavailable(account, held)), ok: false };
    if (!occupied.has(account.id)) {
      const status = restrict(account, await probe(account, true));
      return { status, ok: allowed(status, name, input) };
    }
    const known = last.get(account);
    if (usable(known)) return { status: known, ok: true };
    if (besides(account, input.operation)) {
      const side = await aside(account, () => inspect(account, shutdown.signal, true));
      checkOpen();
      if (side !== needsTurn) {
        const status = restrict(account, side);
        return { status, ok: usable(status) };
      }
    }
    // Usually the work ahead is itself just checking eligibility: take that answer.
    let next = inspections.get(account.id);
    if (!next) inspections.set(account.id, next = Promise.withResolvers());
    let timer;
    const status = await Promise.race([next.promise, probe(account, true),
      new Promise(resolve => { timer = setTimeout(resolve, busyWaitMs); })]).finally(() => clearTimeout(timer));
    checkOpen();
    if (status) return { status: restrict(account, status), ok: usable(restrict(account, status)) };
    const reason = blocked();
    if (reason) return { status: unavailable(account, reason), ok: false };
    // No answer in time. Accept as a last resort (no known headroom ranks lowest) and let dispatch() decide.
    return { status: { ...unavailable(account, 'Probe pending'), supportedOperations: account.verified }, ok: true };
  }

  async function within(work, ms) {
    let timer;
    await Promise.race([Promise.all(work), new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  // What a listing may show for an account right now. A snapshot lives seconds, so after any idle
  // spell it has expired: the last answer stands until the new probe says otherwise. This only
  // decides what is listed: admission has its own rule in evidence(), execution always probes anew.
  function view(account) {
    const reason = disabled(account);
    if (reason) return unavailable(account, reason);
    const entry = cache.get(account);
    if (entry?.until > Date.now()) return restrict(account, structuredClone(entry.status));
    const blocked = history.blocked(account);
    if (blocked) return unavailable(account, blocked);
    const known = last.get(account);
    if (!known) return restrict(account, unavailable(account, 'Probe pending'));
    return restrict(account, { ...structuredClone(known), ...(entry?.pending && { refreshing: true }) });
  }

  async function listing(waitMs, only) {
    checkOpen();
    const config = read();
    const failed = new Set();
    const selected = only ? config.accounts.filter(account => account.id === only) : config.accounts;
    const probes = selected.map(account => ({
      account,
      done: disabled(account) ? undefined : probe(account, false).then(() => {}, () => { failed.add(account); }),
    }));
    // A short budget for everyone, so quick probes answer with fresh numbers. Then wait longer
    // only for accounts without a usable answer: never probed, or the last probe itself failed.
    await within(probes.map(p => p.done), displayBudget);
    const blank = probes.filter(p => last.get(p.account)?.balanceState !== 'reported');
    await within(blank.map(p => p.done), Math.max(0, waitMs - displayBudget));
    checkOpen();
    const visible = config.accounts.length && config !== read() ? [] : selected.map(
      account => failed.has(account) ? unavailable(account, 'Account unavailable') : view(account));
    const tools = definitions.map(({ name: id, operations }) => {
      const available = operations.filter(op => visible.some(a => a.supportedOperations[id]?.includes(op)));
      if (available.length) return { id, available: true, operations: available };
      const reason = !implemented.has(id) ? 'Not implemented'
        : config.reason ?? (visible.length ? 'No eligible account' : 'No accounts available');
      return { id, available: false, operations: [], reason };
    });
    const probePending = config.accounts.some(account => cache.get(account)?.pending);
    return { accounts: visible, tools, probePending };
  }

  async function describe(only) {
    const { accounts, tools } = await listing(describeWaitMs, only);
    return { accounts, tools };
  }

  // A model named by the caller, where one may be chosen. It decides which accounts can do the task.
  const chosen = (name, input) => input.model !== undefined && input.model !== 'Auto'
    && modelChoices[name]?.includes(input.operation);

  // A film length this account is not offered: Google would ignore it and still use the quota.
  const tooLong = (status, name, input) => name === 'gemini.video' && status.transport === 'gemini-webapi'
    && input.durationSeconds > 10 && !status.videoSeconds?.includes(input.durationSeconds);

  function fits(status, name, input) {
    if (tooLong(status, name, input)) return false;
    return input.model === undefined || status.model === input.model
      || (chosen(name, input) && status.transport === 'gemini-webapi' && status.models?.includes(input.model));
  }

  function allowed(status, name, input) {
    return status.supportedOperations[name]?.includes(input.operation)
      && fits(status, name, input)
      && Date.parse(status.expiresAt) > Date.now();
  }

  function validate(name, input) {
    if (!implemented.get(name)?.includes(input?.operation)) throw failure(404, 'Operation unavailable');
    const parsed = tools.find(tool => tool.name === name)?.inputSchema.safeParse(input);
    if (!parsed?.success) throw failure(400, 'Invalid Gemini input');
    if (parsed.data.sourceRefs?.length || parsed.data.changes?.sourceRefs !== undefined) {
      throw failure(403, 'Connected source authorization unavailable');
    }
    if (Object.hasOwn(input, 'externalId') || Object.hasOwn(input, 'externalConversationId')
        || Object.hasOwn(input, 'confirmed') || Object.values(parsed.data).some(v => typeof v === 'string' && v.includes('\0'))) {
      throw failure(400, 'Invalid Gemini input');
    }
    return parsed.data;
  }

  // A direct podcast is made from one of this service's research reports, on that account.
  function podcastSource(name, input, accountId) {
    if (name !== 'gemini.podcast' || input.researchId === undefined) return;
    return history.lookup(research, { operation: 'get', researchId: input.researchId }, accountId);
  }

  function connected(name, operation) {
    return read().accounts.filter(a => a.verified[name]?.includes(operation) && !disabled(a)
      && !history.limitedUntil(a.id, tasksMark)).map(a => a.id);
  }

  // `load(id)` tells how many of the caller's tasks need the account next (`waiting`) and how many
  // only await Google there (`background`). `claim(id)` is called at the moment of the decision,
  // so that a request arriving at the same time already counts this one.
  async function prepare(name, raw, { load = () => ({ waiting: 0, background: 0 }), claim, skip } = {}) {
    checkOpen();
    // Accounts this task has already spent, when it is being done again elsewhere. See failover.js.
    const spent = new Set(skip);
    const input = validate(name, raw);
    const previous = history.lookup(name, input);
    const source = podcastSource(name, input, input.accountId);
    const target = previous?.accountId ?? source?.accountId ?? input.accountId;
    let diagnostic;
    let denied;
    const candidates = [];
    const limited = [];
    const unlinked = [];
    // With a named model: why each account that could have taken the task cannot.
    const wanted = chosen(name, input);
    const unable = [];
    let short = false;
    const exclude = (id, why, lacks = false) => wanted && unable.push({ text: id + ': ' + why, lacks });
    for (const account of read().accounts) {
      if (target !== undefined && target !== account.id) continue;
      if (spent.has(account.id)) continue;
      if (!account.verified[name]?.includes(input.operation)) continue;
      if (disabled(account)) { exclude(account.id, '已停用'); continue; }
      if (source && account.transport !== 'gemini-webapi') continue;
      // New work avoids a tool at its daily limit. A named account or an existing object stays put.
      const until = target === undefined && !queries.has(input.operation) && history.limitedUntil(account.id, name);
      if (until) {
        limited.push(until);
        exclude(account.id, '这个工具已达当日上限，' + new Date(until).toISOString() + ' 恢复');
        continue;
      }
      // Even a named account: it would only spend quota and create nothing.
      if (createsSchedule(name, input.operation) && history.limitedUntil(account.id, tasksMark)) {
        unlinked.push(account.id);
        continue;
      }
      try {
        const assets = await materials(home, account, input, previous?.refs, name);
        history.source(account.id, input, assets.digests);
      } catch (error) {
        if (target !== undefined || error?.statusCode !== 403) throw error;
        denied = error;
        continue;
      }
      checkCurrent(account);
      candidates.push(account);
    }
    // Order: see selection.js. Accounts with work in front, or nearly empty ones, are only
    // weighed when the free ones leave nothing better.
    const waiting = id => Math.max(load(id).waiting, working.get(id) ?? 0);
    const eligible = [];
    const crowded = new Set(candidates.filter(a => waiting(a.id)));
    for (const busy of [false, true]) {
      const probed = await Promise.all(candidates.filter(a => crowded.has(a) === busy).map(async account => {
        const { status, ok } = await evidence(account, name, input);
        checkCurrent(account);
        return { account, status, ok };
      }));
      diagnostic ??= probed.map(({ status }) => probePermissionReason(status)).find(Boolean);
      for (const { account, status, ok } of probed) {
        if (ok) continue;
        short ||= tooLong(status, name, input);
        const lacks = Boolean(status.models) && !status.models.includes(input.model);
        exclude(account.id, [status.quotaState === 'exhausted' ? '额度用完' : status.reason,
          lacks && '没有这个模型（可选 ' + ['Auto', ...status.models].join('、') + '）']
          .filter(Boolean).join('，') || '这个操作现在不可用', lacks);
      }
      eligible.push(...probed.filter(({ ok }) => ok)
        .map(entry => ({ ...entry, ...rank(entry.status) })));
      if (eligible.some(entry => !entry.low && !waiting(entry.account.id))) break;
    }
    // Counted last: other requests may have been placed while the accounts were being checked.
    for (const entry of eligible) {
      entry.waiting = waiting(entry.account.id);
      entry.background = load(entry.account.id).background;
    }
    eligible.sort(compare);
    let refused;
    for (const { account, status } of eligible) {
      try {
        scheduleGuard(home, name, input, history.lookup(name, input, account.id), status);
      } catch (error) {
        refused ??= error;
        continue;
      }
      history.bind(account);
      // A lookup that need not wait does not count as work on the account either.
      if (account.transport === 'gemini-webapi' && queries.has(input.operation)) {
        return { accountId: account.id, concurrent: true };
      }
      claim?.(account.id);
      return { accountId: account.id };
    }
    if (refused) throw refused;
    if (unlinked.length) throw failure(503, tasksHint(unlinked, connected(name, input.operation)));
    if (short) {
      throw failure(503, 'UNSUPPORTED_SETTING: ' + input.durationSeconds + ' 秒视频只有 Ultra 账号能做，现在没有能用的，没有发送。'
        + '可以改用 10 秒' + (input.imageRefs?.length ? '；参考图要导入到 Ultra 账号' : '') + '。');
    }
    // When every account is merely at its daily limit, that message below says it better.
    if (unable.length && (unable.some(entry => entry.lacks) || !limited.length)) {
      throw failure(503, 'MODEL_UNAVAILABLE: 现在没有账号能用模型 ' + input.model + '，没有发送。'
        + unable.map(entry => entry.text).join('；'));
    }
    throw denied ?? failure(503, limited.length
      ? 'TOOL_LIMIT: 可用账号的这个工具都已达 Gemini 当日上限，最早 ' + new Date(Math.min(...limited)).toISOString()
        + ' 恢复。指定 accountId 可以强行再试。'
      : diagnostic ?? 'No eligible Gemini account');
  }

  // Why a new request cannot be sent when the only accounts for it have an unresolved submission.
  function pendingDiagnostic(name, input) {
    let target;
    try { target = history.lookup(name, input)?.accountId ?? input.accountId; } catch { return; }
    if (queries.has(input.operation)) return;
    const able = read().accounts.filter(a => (target === undefined || target === a.id) && !disabled(a)
      && a.verified[name]?.includes(input.operation));
    const rows = able.map(account => [account, stuck(account)]);
    if (rows.length && rows.every(([, row]) => row)) return rows.map(([account, row]) => stuckReason(account, row)).join('\n');
  }

  // Discovery can hide a tool before prepare() runs. Reuse its safe, current
  // probe reason without initiating another browser operation.
  function admissionDiagnostic(name, input) {
    let target;
    try { target = history.lookup(name, input)?.accountId ?? input.accountId; } catch { return; }
    for (const account of read().accounts) {
      if ((target !== undefined && target !== account.id) || disabled(account)
          || !account.verified[name]?.includes(input.operation)) continue;
      const entry = cache.get(account);
      if (entry?.until > Date.now() && entry.login === loginTime(home, account.id)) {
        const diagnostic = probePermissionReason(entry.status);
        if (diagnostic) return diagnostic;
      }
    }
  }

  // Research runs on Google's side for minutes. Hold neither the account queue nor a
  // worker while waiting, and treat every failed look as temporary.
  async function follow(account, started, { signal, onProgress, releaseAccount }) {
    const { researchId, planId, planText, externalConversationId } = started;
    const begun = Date.now();
    let latest = started;
    let failures = 0;
    let quiet = 0;
    const progress = () => onProgress?.({ researchId, externalConversationId, researchState: latest.researchState,
      ...(planText && { planId, planText }), elapsedSeconds: Math.round((Date.now() - begun) / 1000),
      checkedAt: new Date().toISOString() });
    // Every way of giving up leaves the research open: conclude() ends the task as undecided.
    const pause = notice => ({ ...latest, notice: notice
      + (latest.notice ? '（Gemini 回复：' + latest.notice.slice(0, 300) + '）' : '')
      + ' 稍后用 researchId 执行 get 或 status 回读，不要重发。' });
    progress();
    releaseAccount?.();
    while (Date.now() - begun < researchWaitMs) {
      // Failed and quiet looks are counted, so they keep the full spacing.
      await delay(failures || quiet ? researchPollMs
        : Math.max(nextLook(begun, researchPollMs), Math.min(researchPollMs, 20_000)), null, { signal });
      try {
        latest = await enqueue(account, async () => {
          checkOpen(signal);
          const current = read().accounts.find(a => a.id === account.id && a.identity === account.identity);
          if (!current?.enabled) throw failure(503, 'Bound Gemini account unavailable');
          const previous = history.lookup(research, { operation: 'get', researchId }, account.id);
          return saveResearch(current, previous, await readResearch(current, previous, signal));
        });
        failures = 0;
      } catch (error) {
        checkOpen(signal);
        if (error?.code === 'LOGIN_REQUIRED') return pause(directProbeReason(error, account.id));
        if (++failures >= 10) return pause('连续多次未能读取调研进度。');
        continue;
      }
      progress();
      if (['completed', 'failed', 'cancelled'].includes(latest.researchState)) return latest;
      // A finished reply without a research document: allow it some time, then hand it back.
      quiet = latest.researchState === 'researching' ? 0 : quiet + 1;
      if (quiet >= 5) return pause('Gemini 已回复，但没有看到进行中的调研。');
    }
    return pause('调研还在进行。');
  }

  // One free look at a direct object this service started: a music or video conversation,
  // a podcast or an agent task. A finished file is saved with this task.
  function readBack(account, name, key, id, { signal, writeArtifact }) {
    return enqueue(account, async () => {
      checkOpen(signal);
      const current = read().accounts.find(a => a.id === account.id && a.identity === account.identity);
      if (!current?.enabled) throw failure(503, 'Bound Gemini account unavailable');
      const input = { operation: 'get', [key]: id };
      const previous = history.lookup(name, input, account.id);
      const files = outputs(writeArtifact);
      const verified = { ...current.verified, [name]: ['get'] };
      const result = await (await adapter(current)).execute({ ...structuredClone(current), verified }, name,
        providerInput(input, previous), { signal, writeArtifact: files.write });
      return history.finish({ account: current, previous, name, input, result, outputs: files,
        refs: previous.refs ?? [], readOnly: true });
    });
  }

  // What to wait for after a request that returned before Google finished, if anything.
  function laterResult(name, operation, result, accountId) {
    const find = () => read().accounts.find(a => a.id === accountId);
    if (Object.hasOwn(renderKeys, name) && operation !== 'get' && result.mediaState === 'generating') {
      const account = find();
      return account && { account, key: renderKeys[name], pollMs: mediaPollMs, waitMs: mediaWaitMs };
    }
    const plan = longrunFollows[name];
    if (plan?.operation !== operation || result[plan.field] !== plan.active) return;
    const account = find();
    // Web accounts report the same states and follow them in their own adapter.
    if (account?.transport !== 'gemini-webapi') return;
    const { key, field, active, waitMs, pending, reads } = plan;
    return { account, key, field, active, pending, reads, failed: '连续多次未能读取进度。',
      pollMs: longPollMs, waitMs: longWaitMs ?? waitMs };
  }

  // Some refusals only show up in the text of a result that delivered nothing.
  function noteLimit(name, operation, result, accountId) {
    if (!queries.has(operation) && states.some(field => result?.[field] === 'failed') && toolLimitReached(result.notice)) {
      history.limit(accountId, name, Date.now() + toolLimitMs);
    }
    return result;
  }

  async function execute(name, raw, context) {
    try {
      const result = noteLimit(name, raw.operation, await perform(name, raw, context), context.accountId);
      keepFetching(name, raw.operation, result, context.accountId, context.taskId);
      return conclude(name, raw, result, context);
    } catch (error) {
      // Only a new request that any eligible account could have taken may be done again elsewhere.
      if (error?.switchable === true && !mayLeave(name, raw)) delete error.switchable;
      throw error;
    }
  }

  // Marks a failure another account may still get past, for the task layer to act on.
  const mayMove = (error, may) => may ? Object.assign(error, { switchable: true }) : error;

  // Whether this request is tied to the account it ran on: one the caller named, anything that
  // continues an existing conversation or object, a lookup, or a tool that keeps its work.
  function mayLeave(name, input) {
    if (input.accountId !== undefined || boundTools.has(name) || queries.has(input.operation)) return false;
    try {
      return !history.lookup(name, input) && !podcastSource(name, input, undefined);
    } catch {
      return false;
    }
  }

  // Clears what a finished attempt left behind so its task can be sent once more on another
  // account: false while anything of it is still open, and then nothing is sent again.
  function releaseAttempt(taskId) {
    if (history.pendingRows().some(row => row.taskId === taskId) || history.awaited(taskId)) return false;
    try {
      createReceipt(home, taskId).discard();
    } catch {
      return false;
    }
    return true;
  }

  // A result still being made when nobody follows it any more: it joins the lost replies, so the
  // service goes on reading it by its own ID and closes the task when it is over.
  function keepFetching(name, operation, result, accountId, taskId) {
    const run = runs[name];
    const wait = run ? run.operation === operation && run : !queries.has(operation) && rendering(name);
    if (!taskId || !wait || !wait.open.includes(result[wait.field]) || !fetchable(accountId)) return;
    history.awaitReply(accountId, taskId, result.externalConversationId);
    history.follow(taskId, { key: wait.key, id: result[wait.key] });
  }

  // Whether a finished request is a success. Throws when it is not, or not yet.
  function conclude(name, raw, result, context) {
    // Google often gives up on an audio overview. That is a known outcome, so the task fails
    // with the reason: nothing stays pending on the account and nothing is sent again.
    if (name === 'gemini.podcast' && raw.operation === 'generate' && result.podcastState === 'failed') {
      const said = result.notice ? '（Gemini 回复：' + result.notice.slice(0, 200) + '）' : '';
      throw mayMove(failure(503, 'Gemini 没能生成这份音频概览' + said
        + '。没有音频文件，这次发起可能已计入用量；服务不会自动重发。', 'completed'), switchableNotice(result.notice));
    }
    // The same for music and video, whether the wait or a later read finds out.
    if (Object.hasOwn(renderKeys, name) && result.mediaState === 'failed') {
      const key = renderKeys[name];
      // Only an error message survives a failed task, so the state and ID go into its progress.
      context.onProgress?.({ [key]: result[key], externalConversationId: result.externalConversationId,
        mediaState: 'failed', checkedAt: new Date().toISOString() });
      const said = result.notice ? '（Gemini 回复：' + result.notice.slice(0, 300) + '）' : '';
      throw mayMove(failure(503, 'Gemini 没能生成这' + (name === 'gemini.video' ? '段视频' : '首音乐') + said
        + '。没有文件，额度可能已用掉；服务不会自动重发。', 'completed'), switchableNotice(result.notice));
    }
    // A plan is all there is: the confirmation never went out or Google declined it. Only the
    // live run may send it, on fresh evidence, and that run is over.
    if (name === research && raw.operation === 'run' && result.researchState === 'awaitingConfirmation') {
      const { researchId, researchState, externalConversationId, planId, planText, notice } = result;
      context.onProgress?.({ researchId, externalConversationId, researchState,
        ...(planText && { planId, planText }), checkedAt: new Date().toISOString() });
      const reason = notice?.replace('计划已生成，调研未开始。', '');
      const plan = quoted(planText);
      throw failure(503, '调研没有开始：只生成了调研计划，服务也不会替你继续。' + (reason ? '原因：' + reason : '')
        + (plan ? '（Gemini 给出的计划：' + plan + '）' : '')
        + ' 可以到 Gemini 网页的这个对话里点开始，或等额度、限制恢复后用新的 requestId 重新发起（计划阶段可能已计入用量）。'
        + 'researchId=' + researchId, 'completed');
    }
    // The subscription transport cannot confirm a step: the service cancels the task by deleting
    // its conversation. Web accounts have confirmAction, so their waiting state stays a result.
    if (name === 'gemini.agent' && raw.operation === 'start' && fetchable(context.accountId)
        && ['waitingForConfirmation', 'cancelled'].includes(result.agentState)) {
      const { agentId, externalConversationId, notice, pendingAction } = result;
      const cancelled = result.agentState === 'cancelled' || pendingAction?.cancelled === true;
      context.onProgress?.({ agentId, externalConversationId,
        agentState: cancelled ? 'cancelled' : result.agentState, checkedAt: new Date().toISOString() });
      // The first line of the notice is the adapter's, the rest is Gemini's.
      const said = notice?.split('\n').slice(1).join(' ').trim();
      throw failure(503, '任务停在需要确认的步骤，' + (cancelled ? '已取消（任务对话已删除），未执行任何对外动作。'
        : '服务不会确认，未执行任何对外动作；取消未成功，请到 Gemini 网页删除这个任务。')
        + (said ? '（Gemini 回复：' + said.slice(0, 300) + '）' : '')
        + ' 需要结果就把目标改成只查询和整理信息，用新的 requestId 重新发起（本次额度可能已用掉）。agentId=' + agentId,
      'completed');
    }
    // Research and agent tasks, both what Google ended without a result and what is still running.
    const run = runs[name];
    if (run?.operation === raw.operation && [...run.open, 'failed', 'cancelled'].includes(result[run.field])) {
      const { [run.key]: id, [run.field]: state, externalConversationId, planId, planText, notice } = result;
      context.onProgress?.({ [run.key]: id, externalConversationId, [run.field]: state,
        ...(planText && { planId, planText }), checkedAt: new Date().toISOString() });
      if (!run.open.includes(state)) {
        const said = notice ? '（Gemini 回复：' + notice.slice(0, 300) + '）' : '';
        throw mayMove(failure(503, 'Gemini 没能完成' + run.what + said + '。没有结果，额度可能已用掉；服务不会自动重发。'
          + run.key + '=' + id, 'completed'), state === 'failed' && switchableNotice(notice));
      }
      throw Object.assign(failure(503, '结果未定：' + (notice ?? '还在进行，稍后用 get 或 status 回读，不要重发。')
        + run.key + '=' + id, 'unknown'), { unsettled: true });
    }
    // The wait ended without an answer. That is neither success nor failure, so the task ends
    // interrupted, as after a restart, and its progress keeps the ID to read back.
    // An audio overview still not there after its follow is the same case.
    const wait = rendering(name);
    if (wait && !queries.has(raw.operation) && wait.open.includes(result[wait.field])) {
      const { key, field } = wait;
      context.onProgress?.({ [key]: result[key], externalConversationId: result.externalConversationId,
        [field]: result[field], checkedAt: new Date().toISOString() });
      const paid = result.mediaState === 'downloadFailed' ? '成片已生成（额度已用掉），只是下载失败。' : '';
      throw Object.assign(failure(503, paid + '结果未定，还没有拿到文件：' + (result.notice
        ?? '稍后用 ' + key + ' 执行 get 回读，不要重发。') + key + '=' + result[key], 'unknown'), { unsettled: true });
    }
    return result;
  }

  async function perform(name, raw, context) {
    const result = await dispatch(name, raw, context);
    const later = laterResult(name, raw.operation, result, context.accountId);
    if (later) {
      const { account, key, ...wait } = later;
      const signal = context.signal ? AbortSignal.any([context.signal, shutdown.signal]) : shutdown.signal;
      return followMedia(result, key, { ...context, signal, describe: error => directProbeReason(error, account.id), ...wait,
        read: () => readBack(account, name, key, result[key], { ...context, signal }) });
    }
    if (name !== research || raw.operation !== 'run' || !['researching', 'unknown'].includes(result.researchState)) return result;
    const account = read().accounts.find(a => a.id === context.accountId);
    const signal = context.signal ? AbortSignal.any([context.signal, shutdown.signal]) : shutdown.signal;
    return account ? follow(account, result, { ...context, signal }) : result;
  }

  async function dispatch(name, raw, context) {
    if (!createsSchedule(name, raw.operation)) return send(name, raw, context);
    const { accountId } = context;
    const before = creations.get(accountId);
    // Other work need not wait along.
    if (before) context.releaseAccount?.();
    const next = Promise.resolve(before).then(() => send(name, raw, context));
    const settled = next.catch(() => {}).then(() => { if (creations.get(accountId) === settled) creations.delete(accountId); });
    creations.set(accountId, settled);
    return next;
  }

  async function send(name, raw, { signal, accountId, writeArtifact, taskId, assertEnabled, onProgress, releaseAccount }) {
    checkOpen(signal);
    const input = validate(name, raw);
    const account = read().accounts.find(a => a.id === accountId);
    if (!account || (input.accountId !== undefined && input.accountId !== accountId)
        || !account.verified[name]?.includes(input.operation) || disabled(account)) {
      throw failure(503, 'Bound Gemini account unavailable');
    }
    const combined = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    // Set for a lookup running beside the account queue, see aside().
    let shared = false;
    let settled = () => {};
    let received;
    // Gives up the place in the account queue this request holds. Undefined while it holds none.
    let release;
    // Whether the pending row is this request's.
    let marked = false;
    function mark() {
      history.begin(account, taskId);
      sending.set(account.id, taskId);
      marked = true;
    }
    function unmark() {
      if (sending.get(account.id) === taskId) sending.delete(account.id);
      marked = false;
    }
    // Google has the message and its conversation is known, so nothing is left to reconcile and
    // the next request may start. The reply still belongs to this one.
    function opened(externalConversationId) {
      if (!release) return;
      history.awaitReply(account.id, taskId, externalConversationId);
      history.clear(account, taskId);
      unmark();
      onProgress?.({ externalConversationId, phase: 'receiving', checkedAt: new Date().toISOString() });
      if (!received && (replies.get(account.id) ?? 0) >= maxOpenReplies) return;
      received ??= count(replies, account.id);
      settled();
      const free = release;
      release = undefined;
      free();
      releaseAccount?.();
    }
    // A short later step: a read, or with `sends` a second message, which is recorded like the first.
    async function exclusive(work, sends = false) {
      const record = () => { if (sends && !marked) mark(); };
      if (release) { record(); return work(); }
      return enqueue(account, async free => {
        checkCurrent(account, combined);
        release = free;
        if (sends) settled = count(working, account.id);
        try {
          record();
          return await work();
        } finally {
          release = undefined;
          if (sends) settled();
        }
      });
    }
    async function perform() {
      checkCurrent(account, combined);
      let previous = history.lookup(name, input, account.id);
      const source = podcastSource(name, input, account.id);
      if (source && account.transport !== 'gemini-webapi') throw failure(503, 'Bound Gemini account unavailable');
      const assets = await materials(home, account, input, previous?.refs, name);
      const origin = history.source(account.id, input, assets.digests);
      let status = restrict(account, await inspect(account, combined, shared));
      checkCurrent(account, combined);
      if (!allowed(status, name, input)) throw failure(503, probePermissionReason(status) ?? 'Gemini eligibility changed');
      scheduleGuard(home, name, input, previous, status);
      checkSwitch(assertEnabled);
      // Queued before an earlier creation found the account unconnected.
      if (createsSchedule(name, input.operation) && history.limitedUntil(account.id, tasksMark)) {
        throw failure(503, tasksHint([account.id], connected(name, input.operation)));
      }
      history.bind(account);
      const readOnly = queries.has(input.operation);
      const files = outputs(writeArtifact);
      const refs = [...new Set([...previous?.refs ?? [], ...references(input)])];
      const consentRequired = requiresConsent(name, input);
      if (!readOnly) mark();
      let confirmed = false;
      if (consentRequired) {
        try {
          confirmed = consumeConsent(home, account.id, name, input) === true;
        } catch { /* Missing, expired and consumed grants all fail closed. */ }
        if (!confirmed) {
          if (!readOnly) history.clear(account, taskId);
          throw failure(403, 'Explicit local consent required or invalid');
        }
      }
      // The provider may spend time preparing a request. Recheck synchronously
      // immediately before sending, without treating our own pending row as a block.
      let dispatched = false;
      function beforePrepare() {
        checkCurrent(account, combined);
        if (!allowed(status, name, input)) throw failure(503, 'Gemini eligibility expired');
        assets.verify();
        scheduleGuard(home, name, input, previous, status);
        checkSwitch(assertEnabled);
      }
      function beforeSend() {
        if (dispatched) throw failure(409, 'Duplicate Gemini submission', 'unknown');
        beforePrepare();
        dispatched = true;
      }
      // One research run is two messages. The second gets its own fresh evidence.
      let followed = false;
      function beforeConfirm(report) {
        if (!dispatched || followed) throw failure(409, 'Duplicate Gemini submission', 'unknown');
        status = assess(account, report, implemented);
        beforePrepare();
        followed = true;
      }
      const finish = (result, keepPending) => history.finish({ account, previous, name, input,
        expectedModel: chosen(name, input) ? input.model : status.model,
        result, outputs: files, refs, origin, readOnly, taskId, keepPending });
      function checkpoint(result) {
        const { researchId } = finish(result, true);
        previous = history.lookup(name, { operation: 'get', researchId }, account.id);
      }
      async function readAsset(ref) {
        checkCurrent(account, combined);
        checkSwitch(assertEnabled);
        const value = await assets.read(ref);
        checkCurrent(account, combined);
        checkSwitch(assertEnabled);
        return value;
      }
      let response;
      try {
        const request = providerInput(input, previous, origin);
        if (source) request.externalConversationId = source.externalConversationId;
        response = await (await adapter(account)).execute(structuredClone(account), name, request,
          { signal: combined, writeArtifact: files.write, readAsset, taskId, beforePrepare, beforeSend, beforeConfirm, checkpoint, confirmed,
            ...(shared ? { shared } : { opened, exclusive }) });
      } catch (error) {
        if (shared && error?.code === 'ACCOUNT_BUSY') throw needsTurn;
        const diagnostic = account.transport !== 'gemini-webapi' ? permissionDiagnostic(error)
          : dispatched && error?.remoteState === 'unknown' ? directSubmissionReason(error, account.id) : directProbeReason(error, account.id);
        // A read repeats how that generation ended. It records no limit of its own.
        if (readOnly) {
          const past = error?.code === 'TOOL_LIMIT' ? '这是回读到的当时结果，回读不记上限。' : '';
          throw failure(503, diagnostic ? diagnostic + saidIn(error) + past : 'Gemini query failed');
        }
        // Google's own refusal after the send: later work for this tool goes elsewhere.
        // A named model running out says nothing about the tool, which others use on Auto.
        if (dispatched && ['QUOTA_EXHAUSTED', 'TOOL_LIMIT'].includes(error?.code) && !chosen(name, input)) {
          history.limit(account.id, name, Date.now() + toolLimitMs);
        }
        // A known outcome needs no fetching, and an unresolved submission is followed up as such.
        if (marked || ['notStarted', 'completed'].includes(error?.remoteState)) history.dropAwaited(taskId);
        if (error?.remoteState === 'notStarted') {
          history.clear(account, taskId);
          throw failure(503, diagnostic ? 'Gemini submission did not start. ' + diagnostic : 'Gemini submission did not start');
        }
        // The turn finished but produced nothing to deliver: a known outcome, so no reconciliation.
        if (error?.remoteState === 'completed') {
          history.clear(account, taskId);
          throw mayMove(emptyHanded(account, name, input, error, diagnostic, { refs, taskId, onProgress }),
            switchableCodes.has(error.code));
        }
        // Known to have arrived, in a known conversation: only this task's result is missing.
        if (!marked) throw failure(503, 'Google 已收到这次请求，但没有拿到结果，服务不会重发。'
          + '服务会在后台按这个对话只读取回，取到后任务自动更新，不要重发；这个账号照常接新任务。' + (diagnostic ?? ''), 'unknown');
        throw failure(503, unresolvedText(account, taskId, diagnostic), 'unknown');
      }
      try {
        if ((consentRequired || (account.transport === 'gemini-webapi' && !readOnly)) && !dispatched) throw failure(503, 'Missing dispatch check', 'unknown');
        assets.verify();
        // Another look at the same object may have been recorded while this one ran beside it.
        if (shared) previous = history.lookup(name, input, account.id);
        return finish(response, false);
      } catch {
        if (readOnly) throw failure(503, 'Unconfirmed Gemini query result');
        history.dropAwaited(taskId); // the reply did arrive
        throw failure(503, marked ? unresolvedText(account, taskId, '返回的结果没有通过核对。')
          : 'Google 已收到并回复，但结果没有通过核对，没有交付。不要重发；这个账号照常接新任务。', 'unknown');
      }
    }
    if (besides(account, input.operation)) {
      const result = await aside(account, () => {
        shared = true;
        return perform();
      });
      if (result !== needsTurn) return result;
      shared = false;
      checkOpen(signal);
    }
    cache.delete(account);
    settled = count(working, account.id);
    live.add(taskId);
    return enqueue(account, async free => {
      release = free;
      return perform();
    }).finally(() => {
      live.delete(taskId);
      if (sending.get(account.id) === taskId) sending.delete(account.id);
      settled();
      received?.();
    });
  }

  function unresolvedText(account, taskId, diagnostic) {
    return '提交结果不明，没有重发。' + (diagnostic ?? '') + ' 账号 ' + account.id + ' 先不接新的生成。'
      + (account.transport === 'gemini-webapi' ? '只读查询照常。服务会在后台只读核对，确认后自动更新这个任务并放开账号；进展看 node src/main.js pending。'
        : '请到 Gemini 网页核对后运行 node src/main.js pending release ' + taskId + ' --confirm。');
  }

  // What Gemini said when it delivered nothing, already cut down by the adapter.
  function saidIn(error) {
    return error?.reply ? '（Gemini 回复：' + error.reply + '）' : '';
  }

  // Google finished the request and delivered nothing usable: a known outcome.
  function emptyHanded(account, name, input, error, diagnostic, { refs, taskId, onProgress }) {
    if (error.code === 'DOWNLOAD_FAILED') {
      const key = keys[name];
      const id = history.reserve(account, name, error.conversation, refs, taskId);
      onProgress?.({ [key]: id, externalConversationId: error.conversation });
      return failure(503, '成品已在 Gemini 生成（额度已用掉），但取件失败，不要重发。稍后用 ' + key
        + ' 执行 get 重新取件（不消耗额度）：' + key + '=' + id
        + (error.detail ? '（' + error.detail + '）' : ''), 'completed');
    }
    if (error.explanation) return failure(503, error.explanation, 'completed');
    if (error.code === 'TASKS_NOT_CONNECTED') {
      history.limit(account.id, tasksMark, Date.now() + tasksMarkMs);
      return failure(503, tasksHint([account.id], connected(name, input.operation)), 'completed');
    }
    // A schedule is judged by the task list, so no advice to simply run it again.
    const unlisted = name === 'gemini.schedule' && error.code === 'NO_DELIVERABLE';
    return failure(503, explained.has(error.code) && diagnostic && !unlisted ? diagnostic + saidIn(error)
      : 'Gemini replied without a deliverable. Do not assume quota was not used.', 'completed');
  }

  // Submissions whose outcome is unknown and that nobody is working on.
  function pendingSubmissions() {
    const { accounts } = read();
    return history.pendingRows().filter(row => sending.get(row.accountId) !== row.taskId).map(row => ({
      accountId: row.accountId, taskId: row.taskId, checks: row.checks ?? 0,
      ...(row.checkedAt && { checkedAt: new Date(row.checkedAt).toISOString() }), ...(row.finding && { finding: row.finding }),
      automatic: accounts.some(a => a.id === row.accountId && a.enabled && a.transport === 'gemini-webapi'),
    }));
  }

  function unblock(account, taskId) {
    history.clear(account, taskId);
    history.dropAwaited(taskId);
    cache.delete(account);
  }

  const fetchable = accountId => read().accounts.some(a => a.id === accountId && a.enabled && a.transport === 'gemini-webapi');

  // Replies lost in a conversation Google had already named. Their accounts are not blocked.
  function lostReplies() {
    const unresolved = new Set(history.pendingRows().map(row => row.taskId));
    return history.awaitedRows().filter(row => !live.has(row.taskId) && !unresolved.has(row.taskId)).map(row => ({
      accountId: row.accountId, taskId: row.taskId, checks: row.checks ?? 0,
      openedAt: new Date(row.openedAt).toISOString(),
      ...(row.checkedAt && { checkedAt: new Date(row.checkedAt).toISOString() }), ...(row.finding && { finding: row.finding }),
      automatic: fetchable(row.accountId),
    }));
  }

  // The result a send may still be waiting for once its reply is in.
  function awaitedResult(name, operation) {
    if (queries.has(operation)) return;
    if (Object.hasOwn(renderKeys, name)) return { key: renderKeys[name], field: 'mediaState', waitMs: mediaWaitMs };
    if (name === research && operation === 'run') return { key: 'researchId', field: 'researchState', waitMs: researchWaitMs };
    const plan = longrunFollows[name];
    if (plan?.operation === operation) return { key: plan.key, field: plan.field, waitMs: longWaitMs ?? plan.waitMs };
  }

  // A task left waiting for such a result when the service stopped has nothing left driving the
  // reads: the reply's own record went when it arrived. Put it back among the lost replies, to be
  // read by its object ID, with the deadline it would have had anyway: the end of its wait plus
  // the window for fetching. Reads only. Submissions and replies still on record are followed as is.
  function resumeFollow(task) {
    const { id: taskId, accountId, tool: name, input, progress, createdAt } = task;
    const wait = progress && awaitedResult(name, input.operation);
    const id = wait && progress[wait.key];
    if (!id || !progress.externalConversationId || ['failed', 'cancelled'].includes(progress[wait.field])
        || !fetchable(accountId) || history.awaited(taskId) || history.pending(accountId)?.taskId === taskId) return;
    // A wait in progress says how long it has run; one that gave up was recorded as it ended.
    const seen = Date.parse(progress.checkedAt);
    let end = Number.isFinite(progress.elapsedSeconds) ? seen - progress.elapsedSeconds * 1000 + wait.waitMs : seen;
    if (!Number.isFinite(end)) end = Date.parse(createdAt) + wait.waitMs;
    if (!(Date.now() < end + lostWindowMs)) return;
    // Gone, deleted by cleanup, or another account's: leave the task as it is.
    try { history.lookup(name, { operation: 'get', [wait.key]: id }, accountId); } catch { return; }
    history.awaitReply(accountId, taskId, progress.externalConversationId, end);
    history.follow(taskId, { key: wait.key, id });
  }

  // Whether the service still fetches this task's unknown result by itself. Read, never stored.
  function recovery(task) {
    if (shutdown.signal.aborted) return;
    const { id: taskId, accountId } = task;
    const held = history.pending(accountId);
    const lost = held?.taskId === taskId ? undefined : history.awaited(taskId);
    const row = lost ?? held;
    if (row?.taskId !== taskId || !fetchable(accountId)) return;
    // Past the window the service goes on only for what it could not read yet, or because an
    // unresolved submission holds its account. Nobody should go on waiting for either.
    const stalled = (row.checks ?? 0) >= lostChecks
      && Date.now() - (lost ? lost.openedAt : Date.parse(task.createdAt)) >= lostWindowMs;
    return {
      state: stalled ? 'stalled' : 'fetching', checks: row.checks ?? 0,
      ...(row.checkedAt && { checkedAt: new Date(row.checkedAt).toISOString() }), ...(row.finding && { finding: row.finding }),
      message: stalled && lost
        ? '结果未知：一直读不到这次的对话。请到 Gemini 网页查看；服务仍会低频尝试一段时间。不要重发。'
        : stalled
        ? '结果未知：很久没能核对出来。请到 Gemini 网页查看这次提交；服务仍会低频核对，核对过网页后可运行 node src/main.js pending release '
          + taskId + ' --confirm 放开账号。不要重发。'
        : '结果未知：服务正在后台只读取回，取到后这个任务自动更新（node src/main.js get ' + taskId + ' --wait 可以等）。不要重发。',
    };
  }

  // Stops looking for a lost reply and says where the result can still be found.
  function abandon(account, task, row, finding) {
    const { id: taskId, tool: name } = task;
    const key = keys[name];
    let id = row.ref?.id;
    // Only what `get` can read by its conversation gets an ID here.
    if (!id && key && !['gemini.schedule', 'gemini.podcast'].includes(name) && account.verified[name]?.includes('get')) {
      try { id = history.reserve(account, name, row.externalId, [...references(task.input)], taskId); } catch { /* The web page is left. */ }
    }
    history.dropAwaited(taskId);
    const where = id ? '稍后可以用 ' + key + '=' + id + ' 执行 get 回读，也可以到 Gemini 网页的这个对话里查看'
      : name === 'gemini.schedule' ? '请用 gemini.schedule 的 list 查看任务有没有建出来，或到 Gemini 网页查看'
        : '请到 Gemini 网页打开这次的对话查看';
    const minutes = Math.round(lostWindowMs / 60_000);
    return { outcome: 'abandoned',
      progress: { externalConversationId: row.externalId, ...(id && { [key]: id }) },
      error: '结果未知：Google 收到了这次请求，服务在 ' + (minutes >= 60 ? Math.round(minutes / 60) + ' 小时' : minutes + ' 分钟')
        + '内没能取到结果，已停止自动取回。' + where + '；不要重发。' + (finding ? '最后一次：' + finding : '') };
  }

  // One more look found nothing final. An unresolved submission simply waits for the next one.
  function stillOpen(account, task, lost, finding, absentAt, unread = false) {
    history.noteCheck(task.id, finding, absentAt);
    const row = lost && history.awaited(task.id);
    // Login, network or a busy account can keep every look from reading: that gets much longer.
    const window = unread ? 12 * lostWindowMs : lostWindowMs;
    if (row && row.checks >= lostChecks && Date.now() - row.openedAt >= window) return abandon(account, task, row, finding);
    return { outcome: 'pending', finding };
  }

  // What a result read back after the fact means for its task.
  function judge(account, task, result, lost, onProgress) {
    const { id: taskId, tool: name, input } = task;
    // Set when the task ends undecided although the service can go on reading its object.
    let resume;
    try {
      // With a lost reply the row is kept or dropped below; an unresolved submission has none yet.
      if (!lost) resume = () => keepFetching(name, input.operation, result, account.id, taskId);
      noteLimit(name, input.operation, result, account.id);
      let open = unfinished.find(([field, value]) => result[field] === value);
      // A reply can be over moments before its file is attached, so a media failure needs a second look.
      if (lost && !open && Object.hasOwn(renderKeys, name) && (['generating', 'unknown', 'downloadFailed'].includes(result.mediaState)
          || (result.mediaState === 'failed' && !history.awaited(taskId)?.ref?.gone))) {
        open = ['mediaState', result.mediaState, renderKeys[name]];
      }
      if (open) {
        const [field, value, key] = open;
        // Nobody else waits for this one: go on reading it by its own ID.
        if (lost) {
          history.follow(taskId, { key, id: result[key], ...(value === 'failed' && { gone: true }) });
          return stillOpen(account, task, true, 'Google 已收到，还没做完。');
        }
        onProgress?.({ [key]: result[key], externalConversationId: result.externalConversationId, [field]: value, checkedAt: new Date().toISOString() });
        const run = runs[name];
        throw Object.assign(failure(503, run
          ? 'Google 已收到这次请求，还在进行，稍后用 get 或 status 回读，不要重发。' + key + '=' + result[key]
          : 'Google 已收到这次请求，还没做完。稍后用 ' + key + '=' + result[key] + ' 执行 get 回读，不要重发。', 'unknown'), { unsettled: true });
      }
      const final = conclude(name, input, result, { onProgress, accountId: account.id });
      history.dropAwaited(taskId);
      return { outcome: 'done', result: final };
    } catch (error) {
      history.dropAwaited(taskId);
      resume?.();
      return { outcome: 'failed', error };
    }
  }

  // A result that was still being made when its lost reply was recovered: a plain `get`.
  async function lookAgain(account, task, ref, writeArtifact, onProgress) {
    let result;
    try {
      result = await readBack(account, task.tool, ref.key, ref.id, { signal: shutdown.signal, writeArtifact });
    } catch (error) {
      checkOpen();
      return stillOpen(account, task, true, '这次没读到：' + directProbeReason(error, account.id), undefined, true);
    }
    return history.awaited(task.id) ? judge(account, task, result, true, onProgress) : { outcome: 'gone' };
  }

  // One free look at what became of an unresolved submission, or at a reply lost in a known
  // conversation. Nothing is ever sent again. Returns { outcome: pending | notSubmitted | done |
  // failed | abandoned | gone }, plus the result or the error.
  async function settlePending(task, { writeArtifact, onProgress, cancelled } = {}) {
    checkOpen();
    const { id: taskId, tool: name, input } = task;
    const found = read().accounts.find(a => a.id === task.accountId);
    const blocking = Boolean(found) && history.pending(found.id)?.taskId === taskId;
    const awaiting = found && !blocking && !live.has(taskId) ? history.awaited(taskId) : undefined;
    if (!blocking && !awaiting) return { outcome: 'gone' };
    const lost = !blocking;
    // The caller's cancel ends the fetching. Only an unresolved submission is still looked at,
    // because its account stays held until it is settled.
    if (lost && cancelled) {
      history.dropAwaited(taskId);
      return { outcome: 'gone' };
    }
    if (!found.enabled || found.transport !== 'gemini-webapi') return { outcome: 'pending', finding: '这个账号不能自动核对。' };
    if (awaiting?.ref) return lookAgain(found, task, awaiting.ref, writeArtifact, onProgress);
    const marked = account => lost ? history.awaited(taskId) : history.pending(account.id)?.taskId === taskId;
    return enqueue(found, async () => {
      const account = read().accounts.find(a => a.id === found.id && a.identity === found.identity);
      checkOpen();
      if (!account?.enabled || history.blocked(account) || !marked(account)) return { outcome: 'gone' };
      const waiting = (finding, absentAt) => stillOpen(account, task, lost, finding, absentAt);
      const service = await adapter(account);
      const files = outputs(writeArtifact);
      let previous, origin, reply, receipt;
      try {
        previous = history.submitted(account.id, name, taskId) ?? history.lookup(name, input, account.id);
        const source = podcastSource(name, input, account.id);
        const request = providerInput(input, previous);
        if (name === research && input.operation === 'run') delete request.externalConversationId;
        if (source) request.externalConversationId = source.externalConversationId;
        let assets;
        try {
          assets = await materials(home, account, input, previous?.refs, name);
          origin = history.source(account.id, input, assets.digests);
        } catch { /* Only file analysis needs its input again; the rest is known without it. */ }
        try { receipt = createReceipt(home, taskId).read(); } catch { /* The task's own time bounds the search. */ }
        reply = await service.reconcile(structuredClone(account), name, request, {
          signal: shutdown.signal, writeArtifact: files.write, attemptedAt: Date.parse(receipt?.attemptedAt ?? task.createdAt),
          conversation: receipt?.externalConversationId ?? awaiting?.externalId,
          readAsset(ref) {
            if (!assets) throw failure(503, 'Input file unavailable');
            return assets.read(ref);
          },
        });
      } catch (error) {
        checkOpen();
        if (error?.remoteState !== 'completed') {
          return stillOpen(account, task, lost, '这次没核对成：' + directProbeReason(error, account.id), undefined, true);
        }
        unblock(account, taskId);
        return { outcome: 'failed', error: emptyHanded(account, name, input, error, directProbeReason(error, account.id),
          { refs: [...new Set([...previous?.refs ?? [], ...references(input)])], taskId, onProgress }) };
      }
      const { outcome, complete } = reply;
      // Google named the conversation of a lost reply, so it did arrive: only its answer is waited for.
      if (lost && outcome !== 'done') {
        return waiting(outcome === 'running' ? 'Google 已收到，还在生成。' : '对话里还没读到这次的回复。');
      }
      if (outcome === 'unsent' || outcome === 'absent') {
        const now = Date.now();
        const since = history.pending(account.id).absentAt;
        // Counted from the send itself: the task may have queued for a long time before it.
        const sentAt = Date.parse(receipt?.attemptedAt ?? task.updatedAt);
        if (outcome === 'absent' && !complete) return waiting('还没找到这次提交，但最近的对话没能全部核对完。');
        if (outcome === 'absent' && !(now - sentAt >= absentAfterMs && since && now - since >= absentGapMs)) {
          return waiting('Google 那边还没有这次提交的记录，过一会儿再核对一次才能下结论。', now - sentAt >= absentAfterMs ? since ?? now : null);
        }
        try { await service.release(structuredClone(account), input.requestId, { signal: shutdown.signal }); } catch (error) {
          return waiting('确认没有提交，但本机标记没清掉：' + directProbeReason(error, account.id), since);
        }
        unblock(account, taskId);
        return { outcome: 'notSubmitted' };
      }
      if (outcome === 'running') return waiting('Google 已收到，还在生成。');
      if (outcome !== 'done') return waiting('记录不全，自动核对不了，需要人工核对。');
      let result;
      try {
        // A lost reply's row stays until the result is judged final, see judge().
        result = history.finish({ account, previous, name, input, result: reply.result, outputs: files,
          refs: [...new Set([...previous?.refs ?? [], ...references(input)])], origin, readOnly: false, taskId,
          keepPending: lost });
      } catch {
        // The worker already settled it: Google finished the request, only the local record failed.
        unblock(account, taskId);
        return { outcome: 'failed', error: failure(503, 'Google 已经完成这次请求，但成品没有通过核对，没有交付。可到 Gemini 网页的对话里查看，不要重发。', 'completed') };
      }
      if (!lost) unblock(account, taskId);
      else cache.delete(account);
      return judge(account, task, result, lost, onProgress);
    });
  }

  // A person checked it on the web. Works while the service runs; sends nothing.
  async function releasePending(accountId, taskId, requestId) {
    checkOpen();
    const account = read().accounts.find(a => a.id === accountId);
    if (!account) throw failure(409, '账号 ' + accountId + ' 不在当前配置里，请用离线命令处理。');
    return enqueue(account, async () => {
      checkOpen();
      if (history.pending(accountId)?.taskId !== taskId) throw failure(409, '这个任务没有未决的提交。');
      if (account.transport === 'gemini-webapi') {
        if (!requestId) throw failure(409, '找不到原任务的请求编号，请用离线命令处理。');
        try { await (await adapter(account)).release(structuredClone(account), requestId, { signal: shutdown.signal, confirmed: true }); } catch (error) {
          throw failure(503, '没有放开：' + directProbeReason(error, account.id));
        }
      }
      unblock(account, taskId);
    });
  }

  function moduleFor({ name, group, description, schemaFor }, operations, published) {
    return {
      name, pool: 'gemini', group, description, inputSchema: schemaFor(operations, published),
      execute: (input, context) => execute(name, input, context),
    };
  }

  const tools = definitions.map(def => moduleFor(def, def.operations));

  // Which of the listed operations subscription accounts serve alone, or alongside others.
  function served(accounts, id, operations) {
    const direct = [];
    const mixed = [];
    const models = new Set();
    for (const op of operations) {
      const able = accounts.filter(a => a.supportedOperations[id]?.includes(op));
      const own = able.filter(a => a.transport === 'gemini-webapi');
      if (own.length) (own.length === able.length ? direct : mixed).push(op);
      if (!modelChoices[id]?.includes(op) || !own.length) continue;
      // A model stays listed while its account is out of quota or cannot be asked, so that the
      // request reaches account selection, which says why.
      const known = read().accounts.filter(a => a.enabled && a.transport === 'gemini-webapi' && a.verified[id]?.includes(op));
      for (const account of known) {
        const status = accounts.find(a => a.id === account.id);
        if (status) (status.models ?? modelNames.models).forEach(model => models.add(model));
      }
    }
    return { direct, mixed, models: [...models].sort() };
  }

  // Local maintenance, reached only through the service's own HTTP route: no tool or MCP call
  // leads here. Each batch waits its turn in the account queue, so it never competes for a session.
  // `auto` marks the automatic sweep's own batch; `now` is the instant it judged by, which is
  // what the judgement behind the queue uses too, so a long wait can only make it stricter.
  async function removeConversations(selector, { auto = false, now } = {}) {
    checkOpen();
    const plan = planCleanup(home, selector, { apply: true });
    const batches = [];
    for (const item of plan.conversations.filter(item => item.status === 'deletable')) {
      const last = batches.at(-1);
      if (last?.accountId === item.accountId && last.ids.length < removalBatch) last.ids.push(item.id);
      else batches.push({ accountId: item.accountId, ids: [item.id] });
    }
    const outcomes = new Map();
    for (const { accountId, ids } of batches) {
      const key = id => JSON.stringify([accountId, id]);
      const account = read().accounts.find(item => item.id === accountId);
      let sent = [];
      try {
        await enqueue(account, async () => {
          checkCurrent(account, shutdown.signal);
          // A task may have started on one of them while this batch was waiting.
          const fresh = planCleanup(home, { ids, accountId }, { apply: true }).conversations;
          for (const item of fresh) if (item.status !== 'deletable') outcomes.set(key(item.id), item);
          sent = fresh.filter(item => item.status === 'deletable');
          // The automatic sweep judges its own rules again here, behind the queue: the setting
          // may have been turned off, or the conversation carried on with, while this batch waited.
          if (auto) {
            const judged = annotateAuto(home, { conversations: sent }, { now }).conversations;
            sent = judged.filter(item => item.auto?.state === 'due');
            for (const item of judged) {
              if (item.auto?.state === 'due') continue;
              outcomes.set(key(item.id), { status: 'skipped', reason: item.auto
                ? '排队期间它又有了新内容或还没到自动删除的时间，没有删'
                : '排队期间自动清理被关掉了，没有删' });
            }
          }
          if (!sent.length) return;
          const replies = await (await adapter(account)).removeConversations(structuredClone(account),
            sent.map(({ id, turnIds, attempted }) => ({ id, turnIds, attempted })), { signal: shutdown.signal });
          for (const { id, status } of replies) {
            const [state, reason] = removalOutcomes[status];
            if (state === 'deleted') recordRemoval(home, accountId, id, new Date().toISOString());
            else if (status === 'stillPresent' || status === 'unconfirmed') recordRemoval(home, accountId, id);
            outcomes.set(key(id), { status: state, reason });
          }
        });
      } catch (error) {
        const lost = error?.remoteState === 'unknown';
        const reason = lost ? '删除结果不明，再执行一次同样的命令即可核对。' : directProbeReason(error, accountId);
        for (const id of ids) {
          if (outcomes.has(key(id))) continue;
          if (lost && sent.some(item => item.id === id)) recordRemoval(home, accountId, id);
          // Nothing demonstrably reached Google, so nothing was learnt about this conversation.
          outcomes.set(key(id), { status: 'failed', reason, ...(lost ? {} : { notSent: true }) });
        }
      }
    }
    return {
      ...plan,
      conversations: plan.conversations.map(item => {
        const outcome = outcomes.get(JSON.stringify([item.accountId, item.id]));
        return outcome ? { ...item, status: outcome.status, reason: outcome.reason,
          ...(outcome.notSent && { notSent: true }) } : item;
      }),
    };
  }

  async function availableTools() {
    const { accounts, tools: states, probePending } = await listing(listWaitMs);
    const available = states.flatMap((tool, i) => tool.available
      ? [moduleFor(definitions[i], tool.operations, served(accounts, tool.id, tool.operations))] : []);
    if (probePending) Object.defineProperty(available, 'probePending', { value: true });
    return available;
  }

  function close() {
    if (!closing) {
      shutdown.abort();
      closing = Promise.allSettled([...tails.values(), ...inFlight]).then(async () => {
        history.close();
        await Promise.allSettled([provider, direct].map(async pending => (await pending)?.close?.()));
      });
    }
    return closing;
  }

  // Explicitly read-only diagnostics. A shared worker cannot renew through Chrome or save cookies.
  async function readQuota(id, signal) {
    const accounts = read().accounts.filter(a => (!id || a.id === id) && a.transport === 'gemini-webapi');
    return Promise.all(accounts.map(async account => {
      const why = disabled(account) ?? history.blocked(account);
      if (why) return unavailable(account, why);
      try {
        const sample = await (await adapter(account)).probe(structuredClone(account), { signal, fresh: true, shared: true });
        checkCurrent(account, signal);
        return restrict(account, assess(account, sample, implemented));
      } catch (error) {
        return unavailable(account, directProbeReason(error, account.id));
      }
    }));
  }

  return { tools, describe, readQuota, availableTools, prepare, admissionDiagnostic, pendingDiagnostic, pendingSubmissions, settlePending,
    lostReplies, recovery, resumeFollow, releasePending, releaseAttempt, invalidate, removeConversations, close,
    dedicated: id => Boolean(dedicated(id)), occupy };
}
