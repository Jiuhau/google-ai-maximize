import { createHash, randomUUID } from 'node:crypto';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';

const studio = 'notebook.studio';
const kinds = new Set(['audio', 'slides', 'report', 'video', 'infographic', 'mindMap']);
const lifetime = 2 * 60 * 60_000;
const leaseMs = 370_000; // A zero-wait get has a 360s worker timeout, including download.
const transient = error => ['NOT_READY', 'WORKER_TIMEOUT'].includes(error?.code);
const iso = () => new Date().toISOString();

export function notebookRecovery(store, home, saveArtifact) {
  const read = accountReader(home, definitions);
  const running = new Map();

  // The local alias can be reused for another identity. Bind the receipt to this task
  // and its original account without putting account identifiers into API responses.
  function binding(task) {
    if (task.tool !== studio || !kinds.has(task.input?.operation) || task.accountId !== task.input.accountId) return;
    const account = read().accounts.find(a => a.id === task.accountId && a.enabled && a.transport === 'gemini-webapi');
    if (account) return createHash('sha256').update(JSON.stringify([task.id, task.input, account.identity])).digest('hex');
  }

  function receipt(task, progress, original) {
    if (!original || !progress?.submittedAt || progress.accountId !== task.accountId
        || progress.notebookId !== task.input.notebookId || !/^[A-Za-z0-9_-]{1,256}$/.test(progress.artifactId ?? '')) return;
    return task.notebookFetch ?? { binding: original, artifactId: progress.artifactId, checks: 0,
      until: Date.now() + lifetime, version: randomUUID() };
  }

  function afterRun(task, error) {
    if (!task.notebookFetch || !error?.unsettled) return;
    if ((error.remoteState === 'unknown' && transient(error))
        || (task.progress.ready && error.code === 'DOWNLOAD_FAILED')) return task.notebookFetch;
  }

  function visible(task) {
    if (!task?.notebookFetch) return task;
    const { notebookFetch: { checks, until, checkedAt }, ...result } = task;
    if (task.status === 'interrupted' && !task.cancelledAt && !task.recovery) {
      result.recovery = { state: 'fetching', checks, checkedAt, until: new Date(until).toISOString(),
        message: '正在后台只读取件，请按原任务号查询，不要重复生成。' };
    }
    return result;
  }

  function update(task, changes, next) {
    const updated = { ...task, ...changes, updatedAt: iso(),
      notebookFetch: next && { ...next, version: randomUUID() } };
    if (store.replaceNotebook(task.id, task.notebookFetch.version, updated)) return updated;
  }

  function stop(task, reason) {
    return update(task, { recovery: { state: 'gaveUp', at: iso(), message: reason },
      retryable: false, error: reason + ' 请用原账号和成品编号 get 核对，不要重复生成。' });
  }

  function cancel(task) {
    const stopped = update(task, { cancelledAt: iso(), retryable: false, error: undefined });
    if (stopped) running.get(task.id)?.controller.abort();
    return visible(stopped ?? store.get(task.id));
  }

  function allowed(task, tool) {
    return tool?.pool === 'notebook' && store.isToolEnabled(tool) && task.notebookFetch.binding
      && binding(task) === task.notebookFetch.binding && tool.bind(task.input) === task.accountId;
  }

  async function fetchOne(row, delayFor) {
    const { id, progress, accountId, input, notebookFetch: record } = row;
    const tool = store.getTool(studio);
    if (row.cancelledAt || row.manuallyReleasedAt || row.recovery || row.tool !== studio || !progress?.submittedAt
        || progress.accountId !== accountId || progress.notebookId !== input.notebookId
        || !record.artifactId || record.artifactId !== progress.artifactId
        || !['unknown', 'completed'].includes(row.remoteState)) return update(row, {});
    if (!Number.isSafeInteger(record.until) || Date.now() >= record.until) return stop(row, '后台取件已到时限。');
    try {
      if (!allowed(row, tool)) throw Error();
    } catch { return stop(row, '工具、账号不可用或绑定已变，已停止后台取件。'); }
    if (record.leaseUntil > Date.now() || Date.now() - Date.parse(record.checkedAt ?? row.updatedAt)
        < delayFor(record.checks, Date.now() - Date.parse(row.createdAt))) return;

    const get = { operation: 'get', accountId, notebookId: input.notebookId, artifactId: record.artifactId,
      waitSeconds: 0, download: input.download !== false, ...(input.operation === 'slides' && input.format && { format: input.format }) };
    if (!tool.inputSchema.safeParse(get).success) return stop(row, '无法核对取件参数。');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, record.until - Date.now()))]);
    let task = update(row, {}, { ...record, checks: record.checks + 1, leaseUntil: Date.now() + leaseMs });
    if (!task) return;
    const claim = { controller, version: task.notebookFetch.version };
    running.set(id, claim);
    const assertEnabled = () => {
      signal.throwIfAborted();
      if (Date.now() >= record.until || !allowed(task, tool)
          || store.get(id)?.notebookFetch?.version !== task.notebookFetch.version) throw Error();
    };
    // A previous process may already have written a file before losing its final result.
    const folder = task.notebookFetch.version;
    try {
      const result = await tool.execute(get, {
        signal, accountId, taskId: id, noBrowser: true, expectedKind: input.operation, assertEnabled,
        onProgress(value) {
          assertEnabled();
          if (value.accountId !== accountId || value.notebookId !== get.notebookId || value.artifactId !== get.artifactId) throw Error();
          if (value.ready && !task.progress.ready) {
            const ready = update(task, { progress: { ...progress, ready: true }, remoteState: 'completed' }, task.notebookFetch);
            if (!ready) throw Error();
            task = ready;
            claim.version = task.notebookFetch.version;
          }
        },
        writeArtifact(name, data) {
          assertEnabled();
          if (!get.download) throw Error();
          return saveArtifact(id, folder, name, data);
        },
      });
      assertEnabled();
      if (result.status !== 'ready' || result.kind !== input.operation || result.accountId !== accountId
          || result.notebookId !== get.notebookId || result.artifactId !== get.artifactId
          || Boolean(result.artifacts?.length) !== get.download) throw Error();
      update(task, { status: 'succeeded', result, error: undefined, remoteState: undefined,
        retryable: undefined, progress: undefined, reconciledAt: iso() });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (signal.aborted || Date.now() >= record.until) return stop(task, '后台取件已到时限。');
      if (error?.code === 'GENERATION_FAILED' && error.remoteState === 'completed') {
        update(task, { status: 'failed', retryable: false, remoteState: 'completed', error: 'GENERATION_FAILED: 生成失败。' });
      } else if (transient(error) && !task.progress.ready) {
        update(task, {}, { ...task.notebookFetch, leaseUntil: undefined, checkedAt: iso() });
      } else {
        if (error?.remoteState === 'completed') task.remoteState = 'completed';
        stop(task, error?.statusCode ? error.message : '无法核对后台取件结果。');
      }
    } finally {
      running.delete(id);
    }
  }

  function poll(delayFor) {
    for (const task of store.notebookWaiting()) {
      if (!running.has(task.id)) fetchOne(task, delayFor).catch(() => {});
    }
  }

  function disable() {
    for (const task of store.notebookWaiting()) {
      if (stop(task, '工具或池已关闭，已停止后台取件。')) running.get(task.id)?.controller.abort();
    }
  }

  function close() {
    for (const [id, { controller, version }] of running) {
      controller.abort();
      const task = store.get(id);
      if (task?.notebookFetch?.version === version) update(task, {}, { ...task.notebookFetch, leaseUntil: undefined });
    }
    running.clear();
  }

  return { binding, receipt, afterRun, visible, cancel, poll, disable, close };
}
