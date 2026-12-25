import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { localTime } from '../cleanup.js';
import { objects } from './objects.js';
import { analysis, validateEnvelope } from './native.js';

export function failure(statusCode, message, remoteState = 'notStarted') {
  return Object.assign(new Error(message), { statusCode, remoteState });
}

function fingerprint(account) {
  return createHash('sha256').update(account.identity).digest('hex');
}

function valid(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

export function conversations(home) {
  const db = new DatabaseSync(path.join(home, 'gemini.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS owners (
      accountId TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES owners(accountId),
      externalId TEXT NOT NULL, turnId TEXT NOT NULL, UNIQUE(accountId, externalId)
    );
    CREATE TABLE IF NOT EXISTS pending (
      accountId TEXT PRIMARY KEY REFERENCES owners(accountId), taskId TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pendingChecks (
      taskId TEXT PRIMARY KEY, checks INTEGER NOT NULL, checkedAt INTEGER NOT NULL, finding TEXT, absentAt INTEGER
    );
    CREATE TABLE IF NOT EXISTS awaited (
      taskId TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES owners(accountId),
      externalId TEXT NOT NULL, openedAt INTEGER NOT NULL, ref TEXT
    );
    CREATE TABLE IF NOT EXISTS analyses (
      id TEXT PRIMARY KEY REFERENCES conversations(id), refs TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS limits (
      accountId TEXT NOT NULL, tool TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (accountId, tool)
    );
    CREATE TABLE IF NOT EXISTS removals (
      accountId TEXT NOT NULL, externalId TEXT NOT NULL, requestedAt TEXT NOT NULL, deletedAt TEXT,
      PRIMARY KEY (accountId, externalId)
    );
  `);
  const business = objects(db);

  // Refuse anything that would need a conversation the cleanup command has deleted.
  function checkKept(accountId, externalId) {
    const row = db.prepare('SELECT deletedAt FROM removals WHERE accountId = ? AND externalId = ?')
      .get(accountId, externalId);
    if (row?.deletedAt) {
      throw failure(410, '这个对话已在 ' + localTime(row.deletedAt) + ' 用清理命令删除，Gemini 上的内容读不到了，'
        + '也不能接着用。已下载的文件和原任务结果还在本机（get <任务号>）。');
    }
  }

  function blocked(account) {
    const owner = db.prepare('SELECT * FROM owners WHERE accountId = ? OR fingerprint = ?')
      .get(account.id, fingerprint(account));
    if (owner && (owner.accountId !== account.id || owner.fingerprint !== fingerprint(account))) {
      return 'Account binding changed';
    }
  }

  // Submissions whose outcome is unknown, with what the background checks found so far.
  // Kept apart from `pending`, whose two columns an older version still writes.
  function pendingRows() {
    return db.prepare(`SELECT pending.accountId, pending.taskId, checks, checkedAt, finding, absentAt
      FROM pending LEFT JOIN pendingChecks USING(taskId) ORDER BY accountId`).all();
  }

  function pending(accountId) {
    return pendingRows().find(row => row.accountId === accountId);
  }

  function noteCheck(taskId, finding, absentAt = null) {
    db.prepare(`INSERT INTO pendingChecks VALUES (?,1,?,?,?) ON CONFLICT(taskId) DO UPDATE SET
      checks=checks+1, checkedAt=excluded.checkedAt, finding=excluded.finding, absentAt=excluded.absentAt`)
      .run(taskId, Date.now(), finding, absentAt);
  }

  function lookup(name, input, accountId = input.accountId) {
    if (!input.conversationId) {
      const prior = business.lookup(name, input, accountId);
      // A scheduled task lives on its own, apart from the conversation that created it.
      if (prior && name !== 'gemini.schedule') {
        const cid = prior.externalConversationId ?? prior.externalId;
        if (cid) checkKept(prior.accountId, cid);
      }
      return prior;
    }
    const row = db.prepare('SELECT * FROM conversations LEFT JOIN analyses USING(id) WHERE id = ?').get(input.conversationId);
    if (!row || (accountId !== undefined && accountId !== row.accountId)
        || (name === 'gemini.analyze') !== (row.refs !== null)) {
      throw failure(404, 'Conversation unavailable');
    }
    checkKept(row.accountId, row.externalId);
    if (row.turnId !== input.expectedTurnId) throw failure(409, 'Conversation turn changed');
    row.refs = JSON.parse(row.refs ?? '[]');
    return row;
  }

  function bind(account) {
    db.prepare('INSERT INTO owners VALUES (?, ?) ON CONFLICT(accountId) DO NOTHING')
      .run(account.id, fingerprint(account));
  }

  // Persist uncertainty before crossing the provider boundary, including on process exit.
  function begin(account, taskId) {
    if (!valid(taskId)) throw failure(400, 'Missing or invalid task ID');
    db.prepare('INSERT INTO pending VALUES (?, ?)').run(account.id, taskId);
  }

  // With a task ID, only that task's row: another submission may hold the account by now.
  function clear(account, taskId) {
    const mine = 'accountId = ? AND taskId = coalesce(?, taskId)';
    const values = [account.id, taskId ?? null];
    db.prepare(`DELETE FROM pendingChecks WHERE taskId IN (SELECT taskId FROM pending WHERE ${mine})`).run(...values);
    db.prepare(`DELETE FROM pending WHERE ${mine}`).run(...values);
  }

  // Replies still to come in a conversation Google has named, so the account is already free.
  // A row outlives its request only when the reply got lost; `ref` then names a result that is
  // still being made and is read back by its own ID. Checks are counted in `pendingChecks`.
  function awaitReply(accountId, taskId, externalId, openedAt = Date.now()) {
    db.prepare('INSERT INTO awaited VALUES (?,?,?,?,NULL) ON CONFLICT(taskId) DO UPDATE SET externalId=excluded.externalId')
      .run(taskId, accountId, externalId, openedAt);
  }

  function awaitedRows() {
    return db.prepare(`SELECT awaited.*, checks, checkedAt, finding
      FROM awaited LEFT JOIN pendingChecks USING(taskId) ORDER BY openedAt`).all()
      .map(row => ({ ...row, ref: row.ref ? JSON.parse(row.ref) : undefined }));
  }

  function awaited(taskId) {
    return awaitedRows().find(row => row.taskId === taskId);
  }

  function follow(taskId, ref) {
    db.prepare('UPDATE awaited SET ref=? WHERE taskId=?').run(JSON.stringify(ref), taskId);
  }

  function dropAwaited(taskId) {
    if (taskId === undefined) return;
    if (!db.prepare('DELETE FROM awaited WHERE taskId=?').run(taskId).changes) return;
    db.prepare('DELETE FROM pendingChecks WHERE taskId=? AND taskId NOT IN (SELECT taskId FROM pending)').run(taskId);
  }

  function saveConversation({ account, previous, expectedModel, result, name, input, refs }) {
    const { externalConversationId, turnId, text, model } = result ?? {};
    if (![externalConversationId, turnId, model, text].every(valid)
        || (expectedModel && model !== expectedModel) || result.artifacts?.length
        || (result.parentTurnId !== undefined && result.parentTurnId !== (previous?.turnId ?? null))
        || (previous && (previous.externalId !== externalConversationId || previous.turnId === turnId))) {
      throw failure(503, 'Invalid Gemini reply', 'unknown');
    }
    const conversationId = previous?.id ?? randomUUID();
    if (previous) {
      const update = db.prepare('UPDATE conversations SET turnId = ? WHERE id = ? AND accountId = ? AND turnId = ?');
      if (update.run(turnId, conversationId, account.id, previous.turnId).changes !== 1) {
        throw failure(409, 'Conversation turn changed', 'unknown');
      }
    } else {
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)')
        .run(conversationId, account.id, externalConversationId, turnId);
    }
    const { requestedModel, actualModel } = result;
    const data = { conversationId, externalConversationId, turnId, parentTurnId: previous?.turnId ?? null, text, model,
      // Only for a named model: what was asked for, and what the reply showed (null: nothing).
      ...(requestedModel !== undefined && { requestedModel, actualModel }) };
    if (name === 'gemini.analyze') {
      Object.assign(data, analysis(input, result, refs));
      db.prepare('INSERT INTO analyses VALUES (?,?) ON CONFLICT(id) DO UPDATE SET refs=excluded.refs')
        .run(conversationId, JSON.stringify(refs));
    }
    return data;
  }

  function finish(context) {
    const { name, account, input, expectedModel, result, readOnly, keepPending, taskId } = context;
    validateEnvelope(account, input, expectedModel, result);
    db.exec('BEGIN IMMEDIATE');
    try {
      const output = ['gemini.chat', 'gemini.analyze'].includes(name)
        ? saveConversation(context) : business.finish(context);
      if (!readOnly && !keepPending) {
        clear(account, taskId);
        dropAwaited(taskId);
      }
      db.exec('COMMIT');
      return output;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // A tool Google refused for the day, per account. Survives a restart.
  function limit(accountId, tool, until) {
    db.prepare('INSERT INTO limits VALUES (?,?,?) ON CONFLICT(accountId,tool) DO UPDATE SET until=excluded.until')
      .run(accountId, tool, until);
  }

  function limitedUntil(accountId, tool) {
    const row = db.prepare('SELECT until FROM limits WHERE accountId = ? AND tool = ?').get(accountId, tool);
    return row?.until > Date.now() ? row.until : undefined;
  }

  function unlimit(accountId, tool) {
    db.prepare('DELETE FROM limits WHERE accountId = ? AND tool = ?').run(accountId, tool);
  }

  return { blocked, pending, pendingRows, noteCheck, awaitReply, awaitedRows, awaited, follow, dropAwaited,
    lookup, bind, begin, clear, finish, limit, limitedUntil, unlimit, source: business.source, reserve: business.reserve,
    submitted: business.submitted, close: () => db.close() };
}
