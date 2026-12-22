import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

function requestError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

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

function checkRetry(previous, name, input) {
  const { accountId, ...params } = input;
  const { accountId: originalAccount, ...original } = previous.input;
  const bound = previous.accountId ?? originalAccount;
  if (previous.tool !== name || !isDeepStrictEqual(original, params)
      || (accountId !== undefined && bound !== undefined && accountId !== bound)) {
    throw requestError('Conflicting request ID', 409);
  }
  return previous;
}

export function createTasks(store, home, gemini) {
  const artifactHome = path.resolve(home);
  const active = new Map();
  const pending = new Map();
  const accountQueues = new Map();
  let closed = false;

  function setEnabled(kind, id, enabled) {
    store.setEnabled(kind, id, enabled);
    const pool = kind === 'pool' ? id : store.getTool(id).pool;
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
      if (row.pool !== 'gemini') continue;
      const detail = byId.get(row.id);
      row.effective = row.effective && detail?.available === true && detail.operations.length > 0;
      row.operations = row.effective ? detail.operations : [];
      if (!row.effective) row.reason ??= detail?.reason || 'Gemini unavailable';
    }
    catalog.accounts = state?.accounts ?? [];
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
    const enabled = store.listTools();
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
    const { id, accountId } = entry.task;
    if (closed || active.get(id) !== entry) return;
    if (!store.isToolEnabled(entry.tool)) {
      transition(entry.task, 'failed', { error: 'Tool unavailable', remoteState: 'notStarted' });
      active.delete(id);
      return;
    }
    entry.task = transition(entry.task, 'running');

    let status;
    let fields;
    try {
      const result = await entry.tool.execute(structuredClone(entry.task.input), {
        signal: entry.controller.signal,
        accountId,
        taskId: id,
        assertEnabled: () => {
          entry.controller.signal.throwIfAborted();
          checkEnabled(entry.tool);
        },
        // Saved with the task, so an interrupted wait still tells how to read back.
        onProgress(progress) {
          if (!closed && active.get(id) === entry) entry.task = transition(entry.task, 'running', { progress });
        },
        releaseAccount: () => entry.released.resolve(),
        writeArtifact(name, data) {
          entry.controller.signal.throwIfAborted();
          if (closed || active.get(id) !== entry) throw new Error('Task is no longer active');
          return saveArtifact(artifactHome, id, name, data);
        },
      });
      status = 'succeeded';
      fields = { result, progress: undefined };
    } catch (error) {
      status = 'failed';
      fields = accountId ? {
        error: error?.statusCode ? error.message : 'Gemini execution failed',
        remoteState: error?.remoteState ?? 'unknown',
        retryable: false,
      } : { error: error instanceof Error ? error.message : String(error) };
    }
    // Cancellation and close both detach entries before aborting execution.
    if (closed || active.get(id) !== entry) return;
    transition(entry.task, status, fields);
    active.delete(id);
  }

  // Serialize execution per bound account, including an abort still settling upstream.
  // A task that only waits for a remote result may let the next one start.
  function schedule(entry) {
    const { accountId } = entry.task;
    if (!accountId) return run(entry);
    const tail = accountQueues.get(accountId) ?? Promise.resolve();
    const next = tail.then(() => Promise.race([run(entry), entry.released.promise])).finally(() => {
      if (accountQueues.get(accountId) === next) accountQueues.delete(accountId);
    });
    accountQueues.set(accountId, next);
  }

  function checkEnabled(tool) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    if (!store.isToolEnabled(tool)) {
      throw Object.assign(requestError('Tool unavailable', 404), { remoteState: 'notStarted' });
    }
  }

  async function admit(tool, input) {
    checkEnabled(tool);
    const { name } = tool;
    const { requestId } = input;
    let accountId;
    if (tool.pool === 'gemini') {
      const listed = await listTools();
      const live = listed.find(candidate => candidate.name === name);
      // A partial discovery result cannot decide admission. prepare awaits fresh evidence.
      if (!listed.probePending && !live?.inputSchema.safeParse(input).success) {
        throw requestError(gemini.admissionDiagnostic?.(name, input) ?? 'Tool unavailable', 404);
      }
      checkEnabled(tool);
      const binding = await gemini.prepare(name, structuredClone(input));
      accountId = binding?.accountId;
      if (typeof accountId !== 'string' || !accountId.trim()
          || (input.accountId !== undefined && input.accountId !== accountId)) {
        throw requestError('Invalid account binding', 409);
      }
      checkEnabled(tool);
    }

    const now = new Date().toISOString();
    const task = {
      id: randomUUID(),
      tool: name,
      status: 'queued',
      ...(requestId !== undefined ? { requestId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      input,
      createdAt: now,
      updatedAt: now,
    };
    store.save(task);
    const entry = { task, tool, controller: new AbortController(), released: Promise.withResolvers() };
    active.set(task.id, entry);
    entry.immediate = setImmediate(() => schedule(entry));
    return structuredClone(task);
  }

  async function submit(name, input, { replayOnly = false } = {}) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const tool = store.getTool(name);
    if (!tool) throw requestError('Tool unavailable', 404);
    // The full schema is stable even when a previously accepted operation is hidden.
    const result = tool.inputSchema.safeParse(input);
    if (!result.success) throw requestError('Invalid tool input', 400);
    const parsed = JSON.parse(JSON.stringify(result.data));
    const { requestId } = parsed;
    if (requestId === undefined) {
      if (replayOnly) throw requestError('Tool unavailable', 404);
      return admit(tool, parsed);
    }
    const previous = store.findRequest(requestId);
    if (previous) return checkRetry(previous, name, parsed);

    // One preparation per key across HTTP, CLI and MCP. Other keys proceed independently.
    const current = pending.get(requestId);
    if (current) {
      // Reject known conflicts immediately. An implicit account is known only after prepare.
      checkRetry(current, name, parsed);
      const original = await current.submission;
      return structuredClone(checkRetry(original, name, parsed));
    }
    // The tool may have become available since the bridge's last discovery.
    // A lookup must never fall through to a new admission.
    if (replayOnly) throw requestError('Tool unavailable', 404);
    const submission = admit(tool, parsed);
    pending.set(requestId, { tool: name, input: parsed, submission });
    try {
      return await submission;
    } finally {
      pending.delete(requestId);
    }
  }

  function getTask(id) {
    return store.get(id);
  }

  function cancel(id) {
    const task = getTask(id);
    if (!task || !['queued', 'running'].includes(task.status) || closed) return task;
    const stopped = task.accountId && task.status === 'running'
      ? transition(task, 'interrupted', { remoteState: 'unknown', retryable: false })
      : transition(task, 'cancelled', task.accountId ? { remoteState: 'notStarted' } : {});
    const entry = active.get(id);
    if (entry) {
      active.delete(id);
      clearImmediate(entry.immediate);
      entry.controller.abort();
    }
    return stopped;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const entry of active.values()) {
      clearImmediate(entry.immediate);
      entry.controller.abort();
    }
    active.clear();
    store.interrupt();
  }

  return { describe, setEnabled, listTools, submit, getTask, cancel, close };
}
