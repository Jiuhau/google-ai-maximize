import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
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
  function begin(externalConversationId) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save('.json', { attemptedAt: new Date().toISOString(), externalConversationId: externalConversationId ?? null });
  }
  function bind(id) {
    if (!chatId(id)) throw new BrowserError('Invalid remote conversation.');
    save('.remote.json', { externalConversationId: id });
  }
  return { begin, bind };
}
