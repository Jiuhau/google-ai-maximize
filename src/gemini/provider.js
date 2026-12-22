import { createDirectProvider, DirectError } from './direct.js';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, openSession, permissionDiagnostic, route } from './browser/session.js';
import { createReceipt } from './browser/receipt.js';
import { readUsage } from './browser/usage.js';
import { readMode, sendChat, validateChat } from './browser/chat.js';
import { isQuery, loadFeatures, probeNativeModes, supportsTransfer, verifiedOperations } from './features/index.js';

function safe(error) {
  return error instanceof BrowserError ? error : new BrowserError('Gemini browser operation interrupted or timed out.');
}

// A diagnostic read is also used before an account has a local identity binding.
export async function inspectUsage(account, session, signal) {
  const usage = await session.page(route(account, 'usage'), signal);
  const app = await session.page(route(account, 'app'), signal);
  await delay(2700, null, { signal });
  const sample = await readUsage(usage, signal, account.identity);
  return { sample, app };
}

export async function inspectAccount(account, session, signal) {
  const { sample, app } = await inspectUsage(account, session, signal);
  const { model } = await readMode(app, signal, sample.identity);
  return { ...sample, app, model };
}

export function eligibility(sample, capabilities = {}) {
  const { identity, windows, model, billingState, checkedAt } = sample;
  const paidFallbackDisabled = billingState === 'enabled' ? false
    : ['disabled', 'zero-no-recharge'].includes(billingState) ? true : null;
  const deadline = Math.min(checkedAt + 15000, ...windows.filter(w => w.resetAt).map(w => Date.parse(w.resetAt)));
  if (!Number.isSafeInteger(checkedAt) || checkedAt > Date.now() || !(deadline > Date.now())) {
    throw new BrowserError('Gemini usage snapshot expired.');
  }
  const ready = paidFallbackDisabled === true && windows.length === 2
    && ['5h', 'week'].every(kind => windows.some(w => w.kind === kind && Number.isFinite(w.remainingPercent)
      && w.remainingPercent > 0 && w.remainingPercent <= 100));
  return { report: { identity, windows, model, paidFallbackDisabled,
    capabilities: ready ? capabilities : {}, checkedAt, expiresAt: deadline }, deadline, ready };
}

function configured(account) {
  if (!account?.id?.trim() || !account.identity?.trim() || account.enabled !== true
      || !Object.keys(account.verified ?? {}).some(name => verifiedOperations(account, name).length)) {
    throw new BrowserError('Bind, verify and enable the Gemini account first.', 403);
  }
}

function authorize(account, name, input, confirmed) {
  configured(account);
  const op = input?.operation;
  if (!verifiedOperations(account, name).includes(op) || (input.accountId !== undefined && input.accountId !== account.id)
      || Object.hasOwn(input, 'confirmed') || (!isQuery(name, op) && !input.requestId?.trim())) {
    throw new BrowserError('Gemini operation not verified for this account.', 403);
  }
  const needsApproval = (name === 'gemini.research' && (op === 'confirmPlan' || input.startMode === 'auto'))
    || (name === 'gemini.agent' && ['start', 'confirmAction', 'provideInput'].includes(op))
    || (name === 'gemini.schedule' && ['create', 'update', 'pause', 'resume', 'delete'].includes(op));
  if (needsApproval && confirmed !== true) {
    throw new BrowserError('Trusted Gemini authorization required.', 403);
  }
}

function notStarted(error, account) {
  if (account?.transport === 'local' && !(error instanceof BrowserError)) {
    error = new BrowserError('Local Gemini eligibility or execution unavailable.', error?.statusCode === 403 ? 403 : 503);
  }
  return Object.assign(safe(error), { remoteState: 'notStarted' });
}

function unknown(error) {
  const diagnostic = permissionDiagnostic(error);
  const failure = diagnostic ? error : new BrowserError('');
  failure.message = 'Gemini submission state unknown. ' + (diagnostic ? diagnostic + ' ' : '') + 'Check Apps before retrying.';
  return Object.assign(failure, { statusCode: 409, remoteState: 'unknown', retryable: false });
}

// Local is an independent provider with its own authenticated probe, deadline,
// receipts and dispatch checks. Never fall through to a different transport.
export function createProvider(home, {
  browser = browserProvider(openSession, inspectAccount, home),
  direct = createDirectProvider(home),
  loadLocal = async () => (await import('./local.js')).createLocalProvider(home),
} = {}) {
  let local;
  let closing;

  async function select(account) {
    if (closing) throw new BrowserError('Gemini provider closed.');
    configured(account);
    if (account.transport === 'gemini-webapi') return direct;
    if (account.transport === 'local') {
      try {
        return await (local ??= loadLocal());
      } catch {
        throw new BrowserError('Local Gemini provider unavailable.');
      }
    }
    if (account.transport !== undefined && account.transport !== 'browser') {
      throw new BrowserError('Unsupported Gemini transport.', 403);
    }
    return browser;
  }

  async function probe(account, options) {
    try {
      const adapter = await select(account);
      if (closing) throw new BrowserError('Gemini provider closed.');
      const report = await adapter.probe(account, options);
      if (account.transport === 'local' && report.identity === null) {
        return { ...report, capabilities: {}, paidFallbackDisabled: null };
      }
      if (report.identity !== account.identity) throw new BrowserError('Gemini account identity mismatch.', 403);
      const capabilities = {};
      for (const [name, ops] of Object.entries(report.capabilities ?? {})) {
        if (!Array.isArray(ops)) continue;
        const allowed = verifiedOperations(account, name).filter(op => ops.includes(op));
        if (allowed.length) capabilities[name] = allowed;
      }
      return { ...report, capabilities };
    } catch (error) {
      throw notStarted(error, account);
    }
  }

  async function execute(account, name, input, options = {}) {
    let delegated = false;
    try {
      authorize(account, name, input, options.confirmed);
      const adapter = await select(account);
      options.signal?.throwIfAborted();
      if (closing) throw new BrowserError('Gemini provider closed.');
      delegated = true;
      return await adapter.execute(account, name, input, options);
    } catch (error) {
      if (!delegated || error?.remoteState === 'notStarted' || isQuery(name, input?.operation)) throw notStarted(error, account);
      if (account.transport === 'gemini-webapi' && error instanceof DirectError) throw error;
      throw unknown(error);
    }
  }

  function close() {
    return closing ??= Promise.allSettled([browser, local, direct].map(async pending => (await pending)?.close()));
  }
  return { probe, execute, close };
}

function timeout(lifetime, signal, ms) {
  return AbortSignal.any([lifetime, AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
}

// Release a task even if a feature is still waiting for a disconnected peer.
// Subsequent dispatches and artifact writes also check the same signal.
async function bounded(signal, callback) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(new BrowserError('Gemini operation interrupted or timed out.'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([stopped.promise, Promise.resolve().then(callback)]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function checkFresh(entry, signal) {
  signal.throwIfAborted();
  if (Date.now() >= entry.deadline) throw new BrowserError('Gemini preflight expired.', 409);
}

function accountKey(a) {
  return JSON.stringify([a.id, a.transport, a.browser, a.profile, a.identity]);
}

function dispatchContext(entry, account, name, input, options, signal, receipt) {
  const { session, app: page, report, deadline } = entry;
  const { taskId, beforeSend: check, beforePrepare: prepareCheck = check, writeArtifact, readAsset, confirmed } = options;
  const { operation } = input;
  const query = isQuery(name, operation);
  // These operations save a verified, existing report/download locally.
  const localExport = input.operation === 'export' && (name === 'gemini.research' || name === 'gemini.slides');
  let attempted = false;
  let authorized = false;
  let conversation = input.externalConversationId;
  const writes = new Map();

  function current() {
    checkFresh(entry, signal);
    authorize(account, name, input, confirmed);
    if (accountKey(account) !== entry.binding || account.identity !== report.identity
        || operation !== input.operation || !report.capabilities[name]?.includes(operation)
        || (input.model !== undefined && input.model !== report.model)) {
      throw new BrowserError('Gemini model or eligibility changed.', 403);
    }
  }

  function checkAuthorization(callback) {
    current();
    if (name !== 'gemini.chat' && !query && typeof callback !== 'function') {
      throw new BrowserError('Missing Gemini authorization check.', 403);
    }
    const allowed = callback?.();
    if (allowed === false || allowed?.then) {
      if (allowed?.then) Promise.resolve(allowed).catch(() => {});
      throw new BrowserError('Gemini authorization changed.', 403);
    }
    current();
    return true;
  }

  function beforePrepare() {
    // Preparation cannot grant a submission or carry a previous grant across.
    authorized = false;
    return checkAuthorization(prepareCheck);
  }

  function beforeSend() {
    authorized = false;
    current();
    if (attempted) throw new BrowserError('Duplicate Gemini submission.', 409);
    checkAuthorization(check);
    authorized = true;
    queueMicrotask(() => { authorized = false; });
    return true;
  }

  function markAttempt() {
    current();
    if (query || localExport || !authorized || attempted) throw new BrowserError('Invalid Gemini dispatch.', 409);
    authorized = false;
    receipt.begin(conversation, name === 'gemini.chat' ? report.model : undefined);
    attempted = true;
  }

  function onConversation(id) {
    signal.throwIfAborted();
    if (!attempted || (conversation !== undefined && conversation !== id)) {
      throw new BrowserError('Unexpected Gemini conversation.', 409);
    }
    if (conversation === undefined) receipt.bind(id);
    conversation = id;
  }

  const ctx = {
    account, name, input, signal, taskId, session, page, model: report.model, deadline,
    beforePrepare, beforeSend, markAttempt, onConversation, confirmed: confirmed === true,
    readAsset: readAsset && (async ref => {
      signal.throwIfAborted();
      const asset = await readAsset(ref);
      signal.throwIfAborted();
      return asset;
    }),
    writeArtifact: writeArtifact && ((filename, bytes) => {
      signal.throwIfAborted();
      if (localExport || query) beforePrepare();
      const path = writeArtifact(filename, bytes);
      if (typeof path !== 'string' || !isAbsolute(path) || writes.has(path)) {
        throw new BrowserError('Invalid Gemini artifact location.');
      }
      writes.set(path, { filename, sizeBytes: Buffer.byteLength(bytes) });
      return path;
    }),
  };
  current();
  function finish(result) {
    signal.throwIfAborted();
    if (!query && !localExport && !attempted) throw new BrowserError('Missing Gemini submission receipt.');
    if (attempted && result?.externalConversationId) onConversation(result.externalConversationId);
    if (result?.externalConversationId && conversation && result.externalConversationId !== conversation) {
      throw new BrowserError('Unexpected Gemini conversation.', 409);
    }
    if (localExport && (!result?.artifacts?.length || result.format !== input.format || result.versionId !== input.versionId)) {
      throw new BrowserError('Missing or mismatched native export.');
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new BrowserError('Invalid Gemini result.');
    if (result.artifacts !== undefined && !Array.isArray(result.artifacts)) {
      throw new BrowserError('Invalid Gemini artifacts.');
    }
    for (const file of result.artifacts ?? []) {
      const saved = writes.get(file.path);
      if (!saved || saved.filename !== file.filename || saved.sizeBytes !== file.sizeBytes || !file.mimeType) {
        throw new BrowserError('Unrecognized Gemini artifact.');
      }
    }
    const media = {
      'gemini.image': /^image\//, 'gemini.video': input.operation === 'gif' ? /^image\/gif$/ : /^video\//,
      'gemini.music': /^audio\//, 'gemini.podcast': /^audio\//,
    }[name];
    if (media && (!result.artifacts?.length || !result.artifacts.every(f => f.sizeBytes > 0 && media.test(f.mimeType)))) {
      throw new BrowserError('Missing native Gemini media.');
    }
    if (name === 'gemini.search' && !(result.noResults === true && result.reason?.trim())
        && (!result.text?.trim() || !result.sources?.length || !result.citations?.length)) {
      throw new BrowserError('Missing native Gemini sources or citations.');
    }
    if (name === 'gemini.research' && (!result.externalId || (input.externalId && input.externalId !== result.externalId)
        || !result.researchState)) throw new BrowserError('Missing or mismatched native Gemini research.');
    if (name === 'gemini.research' && ['plan', 'revisePlan'].includes(input.operation)
        && (!result.planId || !result.planText?.trim())) {
      throw new BrowserError('Missing native Gemini research plan.');
    }
    if (name === 'gemini.analyze' && (!result.externalConversationId || !result.turnId
        || !result.text?.trim() || result.model !== report.model)) throw new BrowserError('Incomplete Gemini analysis.');
    return result;
  }
  return { ctx, finish, attempted: () => attempted };
}

export function browserProvider(open, inspect, home, { modules, probeModes = probeNativeModes } = {}) {
  const lifetime = new AbortController();
  const idle = new Map();
  const active = new Set();
  const submitting = new Set();
  const uncertain = new Set();

  function run(callback) {
    const task = callback().catch(error => {
      if (error?.remoteState === 'unknown' && error instanceof BrowserError) throw error;
      throw notStarted(error);
    });
    active.add(task);
    return task.finally(() => active.delete(task));
  }

  function checkAccount(account) {
    configured(account);
    if (!/^[0-9a-f]{64}$/.test(account.identity)
        || (account.transport !== undefined && account.transport !== 'browser')) {
      throw new BrowserError('Invalid Gemini browser account.', 403);
    }
    if (submitting.has(account.identity) || uncertain.has(account.identity)) {
      throw new BrowserError('Account busy or pending reconciliation.', 409);
    }
  }

  function take(account) {
    const id = accountKey(account);
    const entry = idle.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      idle.delete(id);
    }
    return entry;
  }

  async function refresh(account, signal) {
    const binding = accountKey(account);
    const features = await loadFeatures(account, modules);
    const chat = verifiedOperations(account, 'gemini.chat');
    if (!chat.length && !features.size) throw new BrowserError('No verified module available.', 403);
    signal.throwIfAborted();
    const session = await open(account, signal);
    try {
      signal.throwIfAborted();
      const sample = await bounded(signal, () => inspect(account, session, signal));
      const entry = { ...eligibility(sample), session, app: sample.app, features, binding };
      const { report } = entry;
      if (binding !== accountKey(account) || report.identity !== account.identity || !report.model?.trim()) {
        throw new BrowserError('Gemini account or mode mismatch.', 403);
      }
      if (entry.ready) {
        if (chat.length) report.capabilities['gemini.chat'] = chat;
        if (features.size) {
          const visible = await bounded(signal, () => probeModes(entry.app, account, signal, report.model));
          for (const [name, feature] of features) {
            if (!Array.isArray(visible[name])) continue;
            const ops = feature.operations.filter(op => visible[name].includes(op) && supportsTransfer(entry.app, name, op));
            if (ops.length) report.capabilities[name] = ops;
          }
        }
      }
      checkFresh(entry, signal);
      return entry;
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  }

  function probe(account, { signal } = {}) {
    return run(async () => {
      checkAccount(account);
      const check = timeout(lifetime.signal, signal, 20000);
      check.throwIfAborted();
      const identity = account.identity;
      submitting.add(identity);
      let entry;
      try {
        await take(account)?.session.close();
        entry = await bounded(check, () => refresh(account, check));
        checkFresh(entry, check);
        if (Object.keys(entry.report.capabilities).length) {
          const id = accountKey(account);
          entry.timer = setTimeout(() => {
            idle.delete(id);
            entry.session.close().catch(() => {});
          }, entry.deadline - Date.now()).unref();
          idle.set(id, entry);
        }
        return structuredClone(entry.report);
      } finally {
        submitting.delete(identity);
        if (!entry?.timer) await entry?.session.close();
      }
    });
  }

  function execute(account, name, input, options = {}) {
    return run(async () => {
      checkAccount(account);
      authorize(account, name, input, options.confirmed);
      const chat = name === 'gemini.chat';
      if (chat) validateChat(account, name, input);
      const done = new AbortController();
      const stop = timeout(lifetime.signal, options.signal, 120000);
      const signal = AbortSignal.any([stop, done.signal]);
      signal.throwIfAborted();
      const id = account.identity;
      const receipt = isQuery(name, input.operation) ? undefined : createReceipt(home, options.taskId);
      submitting.add(id);
      let entry = take(account);
      let dispatch;
      try {
        if (entry && entry.deadline <= Date.now()) {
          await entry.session.close();
          entry = undefined;
        }
        if (!entry) {
          const check = timeout(lifetime.signal, signal, 20000);
          entry = await bounded(check, () => refresh(account, check));
        }
        dispatch = dispatchContext(entry, account, name, input, options, signal, receipt);
        const c = dispatch.ctx;
        const result = await bounded(signal, () => chat
          ? sendChat(c.session, c.page, account, input, c.model, c.deadline, signal,
            c.markAttempt, c.beforeSend, c.onConversation)
          : entry.features.get(name).execute(c));
        return dispatch.finish(result);
      } catch (error) {
        if (!dispatch?.attempted() || (error instanceof BrowserError && error.preSubmit)) throw notStarted(error);
        uncertain.add(id);
        throw unknown(error);
      } finally {
        done.abort();
        submitting.delete(id);
        await entry?.session.close().catch(() => {});
      }
    });
  }

  async function close() {
    lifetime.abort();
    await Promise.allSettled([...active]);
    const sessions = [...idle.values()];
    idle.clear();
    await Promise.allSettled(sessions.map(entry => {
      clearTimeout(entry.timer);
      return entry.session.close();
    }));
  }
  return { probe, execute, close };
}
