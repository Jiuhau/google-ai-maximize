import { inspectYork, LocalError } from './local/york.js';
import { usageObservation } from './local/usage.js';

// readUsage is an optional trusted in-process reader. Never take it, a path,
// a quota value or an assertion of eligibility from the local HTTP service.
export function createLocalProvider(home, { readUsage } = {}) {
  const lifetime = new AbortController();
  const active = new Set();

  function run(signal, work) {
    const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
    const task = Promise.resolve().then(async () => {
      stop.throwIfAborted();
      return work(stop);
    }).catch(error => {
      if (!stop.aborted && error instanceof LocalError) throw error;
      throw new LocalError(stop.aborted ? 'Local Gemini inspection stopped.' : 'Local Gemini inspection failed.');
    });
    active.add(task);
    return task.finally(() => active.delete(task));
  }

  async function inspect(account, signal) {
    const { identity, id } = account ?? {};
    const catalog = await inspectYork(account, signal);
    const observation = readUsage && await usageObservation(readUsage, id, identity, signal);
    signal.throwIfAborted();
    // A separate account observation never authenticates the backend's *chosen*
    // account. Keep it out of the gateway's eligibility fields, even if fresh.
    return {
      identity: null, windows: [], paidFallbackDisabled: null, capabilities: {},
      diagnostics: {
        ...catalog, ...(observation && { observation }),
        missing: ['executionIdentity', 'appsQuotaBinding', 'paidFallbackControl',
          'nativeConversationAndTurn', 'groundedCitations'],
      },
    };
  }

  function probe(account, { signal } = {}) {
    return run(signal, stop => inspect(account, stop));
  }

  function execute(account, name, input, { signal } = {}) {
    return run(signal, async stop => {
      const verified = account?.verified?.[name];
      if (typeof name !== 'string' || !name.startsWith('gemini.') || typeof input?.operation !== 'string'
          || !Array.isArray(verified) || !verified.includes(input.operation)
          || (input?.accountId !== undefined && input.accountId !== account.id)) {
        throw new LocalError('Local Gemini operation not verified for this account.', 403);
      }
      // Recheck even on a direct call. The pinned gateway cannot select and
      // attest a particular Apps account; no prompt or task data may cross it.
      const { diagnostics } = await inspect(account, stop);
      if (name === 'gemini.search' && !diagnostics.searchAdvertised) {
        throw new LocalError('Local Gemini search tool unavailable.', 403);
      }
      if (input.model !== undefined && !diagnostics.models.includes(input.model)) {
        throw new LocalError('Local Gemini model unavailable.', 403);
      }
      throw new LocalError('Local service cannot verify the sending account, Apps quota and billing controls.', 403);
    });
  }

  async function close() {
    lifetime.abort();
    await Promise.allSettled([...active]);
  }
  return { probe, execute, close };
}
