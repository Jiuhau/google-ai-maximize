import { createHash, randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { boundedRead, directory } from './gemini/assets.js';
import { knownIds } from './notebook-contracts.js';
import { failure } from './notebook-worker.js';

// Local mutations are serialized by the task queue. Store only IDs, never stale titles.
export async function favorites(home, input, identity, run, guard) {
  const { accountId, operation, notebookId } = input;
  const scope = createHash('sha256').update(JSON.stringify([accountId, identity])).digest('hex');
  const dir = resolve(home, 'direct', 'notebook-favorites');
  const file = join(dir, scope);
  let ids;
  try {
    await directory(dir, true);
    const data = await boundedRead(file, 8192).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '[]';
    });
    ids = JSON.parse(data.toString());
    if (!Array.isArray(ids) || ids.length > 20 || new Set(ids).size !== ids.length
        || ids.some(id => !knownIds.shape.notebookId.unwrap().safeParse(id).success)) throw Error();
  } catch { throw failure('FAVORITES_UNAVAILABLE', 'notStarted', '请检查本机收藏目录和读取权限。'); }
  guard();
  const lookup = async id => {
    const { title } = await run({ operation: 'get', accountId, notebookId: id });
    return { notebookId: id, title };
  };
  if (operation === 'favorites') {
    const notebooks = [];
    for (const id of ids) {
      try { notebooks.push(await lookup(id)); }
      catch (error) {
        guard();
        const missing = ['NOT_FOUND', 'NOTEBOOK_NOT_FOUND'].includes(error.code);
        if (!missing && !['NOT_OWNER', 'PERMISSION_DENIED'].includes(error.code)) throw error;
        if (error.code === 'PERMISSION_DENIED') {
          // A denied book and a denied account may use the same code. Verify the pinned
          // account can still list books before treating this as a local loss of access.
          await run({ operation: 'list', accountId, limit: 1 });
          guard();
        }
        notebooks.push({ notebookId: id, unavailable: true, reason: missing ? 'notFound' : 'accessDenied' });
      }
    }
    return { accountId, notebooks };
  }
  const favorite = operation === 'favorite';
  if (favorite) {
    await lookup(notebookId);
    if (!ids.includes(notebookId)) ids.push(notebookId);
    if (ids.length > 20) throw failure('FAVORITES_FULL', 'notStarted', '最多收藏 20 本，请先取消一项。');
  } else ids = ids.filter(id => id !== notebookId);
  const temp = join(dir, randomUUID());
  try {
    await directory(dir);
    await writeFile(temp, JSON.stringify(ids), { flag: 'wx', mode: 0o600, flush: true });
    guard();
    await rename(temp, file);
  } catch (error) {
    if (error.remoteState) throw error;
    throw failure('FAVORITES_UNAVAILABLE', 'notStarted', '请检查本机收藏目录和写入权限。');
  } finally { await unlink(temp).catch(() => {}); }
  return { accountId, notebookId, favorite };
}

const budget = 256 * 1024 * 1024;
export async function downloadAll(input, context, run, guard) {
  const { accountId, notebookId, limit = 10 } = input;
  const book = { accountId, notebookId };
  const list = await run({ ...book, operation: 'list' });
  const ready = list.items.filter(item => item.status === 'ready');
  if (new Set(ready.map(item => item.artifactId)).size !== ready.length) {
    throw failure('INVALID_RESPONSE', 'notStarted', '成品编号重复，请先核对列表。');
  }
  const items = [], artifacts = [];
  let sizeBytes = 0, stop;
  for (const { artifactId, kind } of ready.slice(0, limit)) {
    const row = { artifactId, kind };
    items.push(row);
    if (stop || sizeBytes >= budget) {
      Object.assign(row, { status: 'skipped', code: stop ?? 'SIZE_LIMIT' });
      continue;
    }
    const prefix = items.length + '-';
    try {
      guard();
      const result = await run({ ...book, operation: 'get', artifactId, waitSeconds: 0 }, {
        expectedKind: kind, onProgress: undefined, remainingBytes: budget - sizeBytes,
        writeArtifact(name, bytes) {
          guard();
          const filename = prefix + name;
          const path = context.writeArtifact(filename, bytes);
          sizeBytes += bytes.length;
          return path;
        },
      });
      const files = result.artifacts.map(file => ({ ...file, filename: prefix + file.filename, artifactId }));
      artifacts.push(...files);
      Object.assign(row, { status: 'downloaded', filenames: files.map(file => file.filename) });
    } catch (error) {
      const code = error.statusCode && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : 'BATCH_STOPPED';
      Object.assign(row, { status: 'failed', code });
      if (!['NOT_READY', 'DOWNLOAD_FAILED', 'DOWNLOAD_TIMEOUT', 'FORMAT_UNAVAILABLE', 'SIZE_LIMIT',
        'ARTIFACT_NOT_FOUND', 'GENERATION_FAILED'].includes(code)) stop = code;
    }
    context.onProgress?.({ ...book, items: structuredClone(items), artifacts: [...artifacts], sizeBytes });
  }
  const downloaded = items.filter(row => row.status === 'downloaded').length;
  if (items.length && !downloaded) {
    context.onProgress?.({ ...book, items, artifacts, sizeBytes });
    throw failure('BATCH_DOWNLOAD_FAILED', 'completed', '未取得任何文件。请查看逐项原因，用原账号按编号 get。');
  }
  return { ...book, items, artifacts, sizeBytes, downloaded, ready: ready.length, remaining: ready.length - items.length,
    ok: downloaded === items.length, ...(downloaded !== items.length && {
      next: '请核对逐项状态，恢复原账号的访问权限后按失败编号 get 取件，无需重新生成。',
    }) };
}
