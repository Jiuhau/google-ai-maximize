import { createHash, randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { boundedRead, directory } from './gemini/assets.js';
import { contracts, knownIds } from './notebook-contracts.js';
import { checkUrl, withNotebookStage } from './notebook-files.js';
import { failure } from './notebook-worker.js';

const sources = contracts.find(tool => tool.name === 'notebook.sources');
const validId = value => knownIds.shape.sourceId.unwrap().safeParse(value).success;
const digest = (kind, data) => createHash('sha256').update(kind + '\0').update(data).digest('hex');
const checkList = '用原账号和笔记本调用 notebook.sources list 核对来源，不要重发未决项。';
const invalid = () => failure('INVALID_REQUEST', 'notStarted', '请核对批量来源的账号、编号和各项参数。');

async function stagedBytes(stage) {
  try {
    return await boundedRead(join(stage.stagingDir, stage.filename), 10 * 1024 * 1024);
  } catch { throw failure('INVALID_FILE', 'notStarted'); }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fingerprint(item, stage) {
  if (item.operation === 'addFile') {
    // Keep the existing typed index key. The worker checks the raw digest under its file lock.
    const bytes = await stagedBytes(stage);
    return { key: digest(item.operation, bytes), fileSha256: sha256(bytes) };
  }
  if (item.operation === 'addText') return { key: digest(item.operation, item.text) };
  const url = new URL(item.url);
  url.hash = '';
  return { key: digest(item.operation, url.href) };
}

// The outer task queue serializes writes for this account. Publish each receipt
// separately so a later interruption cannot discard earlier successes.
async function receipts(home, scope) {
  const dir = resolve(home, 'direct', 'notebook-batch', digest('scope', JSON.stringify(scope)));
  await directory(dir, true);
  return {
    async read(key) {
      try {
        const id = (await boundedRead(join(dir, key), 256)).toString();
        if (!validId(id)) throw Error();
        return id;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    },
    async save(key, id) {
      await directory(dir);
      const temporary = join(dir, randomUUID());
      await writeFile(temporary, id, { flag: 'wx', mode: 0o600, flush: true });
      try { await rename(temporary, join(dir, key)); }
      finally { await unlink(temporary).catch(() => {}); }
    },
  };
}

export async function runBatch({ home, input, context, resolveHost, executeOne, identity }) {
  const { accountId, notebookId, requestId } = input;
  if (!accountId || accountId !== context.accountId || !identity || input.operation !== 'batch'
      || !Array.isArray(input.items) || !input.items.length || input.items.length > 50) throw invalid();
  const batch = input.items.map(item => {
    if (!['addText', 'addUrl', 'addFile'].includes(item?.operation)
        || ['accountId', 'notebookId', 'requestId'].some(key => Object.hasOwn(item, key))
        || !sources.inputSchema.safeParse({ ...item, accountId, notebookId, requestId }).success) throw invalid();
    return { ...item };
  });
  const items = batch.map(({ operation }, index) => ({ index, operation, status: 'notStarted' }));
  const prepared = [];
  const seen = new Map();
  let current;
  let added = 0;
  let skipped = 0;
  let writing = false;
  function snapshot() {
    return { accountId, notebookId, total: items.length, added, skipped, items: items.map(row => ({ ...row })) };
  }
  function report(next = checkList) {
    context.onProgress?.({ ...snapshot(), next });
  }
  function guard() {
    context.signal?.throwIfAborted();
    context.assertEnabled?.();
  }
  function matches(value) {
    return value?.accountId === accountId && value.notebookId === notebookId;
  }

  // Nest staging callbacks to keep all validated snapshots alive until the
  // last write, including when an original path changes during the batch.
  async function prepare(index) {
    if (index === batch.length) return execute();
    current = items[index];
    guard();
    const item = batch[index];
    if (item.operation === 'addUrl') await checkUrl(item.url, resolveHost);
    async function next(stage) {
      prepared.push({ stage, ...await fingerprint(item, stage) });
      return prepare(index + 1);
    }
    return item.operation === 'addFile' ? withNotebookStage(home, item.file, next) : next();
  }

  async function execute() {
    current = undefined;
    const index = await receipts(home, [accountId, identity, notebookId]);
    const previous = new Map();
    for (const { key } of prepared) {
      if (!previous.has(key)) previous.set(key, await index.read(key));
    }
    if ([...previous.values()].some(Boolean)) {
      guard();
      const result = await executeOne({ operation: 'list' });
      if (!matches(result) || !Array.isArray(result.sources)) throw failure('INVALID_RESPONSE', 'notStarted');
      const live = new Map();
      for (const row of result.sources) {
        if (!validId(row.sourceId) || live.has(row.sourceId)) throw failure('INVALID_RESPONSE', 'notStarted');
        live.set(row.sourceId, row.status);
      }
      for (const [key, id] of previous) {
        if (!live.has(id)) continue;
        if (live.get(id) !== 'ready') {
          current = items[prepared.findIndex(entry => entry.key === key)];
          current.sourceId = id;
          throw failure('NOT_READY', 'notStarted', '已有来源尚未就绪，请先核对来源列表。');
        }
        seen.set(key, id);
      }
    }
    for (const row of items) {
      current = row;
      guard();
      const item = batch[row.index];
      const { key, stage, fileSha256 } = prepared[row.index];
      if (seen.has(key)) {
        Object.assign(row, { status: 'skipped', sourceId: seen.get(key) });
        skipped++;
        report();
        continue;
      }
      row.status = 'running';
      report();
      if (stage && sha256(await stagedBytes(stage)) !== fileSha256) throw failure('INVALID_FILE', 'notStarted');
      guard();
      writing = true;
      const result = await executeOne(item, { stage, ...(stage && { fileSha256 }), onProgress(update) {
        if (update.accountId && update.accountId !== accountId || update.notebookId && update.notebookId !== notebookId
            || update.sourceId && (!validId(update.sourceId) || row.sourceId && row.sourceId !== update.sourceId)) {
          throw failure('INVALID_RESPONSE', 'unknown');
        }
        if (update.sourceId) row.sourceId = update.sourceId;
        report();
      } });
      if (!matches(result) || !validId(result.sourceId) || result.status !== 'ready'
          || row.sourceId && row.sourceId !== result.sourceId) throw failure('INVALID_RESPONSE', 'unknown');
      writing = false;
      Object.assign(row, { status: 'added', sourceId: result.sourceId });
      added++;
      await index.save(key, result.sourceId);
      seen.set(key, result.sourceId);
      report();
    }
    return snapshot();
  }

  try { return await prepare(0); }
  catch (error) {
    const rejected = error.remoteState === 'notStarted' && !current?.sourceId;
    const uncertain = writing && !rejected && error.remoteState !== 'completed';
    const completed = added > 0 || writing && error.remoteState === 'completed';
    const state = uncertain ? 'unknown' : completed ? 'completed' : 'notStarted';
    if (current && !['added', 'skipped'].includes(current.status)) current.status = uncertain ? 'unknown' : 'failed';
    const next = checkList + '确认后只提交仍缺少的项目，使用新 requestId。';
    report(next);
    const where = current ? '第 ' + (current.index + 1) + ' 项停止。' : '批量预检停止。';
    const stopped = failure(error.remoteState ? error.code : 'BATCH_STOPPED', state);
    const reason = error.remoteState ? error.message : '请检查任务开关、数据目录和批量记录。';
    stopped.message = where + reason + ' ' + next;
    throw stopped;
  }
}
