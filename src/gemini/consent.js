import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { ReadStream, WriteStream, isatty } from 'node:tty';
import { definitions } from './contracts.js';
import { failure } from './access/conversations.js';

const lifetimeMs = 5 * 60_000;
const protectedOperations = new Set([
  'gemini.research.confirmPlan',
  'gemini.agent.start', 'gemini.agent.confirmAction', 'gemini.agent.provideInput',
  'gemini.schedule.create', 'gemini.schedule.update', 'gemini.schedule.pause',
  'gemini.schedule.resume', 'gemini.schedule.delete',
]);

function denied() {
  return failure(403, 'Explicit local consent required or invalid');
}

export function requiresConsent(name, input) {
  return protectedOperations.has(name + '.' + input?.operation)
    || (name === 'gemini.research' && input?.operation === 'plan' && input.startMode === 'auto');
}

function aliasField(name, input) {
  if (name === 'gemini.research' && input.operation === 'plan' && input.startMode === 'auto') {
    return 'authorizationId';
  }
  if (name === 'gemini.research' && input.operation === 'confirmPlan'
      || name === 'gemini.agent' && input.operation === 'confirmAction') {
    return 'confirmationId';
  }
}

// Canonical JSON sorts object keys recursively while preserving array order.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function binding(accountId, name, input, issuing) {
  if (typeof name !== 'string' || typeof accountId !== 'string' || !accountId.trim() || !input
      || typeof input !== 'object' || Array.isArray(input)
      || (input.accountId !== undefined && input.accountId !== accountId)
      || !requiresConsent(name, input)) throw denied();
  const field = aliasField(name, input);
  const def = definitions.find(tool => tool.name === name);
  if (!def?.operations.includes(input.operation)) throw denied();
  // The existing contract requires aliases on three operations. Validate the
  // complete shape using a placeholder only during local issuance.
  const validated = { ...input };
  if (issuing && field) {
    if (Object.hasOwn(input, field)) throw denied();
    validated[field] = 'pending-local-consent';
  }
  const parsed = def.schemaFor([input.operation]).safeParse(validated);
  if (!parsed.success) throw denied();
  const ordinary = { ...parsed.data };
  const alias = field ? ordinary[field] : undefined;
  if (field) delete ordinary[field];
  const payload = { accountId, name, input: ordinary };
  const digest = createHash('sha256').update(canonical(payload)).digest('hex');
  return { payload, digest, field, alias };
}

function withDatabase(home, work) {
  let db;
  try {
    db = new DatabaseSync(path.join(home, 'consent.sqlite'), { timeout: 5000 });
    db.exec(`
      CREATE TABLE IF NOT EXISTS consents (
        requestId TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        alias TEXT NOT NULL UNIQUE,
        issuedAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
      )
    `);
    return work(db);
  } catch {
    throw denied();
  } finally {
    db?.close();
  }
}

export function consumeConsent(home, accountId, name, input) {
  const { digest, field, alias, payload } = binding(accountId, name, input, false);
  return withDatabase(home, db => {
    const result = db.prepare(`
      UPDATE consents SET consumed = 1
      WHERE requestId = ? AND digest = ? AND consumed = 0
        AND issuedAt <= unixepoch('subsec') * 1000 AND expiresAt > unixepoch('subsec') * 1000
        AND (? = 0 OR alias = ?)
    `).run(payload.input.requestId, digest, Number(Boolean(field)), alias ?? '');
    if (result.changes !== 1) throw denied();
    return true;
  });
}

export function clearExpiredConsent(home) {
  return withDatabase(home, db => db.prepare('DELETE FROM consents WHERE expiresAt <= ?')
    .run(Date.now()).changes);
}

// Keep untrusted strings inert in a terminal, including bidi formatting,
// escape sequences and Unicode line/paragraph separators.
function display(payload) {
  return JSON.stringify(payload, null, 2).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, char =>
    char === '\n' ? char : char.length === 1 ? '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
      : char.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16)).join(''));
}

// Inputs are ordinary operation parameters. Refuse recognizable credential
// fields before showing anything; arbitrary free text must be secret-free.
function assertNoCredentialFields(value) {
  if (typeof value === 'string' && /(?:\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|passwd|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*\S+)/i.test(value)) {
    throw denied();
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:password|passwd|cookie|authorization|token|accessToken|refreshToken|apiKey|secret|credentials|privateKey|access_token|refresh_token|api_key|private_key)$/i.test(key)) {
      throw denied();
    }
    assertNoCredentialFields(item);
  }
}

// The controlling terminal, whatever stdin and stdout are redirected to. Windows needs the
// device paths: Node reads a bare CONIN$ as a file name. The output handle needs read
// access to count as a terminal, and a terminal stream to show non-ASCII text correctly.
export function openTerminal() {
  const windows = process.platform === 'win32';
  let inputFd, outputFd, input, output;
  const close = () => {
    input?.destroy();
    output?.destroy();
    if (!input && inputFd !== undefined) closeSync(inputFd);
    if (!output && outputFd !== undefined) closeSync(outputFd);
  };
  try {
    inputFd = openSync(windows ? '\\\\.\\CONIN$' : '/dev/tty', 'r');
    outputFd = openSync(windows ? '\\\\.\\CONOUT$' : '/dev/tty', 'r+');
    if (!isatty(inputFd) || !isatty(outputFd)) throw denied();
    input = new ReadStream(inputFd);
    output = new WriteStream(outputFd);
    return { input, output, close };
  } catch (error) {
    close();
    throw error;
  }
}

// This is the sole issuance entry point. Read approval from the controlling
// terminal, separately from the stdin stream that carried the proposed request.
export async function requestConsent(home, envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
      || Object.keys(envelope).sort().join(',') !== 'accountId,input,name') throw denied();
  const { digest, field, payload } = binding(envelope.accountId, envelope.name, envelope.input, true);
  assertNoCredentialFields(payload);
  let terminal, reader;
  try {
    terminal = openTerminal();
    reader = createInterface({ input: terminal.input, terminal: false });
    const challenge = randomBytes(4).toString('hex');
    terminal.output.write('\n待授权操作（请检查所有内容）\n' + display(payload)
      + '\n确认本次执行请输入 APPROVE ' + challenge + '，其他输入拒绝。\n');
    const answer = await reader.question('', { signal: AbortSignal.timeout(lifetimeMs) });
    if (answer !== 'APPROVE ' + challenge) throw denied();
    const alias = randomBytes(32).toString('hex');
    withDatabase(home, db => {
      const now = Date.now();
      db.prepare('DELETE FROM consents WHERE expiresAt <= ?').run(now);
      db.prepare(`
        INSERT INTO consents (requestId, digest, alias, issuedAt, expiresAt)
        VALUES (?, ?, ?, ?, ?)
      `).run(payload.input.requestId, digest, alias, now, now + lifetimeMs);
    });
    return field ? { [field]: alias } : { requestId: payload.input.requestId };
  } catch {
    throw denied();
  } finally {
    reader?.close();
    terminal?.close();
  }
}
