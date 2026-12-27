import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { loginTracker } from './login-status.js';
import { contracts, knownIds, languageCode, quotaResult } from './notebook-contracts.js';
import { checkUrl, collect, withNotebookStage } from './notebook-files.js';
import { failure, runWorker } from './notebook-worker.js';
import { refusal } from './refusals.js';

const writing = input => !['list', 'get'].includes(input.operation);
const downloads = new Set(['studioAudio', 'studioSlides', 'studioGet']);
const readyId = { notebookCreate: 'notebookId', sourceText: 'sourceId', sourceUrl: 'sourceId', sourceFile: 'sourceId',
  ask: 'conversationId', studioAudio: 'artifactId', studioSlides: 'artifactId' };

export function createNotebookTools(home, gemini, { spawnProcess, timeoutMs, resolveHost } = {}) {
  const read = home && accountReader(home, definitions);
  const logins = loginTracker(home);
  const cache = new Map();
  const off = () => existsSync(join(home, 'notebook.off'));
  const direct = () => read().accounts.filter(a => a.enabled && a.transport === 'gemini-webapi' && gemini.dedicated(a.id));
  const available = () => off() ? [] : direct().map(a => a.id);
  const unavailable = () => !available().length ? 'Notebook 需要已启用的直连账号，请用 gmax accounts 核对或运行 gmax login。' : undefined;
  function accounts(input) {
    const ids = available();
    if (input.accountId !== undefined) return ids.filter(id => id === input.accountId);
    return input.operation === 'create' ? ids : ids.slice(0, 1);
  }
  function bind(input) {
    const [id] = accounts(input);
    if (!id) throw refusal(404, unavailable() ?? '请指定已启用的直连账号，运行 gmax accounts 查看。');
    return id;
  }
  function poolAccounts() {
    return logins.report(direct().map(({ id, identity }) => ({
      id, enabled: !off(), ...(cache.get(identity) && { ...cache.get(identity), cached: true }),
    })));
  }
  async function poolQuota(signal = AbortSignal.timeout(20_000), only, noBrowser) {
    const selected = off() ? [] : direct().filter(a => !only || a.id === only);
    return Promise.all(selected.map(async ({ id, identity }) => {
      try {
        const request = { action: 'quota', accountId: id, ...(noBrowser !== undefined && { noBrowser }) };
        const raw = await logins.track(id, runWorker(home, request, { signal, spawnProcess }));
        const parsed = quotaResult.safeParse(raw);
        if (!parsed.success) throw failure('INVALID_RESPONSE', 'notStarted');
        const quotaExhausted = parsed.data.windows.some(row => row.remainingPercent === 0);
        const value = { ...parsed.data, quotaExhausted, usable: !quotaExhausted };
        cache.set(identity, value);
        return { id, enabled: true, ...value };
      } catch (error) {
        cache.delete(identity);
        const reason = error.statusCode ? error.message.replace(/ 未提交。$/, '') : '无法读取 Notebook 用量，请稍后再查。';
        return { id, enabled: true, usable: false, reason };
      }
    }));
  }

  async function execute(contract, input, context) {
    const { accountId, onProgress, releaseAccount, assertEnabled, writeArtifact } = context;
    const [action, , schema] = contract.route(input);
    const { operation, requestId, file, ...params } = input;
    if (params.sourceIds) params.sourceIds = [...new Set(params.sourceIds)];
    if (action === 'notebookList') params.limit ??= 20;
    if (downloads.has(action)) {
      params.waitSeconds ??= action === 'studioGet' ? 0 : 600;
      if (action === 'studioGet') params.download ??= true;
      else params.language = languageCode(params.language ?? 'zh_Hans');
    }
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs ?? (360 + (params.waitSeconds ?? 0)) * 1000),
      ...(context.signal ? [context.signal] : [])]);
    const ids = knownIds.parse(params);
    const released = Promise.withResolvers();
    let started = false;
    let submittedAt;
    let ready = false;
    let freed = false;
    function progress(update, evidence = {}) {
      if (evidence.ready && (!downloads.has(action) || !update.notebookId || !update.artifactId)) throw Error();
      if (Object.entries(update).some(([key, value]) => ids[key] && ids[key] !== value)) throw Error();
      Object.assign(ids, update);
      // A read-only get can prove readiness but never submits new work.
      if (evidence.submitted && writing(input)) submittedAt ??= new Date().toISOString();
      ready ||= evidence.ready === true;
      onProgress?.({ ...ids, accountId, ...(submittedAt && { submittedAt }), ...(ready && { ready }),
        ...(downloads.has(action) && { next: ids.artifactId ? '用原账号调用 notebook.studio get 只读取件，不要重复生成。'
          : '用原账号调用 notebook.studio list 核对成品，不要重复生成。' }) });
      if (!freed && ids[readyId[action]] && !params[readyId[action]]) {
        freed = true;
        releaseAccount?.();
        released.resolve();
      }
    }
    async function call(stage) {
      assertEnabled?.();
      signal.throwIfAborted();
      if (input.accountId && input.accountId !== accountId || !available().includes(accountId)) throw failure('ACCOUNT_DISABLED', 'notStarted', '账号或池已停用，请核对账号开关。');
      const request = { ...params, accountId, action, ...stage };
      started = true;
      const raw = await logins.track(accountId, runWorker(home, request, { signal, spawnProcess, progress, writing: writing(input) }));
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw failure('INVALID_RESPONSE', 'unknown', undefined, ids);
      const result = parsed.data;
      if (Object.entries(ids).some(([key, value]) => result[key] !== value)
          || (operation === 'audio' || operation === 'slides') && result.kind !== operation
          || action === 'ask' && params.sourceIds && result.citations.some(c => !params.sourceIds.includes(c.sourceId))) {
        throw failure('INVALID_RESPONSE', 'unknown', undefined, ids);
      }
      if (downloads.has(action)) {
        progress(knownIds.parse(result), { ready: result.status === 'ready' });
        if (result.status !== 'ready') throw failure('NOT_READY', 'unknown', undefined, ids);
        if (params.download !== false) result.artifacts = await collect(stage.stagingDir, result, writeArtifact);
        delete result.file;
      }
      return { ...result, accountId };
    }
    async function work() {
      if (action === 'sourceUrl') await checkUrl(params.url, resolveHost);
      return file || downloads.has(action) && params.download !== false ? withNotebookStage(home, file, call) : call();
    }
    try {
      if (!writing(input)) return await work();
      // Hold both queues only until the worker has supplied the new object's ID.
      let completion;
      await gemini.occupy(accountId, () => {
        completion = work();
        return Promise.race([completion, released.promise]);
      });
      return await completion;
    } catch (error) {
      if (ready && error.remoteState !== 'completed') {
        const interrupted = failure('DOWNLOAD_FAILED', 'completed', undefined, ids);
        interrupted.unsettled = true;
        throw interrupted;
      }
      if (error.remoteState) {
        if (ids.artifactId && error.remoteState !== 'notStarted' && !error.message.includes('get')) {
          error.message += ' 请用原账号调用 notebook.studio get 取件。';
        }
        throw error;
      }
      throw failure(started ? 'INVALID_RESPONSE' : 'ACCOUNT_BUSY', started ? 'unknown' : 'notStarted',
        started ? undefined : '账号不可用或任务已停止，请检查开关和登录状态。', ids);
    }
  }

  return contracts.map(contract => ({
    ...contract, pool: 'notebook', group: 'Notebook', poolAccounts, poolQuota, accounts, bind, unavailable,
    concurrent: input => !writing(input), execute: (input, context) => execute(contract, input, context),
  }));
}
