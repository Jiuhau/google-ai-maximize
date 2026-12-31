import { directory, validName } from '../account-names.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { assess, automaticSchema, acceptanceSchema, acceptanceBinding, effectiveVerified, directAlias, directOperations, directProbeReason } from './access/accounts.js';
import { definitions } from './contracts.js';
import { loadFeatures, probeNativeModes, supportsTransfer } from './features/index.js';
import { inspectAccount, eligibility } from './provider.js';
import { conversations } from './access/conversations.js';
import { tasksMark } from './longrun/tasks-link.js';
import { openSession, checkTarget, permissionDiagnostic, BrowserError } from './browser/session.js';
import { venvPython } from '../platform.js';

export class OnboardError extends Error {}
const fail = message => { throw new OnboardError(message); };
const alias = z.string().min(1).max(256).regex(/^[^\s@\p{Cc}]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.looseObject({
  accounts: z.array(z.looseObject({
    id: alias, browser: z.string().min(1).max(256).refine(v => v.trim() === v && !/\p{Cc}/u.test(v)).optional(),
    profile: z.string().regex(/^\d+$/).optional(), identity: alias,
    automatic: automaticSchema.optional(), acceptance: acceptanceSchema.optional(), enabled: z.boolean().optional(), verified: z.record(z.string(), z.array(z.string())).optional(),
  }).refine(a => a.transport === 'gemini-webapi'
    ? !a.browser && !a.profile && directAlias.safeParse(a.id).success && digest.safeParse(a.identity).success
    : Boolean(a.browser))),
});

function targetKey(account) {
  return JSON.stringify([account.browser, account.profile === undefined ? '' : BigInt(account.profile).toString()]);
}

function assertUnique(accounts) {
  try { directory(accounts); } catch (error) { fail(error.message); }
  for (const keys of [accounts.map(a => a.id), accounts.map(a => a.identity), accounts.filter(a => a.transport !== 'gemini-webapi').map(targetKey)]) {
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
      return '这个账号有一次提交结果不明，先不能用于新的生成。运行 node src/main.js pending 查看和处理。';
    }
  } finally {
    db.close();
  }
}

function localStatus(account) {
  const enabled = account.enabled === true;
  const verified = Object.values(effectiveVerified(account)).some(ops => ops.length);
  return { ...(account.displayName && { displayName: account.displayName }), id: account.id, transport: account.transport ?? 'browser', enabled, reason: !enabled ? 'Disabled'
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

async function observe(account, open, inspect, diagnose) {
  const signal = AbortSignal.timeout(20000);
  let session;
  let sample;
  try {
    session = await open(account, signal);
    sample = await inspect(account, session, signal);
    signal.throwIfAborted();
    if (diagnose && digest.safeParse(sample.identity).success && sample.identity === account.identity) {
      sample.diagnostic = await diagnose(account, sample, signal);
    }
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

async function diagnoseOperations(account, sample, signal, probeModes) {
  // Candidate account is used exclusively by read-only feature discovery.
  const candidate = { ...account, enabled: true,
    verified: Object.fromEntries(definitions.map(d => [d.name, d.operations])) };
  const features = await loadFeatures(candidate);
  const implemented = { 'gemini.chat': ['new', 'continue'],
    ...Object.fromEntries([...features].map(([name, feature]) => [name, feature.operations])) };
  let visible = {};
  let capabilities = {};
  let ready = false;
  try { ready = eligibility(sample).ready; } catch { /* No fresh quota evidence. */ }
  if (sample.model?.trim() && ready) {
    visible = { 'gemini.chat': implemented['gemini.chat'] };
    if (sample.app) {
      try {
        Object.assign(visible, await probeModes(sample.app, candidate, signal, sample.model));
      } catch {
        // A failed native menu observation may leave the page unsafe.
        visible = {};
      }
    } else visible = {};
    capabilities = Object.fromEntries(Object.entries(implemented).map(([name, ops]) => [
      name, ops.filter(op => visible[name]?.includes(op) && supportsTransfer(sample.app, name, op)),
    ]));
  }
  return { implemented, visible, capabilities };
}

async function observeDirect(home, account, injected) {
  const signal = AbortSignal.timeout(180000);
  let provider;
  let sample;
  try {
    provider = injected ?? (await import('./direct.js')).createDirectProvider(home);
    sample = await provider.probe(structuredClone(account), { signal });
    signal.throwIfAborted();
  } catch (error) {
    fail(signal.aborted ? 'SDK probe timed out.' : directProbeReason(error, account.id));
  } finally {
    if (!injected) {
      try { await provider?.close?.(); } catch { fail('SDK probe cleanup failed.'); }
    }
  }
  if (sample?.authenticated !== true || !digest.safeParse(sample.identity).success) fail('SDK login or identity not verified.');
  if (account.identity && sample.identity !== account.identity) fail('SDK account identity mismatch.');
  if (!Number.isSafeInteger(sample.checkedAt) || !Number.isSafeInteger(sample.expiresAt)
      || sample.checkedAt > Date.now() || sample.expiresAt <= Date.now()
      || sample.checkedAt + 15000 <= Date.now()) fail('SDK login evidence expired or invalid.');
  const implemented = directOperations;
  const visible = Object.fromEntries(Object.entries(implemented).map(([name, ops]) => [
    name, ops.filter(op => Array.isArray(sample.capabilities?.[name]) && sample.capabilities[name].includes(op)),
  ]));
  return { ...sample, diagnostic: { implemented, visible, capabilities: visible } };
}

function status(account, sample, blocked) {
  const direct = account.transport === 'gemini-webapi';
  const paidFallbackState = direct ? (sample.paidFallbackDisabled === true ? 'disabled' : sample.paidFallbackDisabled === false ? 'enabled' : 'unknown')
    : ['disabled', 'zero-no-recharge'].includes(sample.billingState) ? 'disabled'
    : sample.billingState === 'enabled' ? 'enabled' : 'unknown';
  const diagnostic = sample.diagnostic ?? {};
  const verified = effectiveVerified(account);
  let assessed;
  let eligible = {};
  try {
    const report = direct ? sample : eligibility(sample, diagnostic.capabilities ?? {}).report;
    assessed = assess({ ...account, enabled: true, verified }, report);
    eligible = assess({ ...account, enabled: true, verified: diagnostic.implemented ?? {} }, report).supportedOperations;
  } catch {
    assessed = { quotaState: 'unknown', reason: 'Invalid or expired quota evidence' };
  }
  const operations = definitions.flatMap(({ name, operations }) => operations.map(operation => {
    const key = name + '.' + operation;
    const registered = verified[name]?.includes(operation) === true;
    const implemented = diagnostic.implemented?.[name]?.includes(operation) === true;
    const entryVisible = diagnostic.visible?.[name]?.includes(operation) === true;
    const qualifies = !blocked && eligible[name]?.includes(operation) === true;
    return { name, operation, implemented, entryVisible, eligible: qualifies,
      acceptance: registered ? (account.acceptance?.[key] ? 'user-registered' : 'legacy-config') : 'none',
      ...(registered && account.acceptance?.[key] && { record: account.acceptance[key].record }),
      callable: qualifies && registered && account.enabled === true };
  }));
  const available = operations.some(op => op.callable);
  return {
    id: account.id, ...(direct && { transport: account.transport, authenticated: true }), enabled: account.enabled === true, quotaState: assessed.quotaState,
    paidFallbackState, operations,
    ...(assessed.windows && { windows: assessed.windows.map(window => ({ ...window, usedPercent: 100 - window.remainingPercent })) }),
    ...(assessed.checkedAt && { checkedAt: assessed.checkedAt }),
    available, runtimeAvailability: available ? 'unknown' : 'unavailable',
    reason: blocked ?? (direct && assessed.quotaState === 'unknown' ? assessed.reason
      : paidFallbackState !== 'disabled' ? 'Paid fallback is enabled or unverified'
      : assessed.quotaState !== 'available' ? assessed.reason
      : account.enabled !== true ? 'Disabled' : assessed.reason ?? 'Account quota eligible; service checks actual capabilities and switches'),
  };
}

// The guided connection runs in the project's Python environment. Its messages go straight
// to the terminal; the last output line is the verified state.
function runConnect(home, id) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const python = venvPython(root);
  if (!fs.existsSync(python)) fail('Python environment missing. Run: uv sync --frozen --project direct --python 3.13');
  // The same proxy default as direct-check.cmd --login.
  const env = { ...process.env, GAM_HOME: home,
    PYTHONUTF8: '1' };
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', path.join(root, 'direct', 'connect.py'), '--account', id],
      // Outside Windows the owner may end the wait from the terminal: see OwnerSignal in direct/dedicated_browser.py.
      { cwd: root, env, stdio: [process.platform === 'win32' ? 'ignore' : 'inherit', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-4096); });
    child.on('error', reject);
    child.on('close', code => {
      let state;
      try { state = JSON.parse(output.trim().split('\n').at(-1)).state; } catch { /* Reported below. */ }
      if (code === 0 && ['connected', 'not-connected', 'signed-out', 'unknown'].includes(state)) resolve(state);
      else reject(new OnboardError('Google Tasks connection did not finish.'));
    });
  });
}

// The service holds this same SQLite lock for its lifetime. Management commands
// refuse concurrent writers and avoid overlapping a service-owned browser session.
export async function manageAccounts(home, command, { open = openSession, inspect = inspectAccount, probeModes = probeNativeModes, directProvider, confirm, verificationProgress, connectTasks = runConnect } = {}) {
  const filename = path.join(home, 'accounts.json');
  if (command.action === 'list') return load(snapshot(filename)).accounts.map(localStatus);
  // Neither writes the account list, so both work while the service runs.
  if (['tasks-connect', 'tasks-reset'].includes(command.action)) {
    const { action, id } = command;
    const account = load(snapshot(filename)).accounts.find(a => a.id === id);
    if (!account) fail('Account alias not found.');
    let state = 'reset';
    if (action === 'tasks-connect') {
      if (account.transport !== 'gemini-webapi') fail('Only accounts with a dedicated SDK login can be connected here.');
      state = await connectTasks(home, id);
      // Keep avoiding the account unless the page showed it is connected.
      if (state !== 'connected') return { id, googleTasks: state };
    }
    const history = conversations(home);
    try { history.unlimit(id, tasksMark); } finally { history.close(); }
    return { id, googleTasks: state };
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lockFile = path.join(home, ['finish-login', 'migrate', 'alias'].includes(command.action) ? 'account-edit.sqlite' : 'instance-lock.sqlite');
  regularFile(lockFile);
  const lock = new DatabaseSync(lockFile);
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { fail('Account management busy. Stop the service or wait for the other command.'); }
    const source = snapshot(filename);
    const data = load(source);
    if (command.action === 'alias') {
      if (!directAlias.safeParse(command.id).success) fail('请用 gmax accounts 核对本机账号原 ID。');
      const original = directory(data.accounts).resolve(command.id);
      const account = data.accounts.find(row => row.id === original && row.transport === 'gemini-webapi');
      if (!account) fail('找不到这个直连账号，请用 gmax accounts 查看原 ID。');
      if (!validName(command.name)) fail('请使用含汉字的本机名，最多 32 字，可搭配英文字母、数字、下划线和非开头的短横线。');
      account.displayName = command.name;
      assertUnique(data.accounts);
      save(filename, source, data);
      return;
    }
    if (command.action === 'migrate') {
      let changed = 0;
      for (const account of data.accounts) {
        if (account.transport !== 'gemini-webapi' || account.automatic || !account.enabled) continue;
        const prior = effectiveVerified(account);
        // Old releases did not distinguish revoked operations from operations never tried.
        // Keep every existing choice, including gaps in a partially opened tool.
        const excluded = Object.keys(account.verified ?? {}).length ? Object.entries(directOperations).flatMap(([name, ops]) =>
          ops.filter(op => !prior[name]?.includes(op)).map(op => name + '.' + op)) : [];
        account.automatic = { binding: acceptanceBinding(account, 'direct', 'automatic'), excluded, pendingPools: [] };
        changed++;
      }
      if (changed) {
        const backup = path.join(home, 'accounts.before-login-' + Date.now() + '.json');
        fs.writeFileSync(backup, source, { flag: 'wx', mode: 0o600 });
        save(filename, source, data);
      }
      return changed;
    }
    const { action, id, browser, profile } = command;
    if (!alias.safeParse(id).success) fail('Invalid account alias.');
    const index = data.accounts.findIndex(a => a.id === id);
    let account = data.accounts[index];
    if (action === 'finish-login') {
      if (!directAlias.safeParse(id).success || (account && account.transport !== 'gemini-webapi')) fail('账号名不可用，请换一个名字。');
      const candidate = account ?? { id, transport: 'gemini-webapi', enabled: true };
      const sample = await observeDirect(home, candidate, directProvider);
      if (!account) {
        account = { ...candidate, identity: sample.identity };
        const blocked = historyReason(home, account);
        if (blocked) fail(blocked);
        account.automatic = {
          binding: acceptanceBinding(account, 'direct', 'automatic'), excluded: [],
          pendingPools: ['aimode', 'flow', 'flowmusic', 'aistudio'],
        };
        data.accounts.push(account);
        assertUnique(data.accounts);
        save(filename, source, data);
      }
      if (account.enabled) {
        const pending = account.automatic?.pendingPools ?? [];
        const before = snapshot(filename);
        const opened = command.activatePools(pending);
        if (pending.some(name => opened.includes(name))) {
          account.automatic.pendingPools = pending.filter(name => !opened.includes(name));
          save(filename, before, data);
        }
      }
      return status(account, sample, historyReason(home, account));
    }
    if (['direct-check', 'direct-add', 'direct-verify'].includes(action)) {
      if (!directAlias.safeParse(id).success) fail('Invalid SDK account alias.');
      if (account && (action === 'direct-add' || account.transport !== 'gemini-webapi')) fail('Account alias already exists.');
      const candidate = account ?? { id, transport: 'gemini-webapi', enabled: false, verified: {}, acceptance: {} };
      const sample = await observeDirect(home, candidate, directProvider);
      const bound = { ...candidate, identity: sample.identity };
      const blocked = historyReason(home, bound);
      if (action === 'direct-verify') {
        if (blocked) fail(blocked);
        if (typeof directProvider?.verifyTwoTurns !== 'function' || typeof confirm !== 'function') {
          fail('Local interactive verification required.');
        }
        try {
          return { record: await directProvider.verifyTwoTurns(bound, confirm, verificationProgress) };
        } catch (error) {
          fail(directProbeReason(error, id));
        }
      }
      if (action === 'direct-add') {
        if (blocked) fail(blocked);
        data.accounts.push(bound);
        assertUnique(data.accounts);
        save(filename, source, data);
      }
      return { ...status(bound, sample, blocked), registered: Boolean(account || action === 'direct-add') };
    }
    if (action === 'add') {
      if (account) fail('Account alias already exists.');
      account = { id, browser, ...(profile !== undefined && { profile }), enabled: false, verified: {}, acceptance: {} };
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
    if (['check', 'accept'].includes(action) && account.transport && account.transport !== 'browser' && account.transport !== 'gemini-webapi') fail('Supported account required.');
    const observeBound = () => account.transport === 'gemini-webapi'
      ? observeDirect(home, account, directProvider)
      : observe(account, open, inspect, (a, s, signal) => diagnoseOperations(a, s, signal, probeModes));
    if (action === 'check') {
      const sample = await observeBound();
      if (snapshot(filename) !== source) fail('Account configuration changed concurrently. Retry after checking it.');
      return status(account, sample, historyReason(home, account));
    }
    if (['accept', 'revoke'].includes(action)) {
      const { name, operation, record } = command;
      if (!definitions.some(d => d.name === name && d.operations.includes(operation))) fail('Unknown tool operation.');
      const key = name + '.' + operation;
      if (action === 'accept') {
        if (!record || !/^[a-zA-Z0-9._-]{1,128}$/.test(record)) fail('Supply a non-secret independent acceptance record reference.');
        const blocked = historyReason(home, account);
        const sample = await observeBound();
        const row = status(account, sample, blocked).operations?.find(op => op.name === name && op.operation === operation);
        if (!row?.eligible) fail('Operation lacks current eligibility or implementation; diagnosis only.');
        if (!await confirm?.({ id, name, operation, record })) fail('Local acceptance registration cancelled.');
        // Recheck after the human has reviewed the independent record.
        const latest = await observeBound();
        if (!status(account, latest, historyReason(home, account)).operations?.find(op =>
          op.name === name && op.operation === operation)?.eligible) fail('Eligibility changed; registration cancelled.');
        account.acceptance ??= {};
        account.verified ??= {};
        account.verified[name] = [...new Set([...(account.verified[name] ?? []), operation])];
        account.acceptance[key] = { binding: acceptanceBinding(account, name, operation), record, confirmedAt: new Date().toISOString() };
      } else {
        if (account.verified?.[name]) account.verified[name] = account.verified[name].filter(op => op !== operation);
        if (account.acceptance) delete account.acceptance[key];
      }
      if (account.automatic) {
        const excluded = new Set(account.automatic.excluded);
        if (action === 'revoke') excluded.add(key);
        else excluded.delete(key);
        account.automatic.excluded = [...excluded];
      }
      save(filename, source, data);
      return { id, name, operation, acceptance: action === 'accept' ? 'user-registered' : 'revoked' };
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
