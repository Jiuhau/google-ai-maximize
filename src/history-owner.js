import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';

const digest = value => createHash('sha256').update(value).digest('hex');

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
    if (task.status === 'running' && task.accountId && ['notebook.studio', 'flowmusic.song', 'aimode.search'].includes(task.tool)) {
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

  function changed(task) {
    if (!task.accountId) return false;
    try {
      if (task.tool.startsWith('gemini.')) {
        if (!lstatSync(path.join(home, 'gemini.sqlite'), { throwIfNoEntry: false })) return false;
        const db = localDatabase(home, 'gemini.sqlite', true);
        try {
          const row = db.prepare('SELECT fingerprint FROM owners WHERE accountId=?').get(task.accountId);
          const a = account(task);
          return !!row && (!a || row.fingerprint !== digest(a.identity));
        } finally { db.close(); }
      }
      const row = receipts(false)?.prepare('SELECT stamp FROM bindings WHERE task=? AND account=?').get(task.id, task.accountId);
      if (!row) return false;
      const a = account(task);
      return !a || row.stamp !== binding(task, a);
    } catch { return true; }
  }

  function allows(task, input, key) {
    try {
      const a = account(task);
      const tool = store.getTool(task.tool);
      if (!a || !tool || !store.isToolEnabled(tool) || !tool.inputSchema.safeParse(input).success
          || access?.problem?.(tool, input)) return false;
      if (tool.pool !== 'gemini') {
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
  return { allows, changed, close() {
    if (store.save === observe) store.save = save;
    db?.close();
    db = undefined;
  } };
}
