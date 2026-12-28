import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';

const digest = value => createHash('sha256').update(value).digest('hex');

export const revisionTask = task => task.tool === 'notebook.studio'
  && (task.input?.operation === 'reviseSlide' || task.revisionGet === true);

// Mirror notebook_learning._binding's JSON separators for validated ASCII IDs.
// Only the authenticated worker can verify the principal and source proof.
function hasRevisionReceipt(home, task, input) {
  const original = task.input.artifactId;
  if (!original || task.result?.kind && task.result.kind !== 'slides') return false;
  if (task.revisionGet === true) {
    if (task.input.operation !== 'get' || original !== input.artifactId) return false;
  } else if (original === input.artifactId) return false;
  const key = digest(JSON.stringify(['slide_deck', input.notebookId, input.artifactId]).replaceAll(',', ', '));
  const dir = path.resolve(home, 'direct', 'studio-receipts');
  if (path.relative(dir, realpathSync.native(dir))) return false;
  const file = path.join(dir, key);
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size !== 128n) return false;
  const fd = openSync(file, 'r');
  try {
    const actual = fstatSync(fd, { bigint: true });
    const bytes = Buffer.alloc(129);
    return actual.dev === info.dev && actual.ino === info.ino && actual.nlink === 1n
      && readSync(fd, bytes) === 128 && /^[a-f0-9]{128}$/.test(bytes.toString('latin1', 0, 128));
  } finally { closeSync(fd); }
}

function localDatabase(home, name, readOnly) {
  const file = path.resolve(home, name);
  if (path.relative(path.resolve(home), realpathSync.native(home))) throw Error();
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || path.relative(file, realpathSync.native(file)))) throw Error();
  return new DatabaseSync(file, { readOnly });
}

// A local alias alone does not establish who owned an old task. Record the
// binding at execution, never on the first search or during a later download.
export function historyOwners({ home, store, access, gemini }) {
  const accounts = accountReader(home, definitions);
  const account = task => accounts().accounts.find(a => a.id === task.accountId && a.enabled);
  const binding = (task, a) => digest(JSON.stringify([task.id, task.tool, task.accountId, task.input, a.identity]));
  let db, writable;
  function receipts(create) {
    if (db && (!create || writable)) return db;
    if (!create && !lstatSync(path.join(home, 'history.sqlite'), { throwIfNoEntry: false })) return;
    db?.close();
    db = undefined;
    db = localDatabase(home, 'history.sqlite', !create);
    writable = create;
    if (create) db.exec('CREATE TABLE IF NOT EXISTS bindings (task TEXT, account TEXT, stamp TEXT, PRIMARY KEY(task, account))');
    return db;
  }

  // Observe the same synchronous transition used by every scheduler entry point.
  // A progress update, a restart or a later alias change cannot replace a stamp.
  const save = store.save;
  function observe(task) {
    if (task.status === 'running' && task.accountId) {
      try {
        const prior = store.get(task.id);
        if (prior?.status === 'queued') {
          const a = account(task);
          if (a) receipts(true).prepare('INSERT OR IGNORE INTO bindings VALUES (?,?,?)')
            .run(task.id, task.accountId, binding(task, a));
        }
      } catch { /* A missing stamp disables recovery, never blocks an unrelated task. */ }
    }
    return save.call(store, task);
  }
  if (save) store.save = observe;

  function verified(task, ids, key) {
    if (!ids.accountId || ids.accountId !== task.accountId) return false;
    try {
      const a = account(task);
      if (!a) return false;
      const row = receipts(false)?.prepare('SELECT stamp FROM bindings WHERE task=? AND account=?').get(task.id, task.accountId);
      if (row && row.stamp !== binding(task, a)) return false;
      if (!task.tool.startsWith('gemini.')) return !!row;
      // Older Gemini records can still prove identity through a locally owned
      // conversation or object. An alias or an owner row alone is insufficient.
      if (!lstatSync(path.join(home, 'gemini.sqlite'), { throwIfNoEntry: false })) return !!row;
      const db = localDatabase(home, 'gemini.sqlite', true);
      try {
        const owner = db.prepare('SELECT fingerprint FROM owners WHERE accountId=?').get(a.id);
        if (owner?.fingerprint !== digest(a.identity)) return false;
        if (row) return true;
        if (ids.conversationId && ['gemini.chat', 'gemini.analyze'].includes(task.tool)) {
          return !!db.prepare('SELECT 1 FROM conversations WHERE accountId=? AND id=? AND turnId=?')
            .get(a.id, ids.conversationId, ids.expectedTurnId);
        }
        return !!ids[key] && !!db.prepare('SELECT 1 FROM objects WHERE accountId=? AND tool=? AND id=?')
          .get(a.id, task.tool, ids[key]);
      } finally { db.close(); }
    } catch { return false; }
  }

  function allows(task, input, key) {
    try {
      const a = account(task);
      const tool = store.getTool(task.tool);
      if (!a || !tool || !store.isToolEnabled(tool) || !tool.inputSchema.safeParse(input).success
          || access?.problem?.(tool, input)) return false;
      if (tool.pool !== 'gemini') {
        if (revisionTask(task) && !hasRevisionReceipt(home, task, input)) return false;
        const row = receipts(false)?.prepare('SELECT stamp FROM bindings WHERE task=? AND account=?').get(task.id, task.accountId);
        return row?.stamp === binding(task, a) && tool.bind(input) === task.accountId;
      }
      if (!a.verified[task.tool]?.includes('get') || gemini?.admissionDiagnostic?.(task.tool, input)) return false;
      const db = localDatabase(home, 'gemini.sqlite', true);
      try {
        const match = db.prepare('SELECT 1 FROM owners JOIN objects USING(accountId) WHERE accountId=? AND fingerprint=? AND tool=? AND id=?')
          .get(a.id, digest(a.identity), task.tool, input[key]);
        return !!match && (!input.versionId || !!db.prepare('SELECT 1 FROM revisions WHERE objectId=? AND version=?')
          .get(input[key], input.versionId));
      } finally { db.close(); }
    } catch { return false; }
  }
  return { allows, verified, close() {
    if (store.save === observe) store.save = save;
    db?.close();
    db = undefined;
  } };
}
