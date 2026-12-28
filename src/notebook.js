import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { loginTracker } from './login-status.js';
import { favorites, downloadAll } from './notebook-library.js';
import { checkResearchResult } from './notebook-research.js';
import { attachTable, tableQuestion } from './notebook-table.js';
import { contracts, knownIds, languageCode, productKind, quotaResult } from './notebook-contracts.js';
import { checkUrl, collect, withNotebookStage } from './notebook-files.js';
import { failure, runWorker } from './notebook-worker.js';
import { refusal } from './refusals.js';

const writing = input => !['list', 'get', 'checkDrive', 'search', 'favorites', 'downloadAll', 'researchStatus'].includes(input.operation);
const downloads = new Set(['studioAudio', 'studioSlides', 'studioGet', 'studioReport', 'studioVideo',
  'studioMindMap', 'studioInfographic', 'studioReviseSlide', 'studioQuiz', 'studioFlashcards']);
const readyId = { researchStart: 'researchId', notebookCreate: 'notebookId', sourceText: 'sourceId', sourceUrl: 'sourceId', sourceFile: 'sourceId',
  sourceDrive: 'sourceId', ask: 'conversationId' };

export function createNotebookTools(home, gemini, { spawnProcess, timeoutMs, resolveHost, runBatch } = {}) {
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
  function checkBinding(accountId, expected) {
    const current = !off() && direct().find(a => a.id === accountId)?.identity;
    if (!current) throw failure('ACCOUNT_DISABLED', 'notStarted', '账号或池已停用，请核对账号开关。');
    if (expected !== undefined && current !== expected) throw failure('BINDING_CHANGED', 'notStarted', '账号绑定已变，请核对原账号。');
    return current;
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
        const request = { action: 'quota', accountId: id, expectedIdentity: checkBinding(id, identity),
          ...(noBrowser !== undefined && { noBrowser }) };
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

  async function batch(contract, input, context) {
    const { accountId, expectedIdentity: identity } = context;
    const run = runBatch ?? (await import('./notebook-batch.js')).runBatch;
    // The task queue belongs to the whole batch. Each individual upload takes the direct account lock.
    function executeOne(item, { stage, onProgress, fileSha256 } = {}) {
      const single = contract.inputSchema.parse({ ...item, accountId, notebookId: input.notebookId, requestId: input.requestId });
      if (!['list', 'addText', 'addUrl', 'addFile'].includes(single.operation)
          || Boolean(stage) !== (single.operation === 'addFile')
          || (stage ? typeof fileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fileSha256) : fileSha256 !== undefined)) {
        throw failure('INVALID_FILE', 'notStarted');
      }
      const prepared = stage && { stagingDir: stage.stagingDir, filename: stage.filename, fileSha256 };
      return execute(contract, single, { ...context, onProgress, releaseAccount: undefined }, prepared);
    }
    const result = contract.route(input)[2].safeParse(await run({ home, input, context, resolveHost, executeOne, identity }));
    const row = result.data;
    if (!result.success || row.accountId !== accountId || row.notebookId !== input.notebookId
        || row.total !== input.items.length || row.items.length !== row.total
        || row.items.some((item, i) => item.index !== i || item.operation !== input.items[i].operation)
        || row.added !== row.items.filter(item => item.status === 'added').length || row.skipped !== row.total - row.added) {
      throw failure('INVALID_RESPONSE', 'unknown');
    }
    return row;
  }

  async function execute(contract, input, context, prepared) {
    const { accountId, onProgress, releaseAccount, assertEnabled, writeArtifact } = context;
    if (input.accountId && input.accountId !== accountId) throw failure('ACCOUNT_DISABLED', 'notStarted');
    // Older callers have no queue snapshot. Pin the current binding before any async preparation.
    const expectedIdentity = checkBinding(accountId, context.expectedIdentity);
    if (input.operation === 'batch') return batch(contract, input, { ...context, expectedIdentity });
    const [action, , schema] = contract.route(input);
    const { operation, requestId, file, outputFormat, interactive, ...params } = input;
    function guard() {
      context.signal?.throwIfAborted();
      assertEnabled?.();
      checkBinding(accountId, expectedIdentity);
    }
    const run = (single, options) => execute(contract, contract.inputSchema.parse(single),
      { ...context, expectedIdentity, releaseAccount: undefined, ...options });
    if (action === 'downloadAll') return downloadAll(input, context, run, guard);
    if (['favorites', 'favorite', 'unfavorite'].includes(action)) return favorites(home, input, expectedIdentity, run, guard);
    if (outputFormat === 'csv') params.question = tableQuestion(params.question);
    if (action === 'researchStatus' && context.noBrowser === true) params.noBrowser = true;
    if (action === 'studioReviseSlide') {
      params.parentArtifactId = params.artifactId;
      delete params.artifactId;
    }
    if (params.sourceIds) params.sourceIds = [...new Set(params.sourceIds)];
    if (action === 'notebookList') params.limit ??= 20;
    if (downloads.has(action)) {
      params.waitSeconds ??= action === 'studioGet' ? 0 : 600;
      if (action === 'studioGet') {
        params.download ??= true;
        if (context.noBrowser === true) params.noBrowser = true;
        if (context.expectedKind) params.expectedKind = context.expectedKind;
        if (context.requireRevisionReceipt === true) params.requireRevisionReceipt = true;
        if (interactive !== undefined) {
          if (context.expectedKind && context.expectedKind !== 'mindMap') throw failure('INVALID_REQUEST', 'notStarted');
          params.expectedKind = 'mindMap';
        }
        if (context.expectedSourceIds) params.expectedSourceIds = context.expectedSourceIds;
      } else if (action !== 'studioReviseSlide') params.language = languageCode(params.language ?? 'zh_Hans');
    }
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs ?? (360 + (params.waitSeconds ?? 0)) * 1000),
      ...(context.signal ? [context.signal] : [])]);
    const ids = knownIds.parse(params);
    const receipt = downloads.has(action) ? 'artifactId' : readyId[action];
    const released = Promise.withResolvers();
    let started = false;
    let submittedAt;
    let ready = false;
    let freed = false;
    function progress(update, evidence = {}) {
      if (evidence.ready && (!downloads.has(action) || !update.notebookId || !update.artifactId)) throw Error();
      if (action === 'studioReviseSlide' && update.artifactId === params.parentArtifactId) throw Error();
      if (Object.entries(update).some(([key, value]) => ids[key] && ids[key] !== value)) throw Error();
      Object.assign(ids, update);
      // A read-only get can prove readiness but never submits new work.
      if (evidence.submitted && writing(input)) submittedAt ??= new Date().toISOString();
      ready ||= evidence.ready === true;
      onProgress?.({ ...ids, accountId, ...(params.format && { format: params.format }),
        ...(submittedAt && { submittedAt }), ...(ready && { ready }),
        ...(ids.researchId && { next: operation === 'researchImport'
          ? '原账号同本 list 核对来源，勿重复导入。' : '原账号同本 researchStatus 只读查询，不要重发研究。' }),
        ...(downloads.has(action) && { next: ids.artifactId ? '用原账号调用 notebook.studio get 只读取件，不要重复生成。'
          : '用原账号调用 notebook.studio list 核对成品，不要重复生成。' }) });
      if (!freed && receipt && ids[receipt] && !params[receipt]) {
        freed = true;
        releaseAccount?.();
        released.resolve();
      }
    }
    async function call(stage) {
      assertEnabled?.();
      signal.throwIfAborted();
      checkBinding(accountId, expectedIdentity);
      const request = { ...params, accountId, action, ...stage, expectedIdentity };
      started = true;
      const raw = await logins.track(accountId, runWorker(home, request, { signal, spawnProcess, progress, writing: writing(input) }));
      try { guard(); }
      catch (error) {
        // A late account change cannot turn an accepted write into an unsent request.
        if (writing(input)) throw failure('BINDING_CHANGED', 'unknown', '提交后账号或工具状态已变，请用原账号核对。', ids);
        throw error;
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw failure('INVALID_RESPONSE', 'unknown', undefined, ids);
      const result = parsed.data;
      if (action.startsWith('research')) checkResearchResult(input, result);
      if (operation === 'search') {
        if (result.notebooks.length !== Math.min(result.total, params.limit)) throw failure('INVALID_RESPONSE', 'notStarted');
        result.ambiguous = result.total > 1;
        if (result.ambiguous) result.next = '匹配多本，请让用户选择 notebookId，不要按名称猜测。';
      }
      const returned = action === 'driveCheck' && params.sourceId && result.sources.length === 1
        ? { ...result, sourceId: result.sources[0].sourceId } : result;
      if (Object.entries(ids).some(([key, value]) => returned[key] !== value)
          || downloads.has(action) && action !== 'studioGet' && result.kind !== productKind(operation)
          || action === 'studioGet' && params.expectedKind && result.kind !== params.expectedKind
          || params.format && result.kind !== 'slides'
          || action === 'ask' && params.sourceIds && result.citations.some(c => !params.sourceIds.includes(c.sourceId))) {
        throw failure('INVALID_RESPONSE', 'unknown', undefined, ids);
      }
      if (outputFormat === 'csv') {
        attachTable(result, writeArtifact);
        if (!result.table.ok) {
          onProgress?.({ ...result, accountId, ...(submittedAt && { submittedAt }), next: result.table.message });
          throw failure(result.table.code, 'completed', result.table.message);
        }
      }
      if (downloads.has(action)) {
        progress(knownIds.parse(result), { ready: result.status === 'ready' });
        if (result.status !== 'ready') throw failure('NOT_READY', 'unknown', undefined, ids);
        if (params.download !== false) result.artifacts = await collect(stage.stagingDir, result, (name, bytes) => {
          guard();
          return writeArtifact(name, bytes);
        }, params.format, {
          interactive, remainingBytes: context.remainingBytes,
          allowLegacyMultiSelect: action === 'studioGet' && !context.recovering,
        });
        delete result.file;
      }
      return { ...result, accountId };
    }
    async function work() {
      if (prepared) return call(prepared);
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
        const code = error.code === 'WORKER_TIMEOUT' ? error.code : 'DOWNLOAD_FAILED';
        const interrupted = failure(code, 'completed', undefined, ids);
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
