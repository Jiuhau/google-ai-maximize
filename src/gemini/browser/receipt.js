import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserError, chatId } from './session.js';

// The gateway's pending row owns the account lock. These local receipts only
// help reconcile it, including a crash between returning and saving a result.
export function createReceipt(home, taskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new BrowserError('Missing local task ID.', 400);
  const dir = join(home, 'gemini-receipts');
  const key = createHash('sha256').update(taskId).digest('hex');
  const options = { flag: 'wx', mode: 0o600, flush: true };
  function save(suffix, fields) {
    writeFileSync(join(dir, key + suffix), JSON.stringify({ taskId, ...fields }), options);
  }
  function begin(externalConversationId, model) {
    if (externalConversationId != null && !chatId(externalConversationId)) {
      throw new BrowserError('Invalid remote conversation.', 400);
    }
    if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
      throw new BrowserError('Invalid receipt model.', 400);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save('.json', { attemptedAt: new Date().toISOString(), externalConversationId: externalConversationId ?? null, model });
  }
  function load(suffix) {
    try {
      const record = JSON.parse(readFileSync(join(dir, key + suffix), 'utf8'));
      if (record.taskId !== taskId) throw new Error();
      return record;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new BrowserError('Invalid local chat receipt.', 409);
    }
  }
  function read() {
    const attempt = load('.json');
    const bound = load('.remote.json');
    if (!attempt || !Number.isFinite(Date.parse(attempt.attemptedAt)) ||
        (attempt.externalConversationId !== null && !chatId(attempt.externalConversationId)) ||
        (attempt.model !== undefined && (typeof attempt.model !== 'string' || !attempt.model.trim())) ||
        (bound && (!chatId(bound.externalConversationId) ||
          (attempt.externalConversationId && attempt.externalConversationId !== bound.externalConversationId)))) {
      throw new BrowserError('Missing or inconsistent local chat receipt.', 409);
    }
    return { ...attempt, externalConversationId: bound?.externalConversationId ?? attempt.externalConversationId };
  }
  // The attempt ended with a known result and left nothing to reconcile. Its receipt goes, so a
  // second attempt for the same task is not taken for a duplicate submission. Callers check first
  // that nothing of the attempt is still open; see src/gemini/access/failover.js.
  function discard() {
    for (const suffix of ['.json', '.remote.json']) rmSync(join(dir, key + suffix), { force: true });
  }
  function bind(id) {
    if (!chatId(id)) throw new BrowserError('Invalid remote conversation.');
    const attempt = read();
    if (attempt.externalConversationId && attempt.externalConversationId !== id) {
      throw new BrowserError('Conflicting remote chat receipt.', 409);
    }
    try {
      save('.remote.json', { externalConversationId: id });
    } catch (error) {
      if (error.code !== 'EEXIST' || read().externalConversationId !== id) throw error;
    }
  }
  return { begin, bind, discard, read };
}
