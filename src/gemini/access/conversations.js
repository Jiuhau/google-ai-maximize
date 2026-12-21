import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  `);

  function blocked(account) {
    const owner = db.prepare('SELECT * FROM owners WHERE accountId = ? OR fingerprint = ?')
      .get(account.id, fingerprint(account));
    if (owner && (owner.accountId !== account.id || owner.fingerprint !== fingerprint(account))) {
      return 'Account binding changed';
    }
    if (db.prepare('SELECT 1 FROM pending WHERE accountId = ?').get(account.id)) {
      return 'Previous submission needs reconciliation';
    }
  }

  function lookup(input, accountId = input.accountId) {
    if (input.operation !== 'continue') return;
    const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(input.conversationId);
    if (!row || (accountId !== undefined && accountId !== row.accountId)) {
      throw failure(404, 'Conversation unavailable');
    }
    if (row.turnId !== input.expectedTurnId) throw failure(409, 'Conversation turn changed');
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

  function clear(account) {
    db.prepare('DELETE FROM pending WHERE accountId = ?').run(account.id);
  }

  function finish(account, previous, expectedModel, result) {
    const { externalConversationId, turnId, text, model } = result ?? {};
    if (![externalConversationId, turnId, model, text].every(valid)
        || (expectedModel && model !== expectedModel)
        || (previous && (previous.externalId !== externalConversationId || previous.turnId === turnId))) {
      throw failure(503, 'Invalid Gemini reply', 'unknown');
    }
    const conversationId = previous?.id ?? randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (previous) {
        const update = db.prepare('UPDATE conversations SET turnId = ? WHERE id = ? AND accountId = ? AND turnId = ?');
        if (update.run(turnId, conversationId, account.id, previous.turnId).changes !== 1) {
          throw failure(409, 'Conversation turn changed', 'unknown');
        }
      } else {
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)')
          .run(conversationId, account.id, externalConversationId, turnId);
      }
      clear(account);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { conversationId, externalConversationId, turnId, parentTurnId: previous?.turnId ?? null, text, model };
  }

  return { blocked, lookup, bind, begin, clear, finish, close: () => db.close() };
}
