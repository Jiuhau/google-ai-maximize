import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { boundedRead, identify } from './gemini/assets.js';
import { inspectMp3, wav } from './gemini/features/media-bytes.js';
import { secretContent, sensitivePath } from './gemini/sensitive.js';
import { verifiedImage } from './task-images.js';
import { systemPath } from './platform.js';

export const taskId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
export const exportSchema = z.strictObject({
  taskIds: z.array(taskId).min(1).max(20).refine(ids => new Set(ids).size === ids.length),
  directory: z.string().min(1).max(1024).describe('用户明确指定的已有本机绝对目录，不覆盖文件'),
});

const MiB = 1024 * 1024;
const maxFile = 256 * MiB;
const device = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\s*\.|$)/iu;
const restricted = /^(?:windows|program files(?: \(x86\))?|programdata|startup|system32|syswow64|system volume information|\.git|\.claude|\.codex|\.agents|\.config|\.vscode|node_modules|\.venv|\.gmax)$/i;
const version = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(v) ? v : undefined;
const invalid = () => { throw Error(); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function artifactSummary(task, verified = false) {
  if (task.status !== 'succeeded' || !Array.isArray(task.result?.artifacts)) return [];
  return task.result.artifacts.slice(0, 100).map((f, index) => ({
    index, sizeBytes: Number.isSafeInteger(f?.sizeBytes) ? f.sizeBytes : undefined,
    mimeType: typeof f?.mimeType === 'string' && /^[a-z]+\/[a-z0-9.+-]{1,90}$/.test(f.mimeType) ? f.mimeType : undefined,
    ...(verified && {
      artifactId: version(f?.artifactId), expectedVersionId: version(f?.versionId),
      mediaId: task.tool.startsWith('flow.') ? version(f?.mediaId) : undefined,
    }),
  }));
}

function originals({ store }, id) {
  const task = store.get(id);
  if (task?.id !== id || task.status !== 'succeeded' || !task.accountId
      || task.input?.accountId !== undefined && task.input.accountId !== task.accountId
      || task.result?.accountId !== undefined && task.result.accountId !== task.accountId
      || !Array.isArray(task.result?.artifacts) || !task.result.artifacts.length || task.result.artifacts.length > 100) invalid();
  if (task.tool === 'notebook.studio' && (!task.input?.notebookId || task.input.notebookId !== task.result.notebookId
      || task.input.operation === 'get' && task.input.artifactId !== task.result.artifactId)) invalid();
  return task;
}

function location(home, task, f) {
  const root = path.resolve(home, 'artifacts', task.id);
  if (typeof f.filename !== 'string' || !/^[\w-][\w.-]{0,150}\.[a-z0-9]+$/i.test(f.filename)
      || device.test(f.filename) || typeof f.path !== 'string' || path.resolve(f.path) !== f.path) invalid();
  const parts = path.relative(root, f.path).split(path.sep);
  if (parts.length === 2 && task.reconciledAt && /^reconciled-(?:\d{13}|[a-f0-9-]{36})$/.test(parts[0])) parts.shift();
  if (parts.length !== 1 || f.path !== path.join(path.dirname(f.path), parts[0])
      || !f.path.startsWith(root + path.sep)) invalid();
  if (parts[0] !== f.filename && !(task.attempts?.length
      && parts[0] === 'attempt-' + (task.attempts.length + 1) + '-' + f.filename)) invalid();
  return f.path;
}

// Gemini tracks a digest and owner separately from the task JSON.
async function checkGemini(home, task, file, bytes) {
  const dbFile = path.resolve(home, 'gemini.sqlite');
  const stat = await lstat(dbFile);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(dbFile, await realpath(dbFile))) invalid();
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = db.prepare('SELECT digest FROM files WHERE id=? AND accountId=? AND version=?')
      .get(file.artifactId, task.accountId, file.versionId);
    if (!row || row.digest !== hash(bytes)) invalid();
  } finally { db.close(); }
}

async function load(home, task, f, preview) {
  const name = location(home, task, f);
  const ext = path.extname(f.filename).toLowerCase();
  const text = ['.txt', '.md', '.csv', '.tsv', '.json'].includes(ext);
  const limit = Math.min(preview ? 8 * MiB : maxFile, text ? 32 * MiB : maxFile);
  if (!Number.isSafeInteger(f.sizeBytes) || f.sizeBytes < 1 || f.sizeBytes > limit) invalid();
  const bytes = await boundedRead(name, f.sizeBytes);
  if (bytes.length !== f.sizeBytes || f.sha256 !== undefined && hash(bytes) !== f.sha256) invalid();
  if (task.tool.startsWith('gemini.')) await checkGemini(home, task, f, bytes);
  if (text && secretContent(bytes)) invalid();
  let mimeType;
  if (ext === '.html') {
    if (task.tool !== 'notebook.studio' || !/^(?:[1-9]\d?-)?mind-map\.html$/.test(f.filename)) invalid();
    const expected = f.filename.replace(/html$/, 'json');
    const peers = task.result.artifacts.filter(row => row.filename === expected && row.artifactId === f.artifactId);
    if (peers.length !== 1) invalid();
    const json = await load(home, task, peers[0], false);
    const { mapPage } = await import('./notebook-map.js');
    if (!mapPage(json.bytes).equals(bytes)) invalid();
    mimeType = 'text/html';
  } else if (ext === '.json') {
    const data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
    if (/^(?:[1-9]\d?-)?mind-map\.json$/.test(f.filename)) validateMap(data);
    mimeType = 'application/json';
  } else mimeType = identify(f.filename, bytes, limit);
  if (mimeType !== f.mimeType) invalid();
  let image;
  if (mimeType.startsWith('image/')) {
    image = verifiedImage(bytes, mimeType);
    if (!image || image.width * image.height > 40_000_000) invalid();
  }
  if (ext === '.wav') wav(bytes);
  if (ext === '.mp3') inspectMp3(bytes);
  if (ext === '.csv' || ext === '.tsv') {
    if (/(?:^|[,\t;\r\n])\s*"?\s*(?:[=+@]|-(?!\d))/u.test(bytes.toString('utf8'))) invalid();
  }
  return { bytes, text, image, mimeType, ext };
}

function validateMap(root) {
  let count = 0;
  function visit(node, depth) {
    if (++count > 100000 || depth > 64 || typeof node?.name !== 'string' || !node.name.trim()
        || Object.keys(node).some(k => !['name', 'children'].includes(k))) invalid();
    if (node.children === undefined) return;
    if (!Array.isArray(node.children)) invalid();
    for (const child of node.children) visit(child, depth + 1);
  }
  if (!root?.children?.length) invalid();
  visit(root, 0);
}

export async function previewArtifact(env, { taskId: id, index }, signal) {
  try {
    if (!taskId.safeParse(id).success || !env.home || signal?.aborted) invalid();
    const task = originals(env, id);
    const files = task.result.artifacts;
    if (index === undefined && files.length > 1) return { ok: false, code: 'SELECT_INDEX', artifacts: artifactSummary(task) };
    const { bytes, text, image, mimeType } = await load(env.home, task, files[index ?? 0], true);
    signal?.throwIfAborted();
    const result = { ok: true, taskId: id, index: index ?? 0, mimeType, sizeBytes: bytes.length, untrusted: true };
    if (text) {
      const value = bytes.toString('utf8');
      return { ...result, excerpt: value.slice(0, 1200), truncated: value.length > 1200 };
    }
    if (image && bytes.length <= MiB) return { ...result, ...image, base64: bytes.toString('base64') };
    return { ...result, ...image, metadataOnly: true };
  } catch {
    return { ok: false, code: 'PREVIEW_UNAVAILABLE', next: '核对编号、文件大小与格式。原件丢失可按原任务 recover，只读 get。' };
  }
}

// Workflow preflight and actual writes must use the same policy. No probe file.
export function assertExportDirectory(home, directory) {
  try { return target(home, exportSchema.shape.directory.parse(directory)); }
  catch { throw Object.assign(Error('请选择已有、可写且不受限的本机绝对目录。'), { code: 'INVALID_EXPORT_DIRECTORY' }); }
}

function target(home, dir) {
  dir = systemPath(dir);
  if (!home || !path.isAbsolute(home) || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)
      || process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(dir)) invalid();
  const root = path.parse(dir).root;
  const segments = dir.slice(root.length).split(/[\\/]/).filter(Boolean);
  if (!segments.length || segments.some(s => /[<>:"|?*\p{Cc}]|[. ]$/u.test(s) || device.test(s) || restricted.test(s))) invalid();
  const dest = path.resolve(dir);
  const relative = path.relative(path.resolve(home), dest);
  if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
      || sensitivePath(path.join(dest, 'artifact.txt')) || sensitivePath(dest)) invalid();
  let current = root;
  for (const part of segments) {
    current = path.join(current, part);
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(current, realpathSync.native(current))) invalid();
  }
  accessSync(dest, constants.W_OK | constants.X_OK);
  return dest;
}

async function write(home, dir, stem, { bytes, ext }, signal) {
  for (let i = 0; i < 100; i++) {
    const file = path.join(dir, stem + (i ? '-' + i : '') + ext);
    assertExportDirectory(home, dir);
    signal?.throwIfAborted();
    let handle;
    try { handle = await open(file, 'wx', 0o600); }
    catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    try {
      const check = async () => {
        assertExportDirectory(home, dir);
        const stat = await lstat(file, { bigint: true });
        const held = await handle.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== held.dev || stat.ino !== held.ino) invalid();
      };
      await check();
      await handle.writeFile(bytes, { signal });
      await check();
      return file;
    } catch (error) {
      try {
        assertExportDirectory(home, dir);
        const stat = await lstat(file, { bigint: true });
        const held = await handle.stat({ bigint: true });
        if (stat.isFile() && stat.dev === held.dev && stat.ino === held.ino) await unlink(file);
      } catch { /* Never remove a replacement. */ }
      throw error;
    } finally { await handle.close(); }
  }
  invalid();
}

export async function exportArtifacts(env, input, signal) {
  const items = [];
  let dir, q;
  try {
    q = exportSchema.parse(input);
    dir = assertExportDirectory(env.home, q.directory);
  } catch {
    return { ok: false, items, code: 'INVALID_DESTINATION_OR_TASKS', next: '请指定已存在、非受限的本机绝对目录和 1 到 20 个不同任务号。' };
  }
  let budget = 512 * MiB;
  for (const id of q.taskIds) {
    let task;
    try { task = originals(env, id); }
    catch { items.push({ taskId: id, ok: false, code: 'NO_ORIGINAL' }); continue; }
    for (const [index, file] of task.result.artifacts.entries()) {
      if (signal?.aborted || items.length >= 100) return { ok: false, items, code: signal?.aborted ? 'CANCELLED' : 'BATCH_LIMIT' };
      try {
        if (file.sizeBytes > budget) invalid();
        const data = await load(env.home, task, file, false);
        budget -= data.bytes.length;
        const output = await write(env.home, dir, id + '-' + (index + 1), data, signal);
        items.push({ taskId: id, index, ok: true, path: output });
      } catch {
        items.push({ taskId: id, index, ok: false, code: 'EXPORT_UNAVAILABLE' });
      }
    }
  }
  return { ok: items.every(row => row.ok), items };
}
