import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, openSession, permissionDiagnostic, route } from './browser/session.js';
import { createReceipt } from './browser/receipt.js';
import { readUsage } from './browser/usage.js';
import { readMode, sendChat, validateChat } from './browser/chat.js';

function safe(error) {
  return error instanceof BrowserError ? error : new BrowserError('Gemini browser operation interrupted or timed out.');
}

// A diagnostic read is also used before an account has a local identity binding.
export async function inspectAccount(account, session, signal) {
  const usage = await session.page(route(account, 'usage'), signal);
  const app = await session.page(route(account, 'app'), signal);
  await delay(2700, null, { signal });
  const sample = await readUsage(usage, signal, account.identity);
  const { model } = await readMode(app, signal, sample.identity);
  return { ...sample, app, model };
}

export function eligibility(sample) {
  const { identity, windows, model, billingState, checkedAt } = sample;
  const paidFallbackDisabled = billingState === 'enabled' ? false
    : ['disabled', 'zero-no-recharge'].includes(billingState) ? true : null;
  const deadline = Math.min(checkedAt + 15000, ...windows.filter(w => w.resetAt).map(w => Date.parse(w.resetAt)));
  if (!(deadline > Date.now())) throw new BrowserError('Gemini usage snapshot expired.');
  const ready = paidFallbackDisabled === true && windows.length === 2
    && ['5h', 'week'].every(kind => windows.some(w => w.kind === kind && Number.isFinite(w.remainingPercent)
      && w.remainingPercent > 0 && w.remainingPercent <= 100));
  const capabilities = ready ? { 'gemini.chat': ['new', 'continue'] } : {};
  return { report: { identity, windows, model, paidFallbackDisabled, capabilities, checkedAt, expiresAt: deadline }, deadline };
}

export function createProvider(home) {
  return browserProvider(openSession, inspectAccount, home);
}

export function browserProvider(open, inspect, home) {
  const lifetime = new AbortController();
  const idle = new Map();
  const active = new Set();
  const submitting = new Set();
  const uncertain = new Set();
  const key = a => JSON.stringify([a.id, a.browser, a.profile, a.identity]);

  function run(callback) {
    const task = callback().catch(e => { throw safe(e); });
    active.add(task);
    return task.finally(() => active.delete(task));
  }

  function take(account) {
    const id = key(account);
    const entry = idle.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      idle.delete(id);
    }
    return entry;
  }

  async function refresh(account, signal) {
    if (!/^[0-9a-f]{64}$/.test(account.identity) || account.enabled !== true) {
      throw new BrowserError('Bind and enable the Gemini account first.', 403);
    }
    if (uncertain.has(account.identity)) throw new BrowserError('Reconcile the previous submission first.', 409);
    const session = await open(account, signal);
    try {
      const sample = await inspect(account, session, signal);
      return { ...eligibility(sample), session, app: sample.app };
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  }

  function probe(account, { signal } = {}) {
    return run(async () => {
      const check = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20000), ...(signal ? [signal] : [])]);
      await take(account)?.session.close();
      const entry = await refresh(account, check);
      try {
        check.throwIfAborted();
        const operations = entry.report.capabilities['gemini.chat'] ?? [];
        // A probe always refreshes quota. Only an immediate execution may
        // consume this background tab, once, within the short preflight window.
        if (operations.some(op => account.verified?.['gemini.chat']?.includes(op)) && !idle.has(key(account))) {
          const id = key(account);
          entry.timer = setTimeout(() => {
            idle.delete(id);
            entry.session.close().catch(() => {});
          }, entry.deadline - Date.now()).unref();
          idle.set(id, entry);
        }
        return structuredClone(entry.report);
      } finally {
        if (!entry.timer) await entry.session.close();
      }
    });
  }

  function execute(account, name, input, { signal, beforeSend, taskId } = {}) {
    return run(async () => {
      validateChat(account, name, input);
      const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
      stop.throwIfAborted();
      const id = account.identity;
      if (submitting.has(id) || uncertain.has(id)) throw new BrowserError('Account busy or pending reconciliation.', 409);
      const receipt = createReceipt(home, taskId);
      submitting.add(id);
      let entry = take(account);
      let attempted = false;
      try {
        if (entry && entry.deadline <= Date.now()) {
          await entry.session.close();
          entry = undefined;
        }
        entry ??= await refresh(account, AbortSignal.any([stop, AbortSignal.timeout(20000)]));
        const { session, app, report, deadline } = entry;
        if (!report.paidFallbackDisabled || report.identity !== id || !report.capabilities[name]?.includes(input.operation)) {
          throw new BrowserError('Insufficient quota or extra usage safety not confirmed.', 403);
        }
        return await sendChat(session, app, account, input, report.model, deadline, stop, () => {
          receipt.begin(input.externalConversationId);
          attempted = true;
        }, beforeSend, receipt.bind);
      } catch (error) {
        if (!attempted || error?.preSubmit) throw error;
        uncertain.add(id);
        const diagnostic = permissionDiagnostic(error);
        if (diagnostic) {
          error.message = 'Gemini submission state unknown. ' + diagnostic + ' Check Apps before retrying.';
          throw Object.assign(error, { statusCode: 409, remoteState: 'unknown', retryable: false });
        }
        throw Object.assign(new BrowserError('Gemini submission state unknown. Check Apps before retrying.', 409),
          { remoteState: 'unknown', retryable: false });
      } finally {
        submitting.delete(id);
        await entry?.session.close().catch(() => {});
      }
    }).catch(error => {
      error.remoteState ??= 'notStarted';
      throw error;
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
