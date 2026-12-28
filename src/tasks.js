import { interruptBatch } from './store.js';
import { notebookRecovery } from './notebook-recovery.js';
import { localNames } from './account-names.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cleanupReport } from './gemini/cleanup.js';
import { failoverEnabled } from './gemini/access/failover.js';
import { describeIssues, missingTarget, operationsOf, refusal } from './refusals.js';

function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// Cancelled by a caller while running. Records from before `cancelledAt` are told by what only
// cancel writes: not retryable, without any error.
const cancelledByCaller = task => Boolean(task?.cancelledAt)
  || (task?.status === 'interrupted' && task.retryable === false && task.error === undefined);

function checkDirectory(directory) {
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Unsafe artifact directory: ${directory}`);
  }
}

function ensureDirectory(directory) {
  const parent = path.dirname(directory);
  if (parent !== directory) ensureDirectory(parent);
  try {
    checkDirectory(directory);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    mkdirSync(directory);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  checkDirectory(directory);
}

function saveArtifact(home, id, name, data) {
  if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
    throw new TypeError('Expected text or binary artifact data');
  }
  // Use a single portable filename, excluding Windows device aliases and ADS.
  if (typeof name !== 'string' || !name || /[<>:"/\\|?*\u0000-\u001f]/u.test(name)
      || /[. ]$/u.test(name)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\s*\.|$)/iu.test(name)) {
    throw new Error('Invalid artifact filename');
  }
  const directory = path.join(home, 'artifacts', id);
  ensureDirectory(directory);
  const target = path.join(directory, name);
  writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
  return target;
}

function publicTask(task) {
  if (!task || !Object.hasOwn(task, 'revisionGet')) return task;
  const { revisionGet, ...visible } = task;
  return visible;
}

// Old tasks have no marker and may only satisfy ordinary get requests.
function checkRetry(previous, name, input, revisionGet) {
  const { accountId, ...params } = input;
  const { accountId: originalAccount, ...original } = previous.input;
  const bound = previous.accountId ?? originalAccount;
  if ((previous.revisionGet ?? false) !== revisionGet || previous.tool !== name || !isDeepStrictEqual(original, params)
      || (accountId !== undefined && bound !== undefined && accountId !== bound)) {
    throw requestError('Conflicting request ID', 409);
  }
  return previous;
}

// How long after the last look an unresolved submission is checked again: soon at first, then
// every minute, every five, and once an hour after a day.
function checkDelay(checks, ageMs) {
  return ageMs > 24 * 60 * 60_000 ? 60 * 60_000 : checks < 1 ? 20_000 : checks < 10 ? 60_000 : 5 * 60_000;
}

export function createTasks(store, home, gemini, access) {
  const artifactHome = path.resolve(home);
  const notebook = notebookRecovery(store, home,
    (id, folder, name, data) => saveArtifact(artifactHome, path.join(id, 'reconciled-' + folder), name, data));
  const active = new Map();
  const pending = new Map();
  const accountQueues = new Map();
  // The entry each account is working for right now, so a queued task can name it.
  const holders = new Map();
  // Accepted and unfinished work per account, from the moment the account is chosen.
  const loads = new Map();
  const shutdown = new AbortController();
  let watch;
  const checking = new Map();
  let closed = false;
  let paused = false;
  let background = 0;
  // Cancellation can remove an active entry before its worker has actually returned.
  async function track(work) {
    background++;
    try { return await work(); }
    finally { background--; }
  }

  function pauseForUpdate() {
    if (closed || paused || active.size || pending.size || accountQueues.size || checking.size
        || background || gemini.pendingSubmissions().length !== 0 || gemini.lostReplies().length !== 0
        || store.list().some(task => !['succeeded', 'failed', 'interrupted', 'cancelled'].includes(task.status)
          || task.notebookFetch || (task.recovery !== undefined && task.recovery?.state !== 'gaveUp'))) return false;
    paused = true;
    return true;
  }

  function setEnabled(kind, id, enabled) {
    store.setEnabled(kind, id, enabled);
    const pool = kind === 'pool' ? id : store.getTool(id).pool;
    if (!enabled && (kind === 'pool' && id === 'notebook' || id === 'notebook.studio')) {
      notebook.disable();
      for (const entry of active.values()) {
        if (entry.task.tool === 'notebook.studio') {
          entry.noRecovery = true;
          if (entry.task.notebookFetch) entry.task = transition(entry.task, entry.task.status, { notebookFetch: undefined });
        }
      }
    }
    if (pool === 'gemini') gemini?.invalidate?.();
  }

  async function describe() {
    let state;
    try {
      state = await gemini?.describe();
    } catch {
      // An unavailable probe must not hide preferences or expose its raw error.
    }
    const catalog = store.describe();
    const byId = new Map(state?.tools.map(item => [item.id, item]));
    for (const row of catalog.tools) {
      if (!row.effective) row.reason = row.enabled ? 'Pool disabled' : 'Tool disabled';
      if (row.pool !== 'gemini') {
        const reason = row.effective && store.getTool(row.id).unavailable?.();
        if (reason) Object.assign(row, { effective: false, reason });
        continue;
      }
      const detail = byId.get(row.id);
      row.effective = row.effective && detail?.available === true && detail.operations.length > 0;
      row.operations = row.effective ? detail.operations : [];
      if (!row.effective) row.reason ??= detail?.reason || 'Gemini unavailable';
    }
    let names;
    try { names = localNames(home); } catch { /* Account diagnostics remain available. */ }
    const show = names?.show ?? (row => row);
    for (const pool of catalog.pools) {
      const ask = catalog.tools.filter(row => row.pool === pool.id).map(row => store.getTool(row.id).poolAccounts).find(Boolean);
      const accounts = ask?.();
      if (accounts?.length) pool.accounts = accounts.map(show);
    }
    catalog.accounts = (state?.accounts ?? []).map(show);
    catalog.registryVersion = createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
    return catalog;
  }

  async function listTools() {
    let available = [];
    if (store.listTools().some(tool => tool.pool === 'gemini')) {
      try {
        available = await gemini.availableTools();
      } catch {
        // Keep local tools accessible even when Gemini discovery fails.
      }
    }
    const byName = new Map(available.map(tool => [tool.name, tool]));
    const enabled = store.listTools().filter(tool => !tool.unavailable?.());
    const listed = enabled.map(tool => tool.pool === 'gemini' ? byName.get(tool.name) : tool)
      .filter(Boolean);
    if (available.probePending === true && enabled.some(tool => tool.pool === 'gemini')) {
      Object.defineProperty(listed, 'probePending', { value: true });
    }
    return listed;
  }

  function transition(task, status, fields = {}) {
    const updated = { ...task, ...fields, status, updatedAt: new Date().toISOString() };
    store.save(updated);
    return updated;
  }

  async function run(entry) {
    const { id } = entry.task;
    if (closed || active.get(id) !== entry) return;
    if (!store.isToolEnabled(entry.tool)) {
      transition(entry.task, 'failed', { error: 'Tool unavailable', remoteState: 'notStarted' });
      active.delete(id);
      return;
    }
    // What each account already spent on this task, when a turn that delivered nothing is done
    // again elsewhere. Empty unless the owner turned that on; see gemini/access/failover.js.
    const spent = [];
    for (;;) {
      // A task that could go to several accounts has it from its turn.
      const accountId = entry.turn?.accountId ?? entry.task.accountId;
      entry.task = transition(entry.task, 'running',
        { ...(accountId !== undefined && { accountId }), ...(spent.length && { attempts: [...spent] }) });

      let status;
      let fields;
      let failed;
      try {
        const expectedIdentity = entry.identities?.get(accountId);
        if (entry.identities && notebook.identities([accountId]).get(accountId) !== expectedIdentity) {
          throw Object.assign(requestError('BINDING_CHANGED: 账号绑定已变，未提交。', 409), { remoteState: 'notStarted' });
        }
        const original = notebook.binding(entry.task, expectedIdentity);
        const result = await entry.tool.execute(structuredClone(entry.task.input), {
          signal: entry.controller.signal,
          accountId,
          taskId: id,
          ...(expectedIdentity && { expectedIdentity }),
          ...(entry.task.revisionGet === true && { requireRevisionReceipt: true, expectedKind: 'slides' }),
          assertEnabled: () => {
            entry.controller.signal.throwIfAborted();
            checkEnabled(entry.tool);
          },
          // Saved with the task, so an interrupted wait still tells how to read back.
          onProgress(progress) {
            if (closed || active.get(id) !== entry) return;
            const receipt = !entry.noRecovery && notebook.receipt(entry.task, progress, original);
            entry.task = transition(entry.task, 'running', { progress, ...(receipt && { notebookFetch: receipt }) });
          },
          releaseAccount() {
            for (const place of entry.places.values()) place.waiting = false;
            entry.turn?.over.resolve();
          },
          // Lets go of the account and goes on with the first of these to come free. Only for tools
          // that name several, and not when the caller chose the account.
          ...(entry.tool.accounts && entry.task.input.accountId === undefined && { changeAccount: ids => changeAccount(entry, ids) }),
          writeArtifact(name, data) {
            entry.controller.signal.throwIfAborted();
            if (closed || active.get(id) !== entry) throw new Error('Task is no longer active');
            try {
              return saveArtifact(artifactHome, id, name, data);
            } catch (error) {
              // A later attempt writes beside what the one before left, never over it.
              if (error?.code !== 'EEXIST' || !spent.length) throw error;
              return saveArtifact(artifactHome, id, 'attempt-' + (spent.length + 1) + '-' + name, data);
            }
          },
        });
        status = 'succeeded';
        fields = { result, progress: undefined };
      } catch (error) {
        failed = error;
        // Unsettled: the wait is over, but the remote result is still open and can be read back.
        status = error?.unsettled ? 'interrupted' : 'failed';
        fields = accountId ? {
          error: error?.statusCode ? error.message : 'Gemini execution failed',
          remoteState: error?.remoteState ?? 'unknown',
          retryable: false,
        } : { error: error instanceof Error ? error.message : String(error) };
      }
      // Cancellation and close both detach entries before aborting execution.
      if (closed || active.get(id) !== entry) return;
      // Moving to another account must never keep a task from being closed: it stays as it is.
      let moved;
      try {
        moved = failed && accountId !== undefined && await switchAccount(entry, failed, spent, fields.error);
      } catch { /* The failure above is the task's answer. */ }
      if (moved) continue;
      if (closed || active.get(id) !== entry) return;
      if (spent.length) {
        fields.attempts = [...spent];
        // An earlier attempt did reach Google: whatever became of this one, quota went.
        if (fields.remoteState === 'notStarted') fields.remoteState = 'completed';
        if (failed) fields.error += '\n先前试过的账号：' + spent.map(item => item.accountId + '（' + item.error + '）').join('；');
      }
      // Not final either while the service is still going to fetch the result by itself.
      if (accountId && fields.remoteState === 'unknown' && entry.task.tool !== 'notebook.studio'
          && gemini?.recovery?.(entry.task)) status = 'interrupted';
      if (entry.task.notebookFetch) {
        fields.notebookFetch = notebook.afterRun(entry.task, failed);
        if (fields.notebookFetch) {
          status = 'interrupted';
          if (entry.task.progress.ready) fields.remoteState = 'completed';
        }
      }
      transition(entry.task, status, fields);
      active.delete(id);
      return;
    }
  }

  // With the setting on: a turn Google ended having delivered nothing is done once more on another
  // account, each account at most once. Nothing of the attempt may still be open, and only the
  // gateway decides whether the request itself may move. Returns the next account, or nothing.
  async function switchAccount(entry, error, spent, message) {
    const { task, tool } = entry;
    if (error?.switchable !== true || tool.pool !== 'gemini' || !failoverEnabled(home)) return;
    if (!gemini?.releaseAttempt?.(task.id)) return;
    const used = [...spent.map(item => item.accountId), task.accountId];
    let binding;
    try {
      endTurn(entry);
      binding = await gemini.prepare(tool.name, structuredClone(task.input),
        { load, claim(id) { entry.places.set(id, join(id)); }, skip: used });
    } catch {
      // No other account can take it: the failure as it stands is the task's answer.
      return;
    }
    const accountId = binding?.accountId;
    if (typeof accountId !== 'string' || !accountId.trim() || used.includes(accountId)) return;
    // Cancelled or closed while the account was being chosen: that decision stands.
    if (closed || active.get(task.id) !== entry) return;
    spent.push({ accountId: task.accountId, error: message, remoteState: error.remoteState ?? 'completed',
      at: new Date().toISOString(), ...(task.progress && { progress: task.progress }) });
    entry.task = transition(task, 'queued',
      { accountId, attempts: [...spent], error: undefined, remoteState: undefined, retryable: undefined, progress: undefined });
    await takeTurn(entry);
    if (closed || active.get(task.id) !== entry) return;
    return accountId;
  }

  // Serialize execution per bound account, including an abort still settling upstream.
  // A task that only waits for a remote result may let the next one start.
  // So does a lookup the provider can answer beside the account's other work.
  function schedule(entry) {
    if (!entry.task.accountId || entry.concurrent) return track(() => run(entry));
    takeTurn(entry).then(() => track(() => run(entry))).finally(() => endTurn(entry));
  }

  // Waits in the queue of every account the entry has a place on, and takes the first turn that
  // comes. The other queues pass it over, so a free account is never left idle for a busy one.
  function takeTurn(entry) {
    const taken = Promise.withResolvers();
    const ids = [...entry.places.keys()];
    let left = ids.length;
    let done = false;
    for (const accountId of ids) {
      const tail = accountQueues.get(accountId) ?? Promise.resolve();
      const next = tail.then(() => {
        left--;
        // Another queue was first. The place here was given up then; one that is there now belongs
        // to a later turn, after a change of account.
        if (done) return;
        // By now the account may have run out. The last one is left to the tool to refuse.
        if (left && !entry.tool.accounts(entry.task.input).includes(accountId)) {
          dropPlace(entry, accountId);
          return countOne(entry);
        }
        done = true;
        for (const other of ids) if (other !== accountId) dropPlace(entry, other);
        countOne(entry);
        entry.turn = { accountId, over: Promise.withResolvers() };
        holders.set(accountId, entry);
        taken.resolve();
        return entry.turn.over.promise;
      }).finally(() => {
        if (holders.get(accountId) === entry) holders.delete(accountId);
        if (accountQueues.get(accountId) === next) accountQueues.delete(accountId);
      });
      accountQueues.set(accountId, next);
    }
    return taken.promise;
  }

  function endTurn(entry) {
    for (const accountId of [...entry.places.keys()]) dropPlace(entry, accountId);
    entry.turn?.over.resolve();
  }

  // Queued again meanwhile: nothing is under way, which a cancel or a restart must be able to tell.
  async function changeAccount(entry, ids) {
    const check = () => {
      entry.controller.signal.throwIfAborted();
      if (closed || active.get(entry.task.id) !== entry) throw new Error('Task is no longer active');
    };
    check();
    endTurn(entry);
    const accountId = quietest(ids);
    for (const id of ids) entry.places.set(id, { waiting: true });
    countOne(entry);
    entry.task = transition(entry.task, 'queued', { accountId });
    await takeTurn(entry);
    check();
    entry.task = transition(entry.task, 'running', { accountId: entry.turn.accountId });
    return entry.turn.accountId;
  }

  // Take a place on an account. `waiting` turns false once the task no longer keeps others waiting.
  function join(accountId, place = { waiting: true }) {
    if (!loads.has(accountId)) loads.set(accountId, new Set());
    loads.get(accountId).add(place);
    return place;
  }

  function leave(accountId, place) {
    const places = loads.get(accountId);
    places?.delete(place);
    if (places && !places.size) loads.delete(accountId);
  }

  function dropPlace(entry, accountId) {
    leave(accountId, entry.places.get(accountId));
    entry.places.delete(accountId);
  }

  // One task is one load, whatever queues it stands in: it counts for the first of its accounts, as
  // it would if that were the only one, and for the one it got once it has its turn. Counted for
  // all, it would make every account of its pool look busy to the choice for Gemini requests.
  function countOne({ places }) {
    const [first] = places;
    if (first) join(...first);
  }

  function load(accountId) {
    const places = [...loads.get(accountId) ?? []];
    const waiting = places.filter(place => place.waiting).length;
    return { waiting, background: places.length - waiting };
  }

  // The first of the accounts with the shortest queue.
  function quietest(ids) {
    const inLine = id => [...active.values()].filter(entry => entry.places.get(id)?.waiting).length;
    return ids.reduce((best, id) => inLine(id) < inLine(best) ? id : best);
  }

  function checkEnabled(tool) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    if (!store.isToolEnabled(tool)) {
      throw Object.assign(requestError('Tool unavailable', 404), { remoteState: 'notStarted' });
    }
  }

  async function admit(tool, input, revisionGet) {
    const places = new Map();
    try {
      return await enter(tool, input, places, revisionGet);
    } catch (error) {
      for (const [accountId, place] of places) leave(accountId, place);
      throw error;
    }
  }

  async function enter(tool, input, places, revisionGet) {
    checkEnabled(tool);
    const problem = access?.problem(tool, input);
    if (problem) throw requestError(problem, 409);
    const { name } = tool;
    const { requestId } = input;
    let accountId;
    let concurrent = false;
    if (tool.pool === 'gemini') {
      const listed = await listTools();
      const live = listed.find(candidate => candidate.name === name);
      // A partial discovery result cannot decide admission. prepare awaits fresh evidence.
      const held = live?.inputSchema.safeParse(input).success ? undefined : gemini.pendingDiagnostic?.(name, input);
      if (held) throw refusal(503, held);
      const checked = listed.probePending ? undefined : live?.inputSchema.safeParse(input);
      if (!listed.probePending && !checked?.success) {
        const reason = gemini.admissionDiagnostic?.(name, input);
        // Not listed at all, or a probe says why: that is real unavailability.
        if (access && (reason || !live)) throw requestError(access.explain(reason), 409);
        if (reason || !live) throw requestError(reason ?? 'Tool unavailable', 404);
        const open = operationsOf(live.inputSchema);
        if (input.operation !== undefined && open.length && !open.includes(input.operation)) {
          throw refusal(404, name + ' 的 ' + input.operation + ' 操作当前没有开放（没有符合条件的账号提供它）。当前可用操作：'
            + open.join('/'));
        }
        throw refusal(400, 'Invalid tool input: ' + describeIssues(checked.error.issues, input));
      }
      checkEnabled(tool);
      let binding;
      try {
        binding = await gemini.prepare(name, structuredClone(input), { load, claim(id) {
          places.set(id, join(id));
        } });
      } catch (error) {
        if (access && error?.message?.startsWith('LOGIN_REQUIRED: ')) throw requestError(access.explain(error.message), 409);
        throw error?.statusCode === 404 ? missingTarget(name, input) : error;
      }
      accountId = binding?.accountId;
      concurrent = binding?.concurrent === true;
      if (typeof accountId !== 'string' || !accountId.trim()
          || (input.accountId !== undefined && input.accountId !== accountId)) {
        throw requestError('Invalid account binding', 409);
      }
      checkEnabled(tool);
    } else if (tool.bind) {
      accountId = tool.bind(input);
      // A lookup that changes nothing waits for nobody.
      concurrent = tool.concurrent?.(input) === true;
      // Any of several accounts will do: which one it gets shows when the first is free.
      const ids = tool.accounts?.(input) ?? [];
      if (ids.length > 1) {
        accountId = quietest(ids);
        for (const id of ids) places.set(id, { waiting: true });
        countOne({ places });
      }
    }

    // An account chosen without claim() still counts as occupied from here on.
    if (accountId !== undefined && !places.size && !concurrent) places.set(accountId, join(accountId));
    const now = new Date().toISOString();
    const task = {
      id: randomUUID(),
      tool: name,
      status: 'queued',
      ...(requestId !== undefined ? { requestId } : {}),
      ...(revisionGet && { revisionGet: true }),
      ...(accountId !== undefined ? { accountId } : {}),
      input,
      createdAt: now,
      updatedAt: now,
    };
    const identities = tool.pool === 'notebook' ? notebook.identities([accountId, ...places.keys()]) : undefined;
    store.save(task);
    const entry = { task, tool, identities, controller: new AbortController(), places, concurrent };
    active.set(task.id, entry);
    entry.immediate = setImmediate(() => schedule(entry));
    return structuredClone(task);
  }

  async function invalidInput(tool, input, issues) {
    let message = 'Invalid tool input: ' + describeIssues(issues, input);
    const defined = operationsOf(tool.inputSchema);
    // A missing or unknown operation: also say which ones can be used right now.
    if (defined.length && !defined.includes(input?.operation)) {
      let open = [];
      try {
        open = operationsOf((await listTools()).find(item => item.name === tool.name)?.inputSchema);
      } catch {
        // The refusal stands without the list.
      }
      if (open.length) message += '。当前可用操作：' + open.join('/');
    }
    return refusal(400, message);
  }

  async function submit(name, input, options) {
    if (paused) throw requestError('服务正在更新，请稍后再试。', 503);
    return track(async () => annotate(await accept(name, input, options)));
  }

  async function accept(name, input, { replayOnly = false, requireRevisionReceipt, expectedKind } = {}) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const tool = store.getTool(name);
    if (!tool) throw requestError('Tool unavailable', 404);
    if (typeof input?.accountId === 'string' && tool.pool !== 'test') {
      try { input = { ...input, accountId: localNames(home).resolve(input.accountId) }; }
      catch (error) { throw requestError(error.message, 400); }
    }
    // The full schema is stable even when a previously accepted operation is hidden.
    const result = tool.inputSchema.safeParse(input);
    if (!result.success) {
      const problem = !replayOnly && store.isToolEnabled(tool) && access?.problem(tool, input ?? {});
      if (problem) throw requestError(problem, 409);
      throw await invalidInput(tool, input, result.error.issues);
    }
    const parsed = JSON.parse(JSON.stringify(result.data));
    // Only the internal recovery caller supplies these options. Never merge a caller
    // object with the execution context or infer a proof requirement from public input.
    const revisionGet = requireRevisionReceipt !== undefined || expectedKind !== undefined;
    if (revisionGet && (name !== 'notebook.studio' || parsed.operation !== 'get'
        || requireRevisionReceipt !== true || expectedKind !== 'slides')) {
      throw requestError('Invalid revision retrieval options', 400);
    }
    const { requestId } = parsed;
    if (requestId === undefined) {
      if (replayOnly) throw requestError('Tool unavailable', 404);
      return admit(tool, parsed, revisionGet);
    }
    const previous = store.findRequest(requestId);
    if (previous) return checkRetry(previous, name, parsed, revisionGet);

    // One preparation per key across HTTP, CLI and MCP. Other keys proceed independently.
    const current = pending.get(requestId);
    if (current) {
      // Reject known conflicts immediately. An implicit account is known only after prepare.
      checkRetry(current, name, parsed, revisionGet);
      const original = await current.submission;
      return structuredClone(checkRetry(original, name, parsed, revisionGet));
    }
    // The tool may have become available since the bridge's last discovery.
    // A lookup must never fall through to a new admission.
    if (replayOnly) throw requestError('Tool unavailable', 404);
    const submission = admit(tool, parsed, revisionGet);
    pending.set(requestId, { tool: name, input: parsed, revisionGet, submission });
    try {
      return await submission;
    } finally {
      pending.delete(requestId);
    }
  }

  // What a queued task is waiting for, or whether an unknown result is still being fetched.
  // Derived when read, never stored.
  function annotate(task, names) {
    task = publicTask(task);
    if (task?.notebookFetch) task = notebook.visible(task);
    if (task?.accountId) {
      try {
        names ??= localNames(home);
        task = names.show(task);
      } catch { /* A damaged account list must not prevent historical retrieval. */ }
    }
    if (task?.status === 'interrupted' && task.tool !== 'notebook.studio' && task.accountId && !active.has(task.id) && !cancelledByCaller(task)) {
      const recovery = gemini?.recovery?.(task);
      return recovery ? { ...task, recovery } : task;
    }
    // Only account work ever waits for another task; local tools start at once.
    if (task?.status !== 'queued' || !task.accountId || active.get(task.id)?.concurrent) return task;
    const ids = [...active.get(task.id)?.places.keys() ?? []];
    const reasons = (ids.length ? ids : [task.accountId]).map(id => waitingFor(task, id, names?.name(id) ?? id));
    // One of its accounts is free: it is about to start.
    if (!reasons.every(Boolean)) return task;
    return { ...task, queueReason: reasons.join('') + (reasons.length > 1 ? '哪个账号先空出来就用哪个。' : '') };
  }

  function waitingFor(task, accountId, label) {
    const holder = holders.get(accountId);
    let ahead = 0;
    for (const entry of active.values()) {
      if (entry.task.id === task.id) break;
      if (entry !== holder && entry.places.get(accountId)?.waiting) ahead++;
    }
    if (holder && holder.task.id !== task.id) {
      const doing = active.get(holder.task.id) === holder ? '正在执行任务' : '正在结束已取消的任务';
      return `账号 ${label} ${doing} ${holder.task.id}（${holder.task.tool}）`
        + (ahead ? `，它后面还有 ${ahead} 个任务排在本任务前面` : '') + '。';
    }
    if (ahead) return `账号 ${label} 前面还有 ${ahead} 个任务在排队。`;
  }

  function getTask(id) {
    return annotate(store.get(id));
  }

  function listTasks() {
    let names;
    try { names = localNames(home); } catch { /* Fall back to the original ids. */ }
    return store.list().map(task => annotate(task, names));
  }

  function cancel(id) {
    const task = store.get(id);
    if (!closed && task?.status === 'interrupted' && task.notebookFetch) return notebook.cancel(task);
    if (!task || !['queued', 'running'].includes(task.status) || closed) return notebook.visible(task);
    const stopped = task.accountId && task.status === 'running'
      ? transition(interruptBatch(task), 'interrupted', {
        remoteState: task.tool === 'notebook.studio' && task.progress?.ready === true
          && task.progress.notebookId && task.progress.artifactId ? 'completed' : 'unknown',
        ...(task.notebookFetch && { notebookFetch: undefined }), retryable: false, cancelledAt: new Date().toISOString(),
      })
      : transition(task, 'cancelled',
        task.accountId ? { remoteState: task.attempts?.length ? 'completed' : 'notStarted' } : {});
    const entry = active.get(id);
    if (entry) {
      active.delete(id);
      clearImmediate(entry.immediate);
      // Never started: nothing else would give its place back.
      if (task.status === 'queued') for (const accountId of [...entry.places.keys()]) dropPlace(entry, accountId);
      entry.controller.abort();
    }
    return stopped;
  }

  // Unresolved submissions, with the task behind each and what to do about it.
  function pendingSubmissions() {
    return (gemini?.pendingSubmissions?.() ?? []).map(row => {
      const task = store.get(row.taskId);
      return { ...row, ...(task && { tool: task.tool, operation: task.input.operation, submittedAt: task.createdAt }),
        next: row.automatic && task
          ? '服务在后台只读核对，确认后自动收尾。急用可以运行 gmax pending check ' + row.taskId
            + '；一直核对不出来，就到 Gemini 网页看这次提交有没有结果，再运行 gmax pending release ' + row.taskId + ' --confirm'
          : '请到 Gemini 网页看这次提交有没有结果，再运行 gmax pending release ' + row.taskId + ' --confirm' };
    });
  }

  // Replies lost in a known conversation: nothing blocks, the service just fetches them again.
  function lostReplies() {
    return (gemini?.lostReplies?.() ?? []).map(row => {
      const task = store.get(row.taskId);
      return { ...row, ...(task && { tool: task.tool, operation: task.input.operation, submittedAt: task.createdAt }) };
    });
  }

  // Looks once at what became of an unresolved submission and closes its task when that is known.
  // Reads only: the request is never sent again.
  function checkPending(id) {
    const current = checking.get(id);
    if (current) return current;
    const work = settle(id).finally(() => checking.delete(id));
    checking.set(id, work);
    return work;
  }

  async function settle(id) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const task = store.get(id);
    if (!task || active.has(id)) return { taskId: id, outcome: 'gone' };
    let progress;
    // Its own folder: an earlier attempt may have left a file of the same name.
    const folder = path.join(id, 'reconciled-' + Date.now());
    // A cancelled task keeps the state the cancel gave it, whatever a check finds.
    const cancelled = cancelledByCaller(task);
    const { outcome, finding, result, error, progress: left } = await gemini.settlePending(task, {
      cancelled,
      onProgress(value) { progress = value; },
      writeArtifact: (name, data) => saveArtifact(artifactHome, folder, name, data),
    });
    const close = (status, fields) => transition(store.get(id), status,
      { error: undefined, remoteState: undefined, retryable: undefined, recovery: undefined, progress, ...fields,
        reconciledAt: new Date().toISOString() });
    const answer = { taskId: id, accountId: task.accountId, outcome, ...(finding && { finding }) };
    if (cancelled) return answer;
    // Given up: the outcome stays unknown, and the task keeps saying where to look.
    if (outcome === 'abandoned') {
      const current = store.get(id);
      transition(current, 'interrupted', { error, remoteState: 'unknown', retryable: false,
        progress: { ...current.progress, ...left }, recovery: { state: 'gaveUp', at: new Date().toISOString() } });
    }
    if (outcome === 'done') close('succeeded', { result });
    if (outcome === 'failed') {
      close(error?.unsettled ? 'interrupted' : 'failed', { error: error.message, remoteState: error.remoteState ?? 'completed', retryable: false });
    }
    if (outcome === 'notSubmitted') {
      close('failed', { error: '自动核对过了：Google 那边没有这次提交，没有产生结果，账号已放开。需要的话用新的 requestId 再提交一次。',
        remoteState: 'notStarted', retryable: false });
    }
    return answer;
  }

  // Once, as the service starts: tasks whose wait was cut off go back to being read.
  function resumeWaiting() {
    for (const task of store.list()) {
      if (task.status !== 'interrupted' || task.remoteState !== 'unknown' || !task.accountId || active.has(task.id)
          || task.tool === 'notebook.studio' || task.recovery || task.manuallyReleasedAt || task.conversationDeleted || cancelledByCaller(task)) continue;
      // One unreadable task must not keep the service from starting.
      try { gemini?.resumeFollow?.(task); } catch { /* It stays readable with get. */ }
    }
  }

  // Once, as the service starts: a tool that can look up what became of a cut-off request does so,
  // one after another. Reads only, nothing is sent again.
  async function lookBack() {
    for (const { id } of store.list()) {
      if (closed) return;
      try {
        const task = store.get(id);
        const tool = store.getTool(task.tool);
        if (!tool?.lookBack || !store.isToolEnabled(tool) || active.has(id) || task.remoteState !== 'unknown'
            || !['failed', 'interrupted'].includes(task.status) || task.lookedBackAt || cancelledByCaller(task)) continue;
        const look = tool.lookBack(task, store.list());
        if (!look) continue;
        let result;
        try {
          result = await look(shutdown.signal);
        } catch (error) {
          // Not found is an answer. Anything else, such as no network yet, is tried at the next start.
          if (error.code !== 'CONVERSATION_NOT_FOUND') continue;
        }
        if (closed) return;
        const current = store.get(id);
        if (current.remoteState !== 'unknown') continue;
        const lookedBackAt = new Date().toISOString();
        if (result) {
          transition(current, 'succeeded', { result, error: undefined, remoteState: undefined, retryable: undefined,
            progress: undefined, lookedBackAt, reconciledAt: lookedBackAt });
        } else {
          store.save({ ...current, lookedBackAt });
        }
      } catch { /* One task must not keep the others from being looked up. */ }
    }
  }

  // Runs for as long as the service does. Each round only looks at what is due.
  function watchPending({ everyMs = 10_000, delayFor = checkDelay } = {}) {
    if (watch || closed) return;
    resumeWaiting();
    track(lookBack);
    watch = setInterval(() => {
      if (paused) return;
      try { notebook.poll(delayFor); } catch { /* Retry on the next tick. */ }
      let rows = [];
      try { rows = [...pendingSubmissions(), ...lostReplies()]; } catch { /* Tried again next round. */ }
      for (const { taskId, automatic, submittedAt, checks, checkedAt } of rows) {
        if (!automatic || !submittedAt || checking.has(taskId) || active.has(taskId)) continue;
        const age = Date.now() - Date.parse(submittedAt);
        const since = Date.parse(checkedAt ?? store.get(taskId).updatedAt);
        if (Date.now() - since >= delayFor(checks, age)) checkPending(taskId).catch(() => {});
      }
    }, everyMs);
    watch.unref();
  }

  // After a person looked it up on the web. The service keeps running.
  async function releasePending(id) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const row = pendingSubmissions().find(item => item.taskId === id);
    if (!row) throw requestError('这个任务没有未决的提交。用 gmax pending 查看清单。', 404);
    await gemini.releasePending(row.accountId, id, store.get(id)?.input.requestId);
    const task = store.get(id);
    if (task) store.save({ ...task, manuallyReleasedAt: new Date().toISOString() });
    return { taskId: id, accountId: row.accountId, outcome: 'released' };
  }

  // Deletes recorded Gemini conversations and notes it on the tasks that used them.
  // Served over HTTP for the local CLI only.
  async function removeConversations(selector, options) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const plan = await gemini.removeConversations(selector, options);
    const at = new Date().toISOString();
    for (const item of plan.conversations) {
      if (item.status !== 'deleted') continue;
      for (const id of item.taskIds) {
        const task = store.get(id);
        if (task && !task.conversationDeleted && !active.has(id)) {
          store.save({ ...task, conversationDeleted: { externalConversationId: item.id, at } });
        }
      }
    }
    return cleanupReport(plan, { dryRun: false });
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    shutdown.abort();
    notebook.close();
    for (const entry of active.values()) {
      clearImmediate(entry.immediate);
      entry.controller.abort();
    }
    active.clear();
    store.interrupt();
  }

  return { describe, setEnabled, listTools, submit, getTask, list: listTasks, cancel: id => publicTask(cancel(id)),
    removeConversations: (...args) => {
      if (paused) throw requestError('服务正在更新，请稍后再试。', 503);
      return track(() => removeConversations(...args));
    },
    pauseForUpdate, resumeAfterUpdate() { paused = false; },
    pendingSubmissions, lostReplies, checkPending, watchPending, releasePending, close };
}
