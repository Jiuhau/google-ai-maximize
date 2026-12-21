import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { assess } from './access/accounts.js';
import { inspectAccount, eligibility } from './provider.js';
import { openSession, checkTarget, permissionDiagnostic, BrowserError } from './browser/session.js';

export class OnboardError extends Error {}
const fail = message => { throw new OnboardError(message); };
const alias = z.string().min(1).max(256).regex(/^[^\s@\p{Cc}]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.looseObject({
  accounts: z.array(z.looseObject({
    id: alias, browser: z.string().min(1).max(256).refine(v => v.trim() === v && !/\p{Cc}/u.test(v)),
    profile: z.string().regex(/^\d+$/).optional(), identity: alias,
    enabled: z.boolean().optional(), verified: z.record(z.string(), z.array(z.string())).optional(),
  })),
});

function targetKey(account) {
  return JSON.stringify([account.browser, account.profile === undefined ? '' : BigInt(account.profile).toString()]);
}

function assertUnique(accounts) {
  for (const keys of [accounts.map(a => a.id), accounts.map(a => a.identity), accounts.map(targetKey)]) {
    if (new Set(keys).size !== keys.length) fail('Duplicate account alias, identity or browser/profile binding.');
  }
}

function regularFile(filename) {
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1) fail('Unsafe account data file.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function snapshot(filename) {
  if (!regularFile(filename)) return null;
  return fs.readFileSync(filename, 'utf8');
}

function load(source) {
  let data;
  try {
    data = schema.parse(source === null ? { accounts: [] } : JSON.parse(source.replace(/^\uFEFF/, '')));
  } catch {
    fail('Invalid account configuration.');
  }
  assertUnique(data.accounts);
  return data;
}

function save(filename, source, data) {
  const temporary = path.join(path.dirname(filename), '.accounts-' + randomUUID() + '.tmp');
  let fd;
  let created = false;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (snapshot(filename) !== source) fail('Account configuration changed concurrently. Retry after checking it.');
    // A new destination must not replace a concurrently created file.
    if (source === null) fs.linkSync(temporary, filename);
    else { fs.renameSync(temporary, filename); created = false; }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) fs.unlinkSync(temporary);
  }
}

function historyReason(home, account) {
  const filename = path.join(home, 'gemini.sqlite');
  if (!regularFile(filename)) return undefined;
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const fingerprint = createHash('sha256').update(account.identity).digest('hex');
    const owners = db.prepare('SELECT accountId, fingerprint FROM owners WHERE accountId = ? OR fingerprint = ?')
      .all(account.id, fingerprint);
    if (owners.some(owner => owner.accountId !== account.id || owner.fingerprint !== fingerprint)) {
      return 'Account binding conflicts with local history.';
    }
    if (db.prepare('SELECT 1 FROM pending WHERE accountId = ?').get(account.id)) {
      return 'Previous submission needs reconciliation.';
    }
  } finally {
    db.close();
  }
}

function localStatus(account) {
  const enabled = account.enabled === true;
  const verified = Object.values(account.verified ?? {}).some(ops => ops.length);
  return { id: account.id, enabled, reason: !enabled ? 'Disabled'
    : !verified ? 'No verified operation available' : 'Run check for current quota and eligibility' };
}

const probeDiagnostics = new Set([
  'Start BrowserSkill and connect the selected browser first.',
  'Unexpected Gemini page. Check the Google profile and sign-in.',
  'Sign in to Gemini Apps manually in the selected browser.',
  'Gemini account identity mismatch.',
  'Gemini page is not ready.',
  'Conversation changed or missing. Check the latest turn.',
  'Gemini requires manual action or has an unexpected mode, attachment or draft.',
  'Gemini mode is unavailable or has changed.',
  'Cannot verify Gemini page.',
  'Cannot verify five-hour window.',
  'Missing or ambiguous Gemini usage window.',
  'Unrecognized Gemini usage values.',
  'Unsupported Gemini reset time.',
  'Invalid weekly reset.',
  'Gemini reset time out of range.',
  'Gemini page not ready or control changed.',
  'Missing background tab.',
]);

async function observe(account, open, inspect) {
  const signal = AbortSignal.timeout(20000);
  let session;
  let sample;
  try {
    session = await open(account, signal);
    sample = await inspect(account, session, signal);
    signal.throwIfAborted();
  } catch (error) {
    // Only known, fixed diagnostics may reach the terminal.
    const reason = permissionDiagnostic(error) ?? (signal.aborted ? 'Account probe timed out.'
      : error instanceof BrowserError && probeDiagnostics.has(error.message) ? error.message : 'Account probe failed. Check browser and sign-in.');
    fail(reason);
  } finally {
    if (session) {
      try { await session.close(); }
      catch { fail('Browser session cleanup failed.'); }
    }
  }
  if (signal.aborted) fail('Account probe timed out.');
  if (!digest.safeParse(sample?.identity).success) fail('Cannot verify account identity.');
  if (account.identity && account.identity !== sample.identity) fail('Gemini account identity mismatch.');
  return sample;
}

function status(account, sample, blocked) {
  const paidFallbackState = ['disabled', 'zero-no-recharge'].includes(sample.billingState) ? 'disabled'
    : sample.billingState === 'enabled' ? 'enabled' : 'unknown';
  let assessed;
  try {
    // Diagnose the configured account's quota even while disabled. Verified
    // operations are candidates only; the service probes actual capabilities
    // again before admitting or executing an operation.
    const verified = account.verified ?? {};
    assessed = assess({ ...account, enabled: true, verified }, eligibility(sample, sample.model?.trim() ? verified : {}).report);
  } catch {
    return { ...localStatus(account), reason: 'Invalid or expired quota evidence', quotaState: 'unknown',
      paidFallbackState, available: false, runtimeAvailability: 'unavailable' };
  }
  const available = !blocked && account.enabled === true && Object.keys(assessed.supportedOperations).length > 0;
  return {
    id: account.id, enabled: account.enabled === true, quotaState: assessed.quotaState,
    paidFallbackState,
    ...(assessed.windows && { windows: assessed.windows.map(window => ({ ...window, usedPercent: 100 - window.remainingPercent })) }),
    ...(assessed.checkedAt && { checkedAt: assessed.checkedAt }),
    available, runtimeAvailability: available ? 'unknown' : 'unavailable',
    reason: blocked ?? (paidFallbackState !== 'disabled' ? 'Paid fallback is enabled or unverified'
      : account.enabled !== true ? 'Disabled' : assessed.reason ?? 'Account quota eligible; service checks actual capabilities and switches'),
  };
}

// The service holds this same SQLite lock for its lifetime. Management commands
// refuse concurrent writers and avoid overlapping a service-owned browser session.
export async function manageAccounts(home, command, { open = openSession, inspect = inspectAccount } = {}) {
  const filename = path.join(home, 'accounts.json');
  if (command.action === 'list') return load(snapshot(filename)).accounts.map(localStatus);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lockFile = path.join(home, 'instance-lock.sqlite');
  regularFile(lockFile);
  const lock = new DatabaseSync(lockFile);
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { fail('Account management busy. Stop the service or wait for the other command.'); }
    const source = snapshot(filename);
    const data = load(source);
    const { action, id, browser, profile } = command;
    if (!alias.safeParse(id).success) fail('Invalid account alias.');
    const index = data.accounts.findIndex(a => a.id === id);
    let account = data.accounts[index];
    if (action === 'add') {
      if (account) fail('Account alias already exists.');
      account = { id, browser, ...(profile !== undefined && { profile }), enabled: false, verified: {} };
      try { checkTarget(account); }
      catch { fail('Specify a unique browser and optional numeric profile.'); }
      if (browser.trim() !== browser || /\p{Cc}/u.test(browser)) fail('Invalid browser selection.');
      if (data.accounts.some(a => targetKey(a) === targetKey(account))) fail('Browser/profile binding already exists.');
      const sample = await observe(account, open, inspect);
      account.identity = sample.identity;
      data.accounts.push(account);
      assertUnique(data.accounts);
      const blocked = historyReason(home, account);
      if (blocked) fail(blocked);
      save(filename, source, data);
      return status(account, sample);
    }
    if (!account) fail('Account alias not found.');
    if (action === 'check') {
      const sample = await observe(account, open, inspect);
      if (snapshot(filename) !== source) fail('Account configuration changed concurrently. Retry after checking it.');
      return status(account, sample, historyReason(home, account));
    }
    if (action === 'enable') {
      if (!digest.safeParse(account.identity).success) fail('Invalid identity binding.');
      const blocked = historyReason(home, account);
      if (blocked) fail(blocked);
      account.enabled = true;
    } else if (action === 'disable') {
      account.enabled = false;
    } else if (action === 'prioritize') {
      data.accounts.splice(index, 1);
      data.accounts.unshift(account);
    } else fail('Unknown account command.');
    save(filename, source, data);
    return localStatus(account);
  } finally {
    lock.close();
  }
}
