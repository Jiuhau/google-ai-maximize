import { randomUUID } from 'node:crypto';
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

function saveArtifact(home, id, name, text) {
  // Use a single portable filename, excluding Windows device aliases and ADS.
  if (typeof name !== 'string' || !name || /[<>:"/\\|?*\u0000-\u001f]/u.test(name)
      || /[. ]$/u.test(name)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\s*\.|$)/iu.test(name)) {
    throw new Error('Invalid artifact filename');
  }
  const directory = path.join(home, 'artifacts', id);
  ensureDirectory(directory);
  const target = path.join(directory, name);
  writeFileSync(target, text, { encoding: 'utf8', flag: 'wx' });
  return target;
}

export function createTasks(store, home) {
  const artifactHome = path.resolve(home);
  const active = new Map();
  let closed = false;

  function transition(task, status, fields = {}) {
    const updated = { ...task, ...fields, status, updatedAt: new Date().toISOString() };
    store.save(updated);
    return updated;
  }

  async function run(entry) {
    const id = entry.task.id;
    if (closed || active.get(id) !== entry) return;
    entry.task = transition(entry.task, 'running');

    let status;
    let fields;
    try {
      const result = await entry.tool.execute(structuredClone(entry.task.input), {
        signal: entry.controller.signal,
        writeArtifact(name, text) {
          entry.controller.signal.throwIfAborted();
          if (closed || active.get(id) !== entry) throw new Error('Task is no longer active');
          return saveArtifact(artifactHome, id, name, text);
        },
      });
      status = 'succeeded';
      fields = { result };
    } catch (error) {
      status = 'failed';
      fields = { error: error instanceof Error ? error.message : String(error) };
    }
    // Cancellation and close both detach entries before aborting execution.
    if (closed || active.get(id) !== entry) return;
    transition(entry.task, status, fields);
    active.delete(id);
  }

  function submit(name, input) {
    if (closed) throw requestError('Task scheduler is closed', 503);
    const tool = store.listTools().find((candidate) => candidate.name === name);
    if (!tool) throw requestError(`Unknown or disabled tool: ${name}`, 404);

    let parsed;
    try {
      parsed = JSON.parse(JSON.stringify(tool.inputSchema.parse(input)));
    } catch (error) {
      throw requestError(error.message, 400);
    }

    const requestId = parsed.requestId;
    if (requestId !== undefined) {
      const previous = store.findRequest(requestId);
      if (previous) {
        if (previous.tool !== name || !isDeepStrictEqual(previous.input, parsed)) {
          throw requestError('requestId already used for a different request', 409);
        }
        return previous;
      }
    }

    const now = new Date().toISOString();
    const task = {
      id: randomUUID(),
      tool: name,
      status: 'queued',
      ...(requestId !== undefined ? { requestId } : {}),
      input: parsed,
      createdAt: now,
      updatedAt: now,
    };
    store.save(task);
    const entry = { task, tool, controller: new AbortController() };
    active.set(task.id, entry);
    entry.immediate = setImmediate(() => run(entry));
    return structuredClone(task);
  }

  function getTask(id) {
    return store.get(id);
  }

  function cancel(id) {
    const task = getTask(id);
    if (!task || !['queued', 'running'].includes(task.status) || closed) return task;
    const cancelled = transition(task, 'cancelled');
    const entry = active.get(id);
    if (entry) {
      active.delete(id);
      clearImmediate(entry.immediate);
      entry.controller.abort();
    }
    return cancelled;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const entry of active.values()) {
      clearImmediate(entry.immediate);
      entry.controller.abort();
    }
    active.clear();
  }

  return { submit, getTask, cancel, close };
}
