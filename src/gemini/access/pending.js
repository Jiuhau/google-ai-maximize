import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Standalone offline command. No imports from the server, tools or provider.
function maintain(home, args) {
  const [action, accountId, taskId, confirmation] = args;
  const list = action === 'list' && args.length === 1;
  if (!list && !(action === 'release' && args.length === 4
      && accountId?.trim() && taskId?.trim() && confirmation === '--confirm-reconciled')) {
    throw new Error('Usage: pending.js list | release <accountId> <taskId> --confirm-reconciled');
  }
  const lockFile = path.join(home, 'instance-lock.sqlite');
  const dataFile = path.join(home, 'gemini.sqlite');
  if (!existsSync(lockFile) || !existsSync(dataFile)) throw new Error('Service data not found');
  const lock = new DatabaseSync(lockFile);
  try {
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch {
      throw new Error('Cannot acquire exclusive lock. Stop the service before maintenance.');
    }
    const db = new DatabaseSync(dataFile, { readOnly: list });
    try {
      if (list) return db.prepare('SELECT accountId, taskId FROM pending ORDER BY accountId').all();
      const deletion = db.prepare('DELETE FROM pending WHERE accountId = ? AND taskId = ?');
      if (deletion.run(accountId, taskId).changes !== 1) throw new Error('No matching pending submission');
      return { accountId, taskId, released: true };
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

try {
  const home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google AI Maximize',
  ));
  console.log(JSON.stringify(maintain(home, process.argv.slice(2))));
} catch (error) {
  console.error(error.code ? 'Local maintenance failed' : error.message);
  process.exitCode = 1;
}
