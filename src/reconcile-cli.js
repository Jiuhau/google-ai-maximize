import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { definitions } from './gemini/contracts.js';
import { accountReader } from './gemini/access/accounts.js';
import { createReceipt } from './gemini/browser/receipt.js';
import { recoverChatReply, validateChat } from './gemini/browser/chat.js';
import { chatId, openSession, permissionDiagnostic } from './gemini/browser/session.js';

class ReconcileError extends Error {}

function requireEvidence(condition, message) {
  if (!condition) throw new ReconcileError(message);
}

function loadTask(home, taskId) {
  const db = new DatabaseSync(path.join(home, 'tasks.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM tasks WHERE id = ?').get(taskId);
    requireEvidence(row, 'Local task not found.');
    const task = JSON.parse(row.data);
    requireEvidence(task.id === taskId && task.tool === 'gemini.chat' &&
      ['running', 'interrupted', 'failed'].includes(task.status) &&
      (task.status === 'running' || task.remoteState === 'unknown'),
    'Task is not an unresolved chat submission.');
    const chat = definitions.find(item => item.name === 'gemini.chat');
    const parsed = chat.schemaFor(chat.operations).safeParse(task.input);
    requireEvidence(parsed.success && parsed.data.requestId === task.requestId &&
      typeof task.accountId === 'string' && task.accountId &&
      (!parsed.data.accountId || parsed.data.accountId === task.accountId),
    'Missing or inconsistent original task input.');
    return { accountId: task.accountId, input: parsed.data, createdAt: task.createdAt };
  } finally {
    db.close();
  }
}

function resolveBinding(home, taskId) {
  const task = loadTask(home, taskId);
  const db = new DatabaseSync(path.join(home, 'gemini.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT accountId FROM pending WHERE taskId = ?').all(taskId);
    requireEvidence(rows.length === 1 && rows[0].accountId === task.accountId,
      'No matching unresolved account lock for this task.');
    const accounts = accountReader(home, definitions)();
    const account = accounts.accounts.find(item => item.id === task.accountId);
    requireEvidence(account?.transport === 'browser' && account.browser && account.enabled &&
      /^[0-9a-f]{64}$/.test(account.identity),
    'Bound browser account credentials are missing or disabled.');
    const owner = db.prepare('SELECT fingerprint FROM owners WHERE accountId = ?').get(task.accountId);
    requireEvidence(owner?.fingerprint === createHash('sha256').update(account.identity).digest('hex'),
      'Account ownership binding changed.');

    let receipt;
    try {
      receipt = createReceipt(home, taskId).read();
    } catch {
      throw new ReconcileError('Missing or inconsistent durable chat receipt.');
    }
    requireEvidence(chatId(receipt.externalConversationId),
      'Receipt has no remote conversation binding. Cannot reconcile safely.');
    requireEvidence(Number.isFinite(Date.parse(task.createdAt)) &&
      Date.parse(receipt.attemptedAt) >= Date.parse(task.createdAt) &&
      Date.parse(receipt.attemptedAt) <= Date.now(),
    'Receipt timestamp does not match the task.');
    const input = task.input;
    const model = receipt.model ?? input.model;
    requireEvidence(typeof model === 'string' && model.trim() &&
      (input.model === undefined || input.model === model),
    'Original model is missing or inconsistent. Cannot reconcile safely.');
    if (input.operation === 'continue') {
      const previous = db.prepare(`
        SELECT c.* FROM conversations c LEFT JOIN analyses a ON a.id = c.id
        WHERE c.id = ? AND a.id IS NULL
      `).get(input.conversationId);
      requireEvidence(previous?.accountId === task.accountId &&
        previous.turnId === input.expectedTurnId && previous.externalId === receipt.externalConversationId,
      'Previous conversation or turn binding changed.');
      input.externalConversationId = previous.externalId;
    } else {
      requireEvidence(!db.prepare('SELECT 1 FROM conversations WHERE accountId = ? AND externalId = ?')
        .get(task.accountId, receipt.externalConversationId), 'Remote conversation is already bound locally.');
    }
    try {
      validateChat(account, 'gemini.chat', input);
    } catch {
      throw new ReconcileError('Chat operation or input is no longer verified for the bound account.');
    }
    return { account, input, receipt, model };
  } finally {
    db.close();
  }
}

export async function runReconcileCli(args, {
  home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google AI Maximize')),
  open = openSession, recover = recoverChatReply, stdout = console.log, stderr = console.error,
} = {}) {
  try {
    const [taskId] = args;
    requireEvidence(args.length === 1 && typeof taskId === 'string' && taskId.trim() &&
      !taskId.startsWith('-'), 'Usage: node src/reconcile-cli.js <local-task-id>');
    requireEvidence(['instance-lock.sqlite', 'tasks.sqlite', 'gemini.sqlite'].every(file =>
      existsSync(path.join(home, file))), 'Service data not found.');
    const lock = new DatabaseSync(path.join(home, 'instance-lock.sqlite'));
    try {
      try {
        lock.exec('BEGIN EXCLUSIVE');
      } catch {
        throw new ReconcileError('Cannot acquire exclusive lock. Stop the service before reconciliation.');
      }
      const { account, input, receipt, model } = resolveBinding(home, taskId);
      const signal = AbortSignal.timeout(30000);
      const session = await open(account, signal);
      try {
        const reply = await recover(session, account, input, model, receipt, signal);
        requireEvidence(reply?.externalConversationId === receipt.externalConversationId &&
          reply.model === model && /^sha256:[0-9a-f]{64}$/.test(reply.turnId) &&
          reply.turnId !== input.expectedTurnId && typeof reply.text === 'string' && reply.text.trim(),
        'Could not verify a completed matching reply.');
      } finally {
        await session.close();
      }
    } finally {
      lock.close();
    }
    stdout(JSON.stringify({ confirmed: true }));
    return 0;
  } catch (error) {
    const known = [
      'Sign in to Gemini Apps manually in the selected browser.',
      'Gemini account identity mismatch.',
      'Start BrowserSkill and connect the selected browser first.',
      'Gemini mode is unavailable or has changed.',
      'Conversation changed or missing. Check the latest turn.',
    ].find(message => error?.message?.endsWith(message));
    stderr(error instanceof ReconcileError ? error.message
      : known ?? permissionDiagnostic(error) ?? 'Local reconciliation failed or the reply could not be verified.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runReconcileCli(process.argv.slice(2));
}
