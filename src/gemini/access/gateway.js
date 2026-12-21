import { accountReader, assess, implemented, unavailable } from './accounts.js';
import { conversations, failure } from './conversations.js';
import { permissionDiagnostic } from '../browser/session.js';

const displayBudget = 150;

// Reasons are constructed here or by assess(), which emits only fixed strings.
function probePermissionReason(status) {
  return status?.reason?.startsWith('BrowserSkill permission_denied') ? status.reason : undefined;
}

export function createAccess(home, provider, definitions) {
  const read = accountReader(home, definitions);
  const history = conversations(home);
  const shutdown = new AbortController();
  const tails = new Map();
  let cache = new WeakMap();
  let closing;

  function invalidate() {
    // In-flight probes still settle on their original entries, outside the new cache.
    cache = new WeakMap();
  }

  function checkOpen(signal) {
    if (shutdown.signal.aborted || signal?.aborted) throw failure(503, 'Gemini operation stopped');
  }

  // The server holds the exclusive home lock. Serialize both probes and submissions
  // by local account ID even if a new config was loaded while a call was running.
  function enqueue(account, work) {
    const id = account.id;
    const next = (tails.get(id) ?? Promise.resolve()).then(work);
    function release() {
      if (tails.get(id) === tail) tails.delete(id);
    }
    const tail = next.then(release, release);
    tails.set(id, tail);
    return next;
  }

  function disabled(account) {
    if (!account.enabled) return 'Disabled';
    if (![...implemented].some(([name, ops]) => ops.some(op => account.verified[name]?.includes(op)))) {
      return 'No verified operation implemented';
    }
  }

  function checkCurrent(account, signal) {
    checkOpen(signal);
    if (!read().accounts.includes(account)) throw failure(503, 'Account configuration changed');
  }

  async function inspect(account, signal) {
    checkCurrent(account, signal);
    const reason = disabled(account) ?? history.blocked(account);
    if (reason) return unavailable(account, reason);
    try {
      const result = await provider.probe(structuredClone(account), { signal });
      return assess(account, result);
    } catch (error) {
      return unavailable(account, permissionDiagnostic(error) ?? 'Account probe failed');
    }
  }

  function probe(account, fresh) {
    const entry = cache.get(account);
    if (entry?.pending) return entry.pending;
    if (!fresh && entry?.until > Date.now()) return Promise.resolve(entry.status);

    const next = {};
    next.pending = enqueue(account, async () => {
      const status = await inspect(account, shutdown.signal);
      checkCurrent(account);
      next.status = status;
      next.until = status.expiresAt ? Date.parse(status.expiresAt) : Date.now() + 5000;
      return status;
    }).finally(() => { delete next.pending; });
    cache.set(account, next);
    return next.pending;
  }

  async function listing() {
    checkOpen();
    const config = read();
    const accounts = config.accounts.map(account => unavailable(account, 'Probe pending'));
    const ready = Promise.all(config.accounts.map(async (account, index) => {
      try {
        const reason = disabled(account);
        if (reason) {
          accounts[index] = unavailable(account, reason);
          return;
        }
        const status = await probe(account, false);
        if (cache.get(account)?.status === status) accounts[index] = status;
      } catch {
        accounts[index] = unavailable(account, 'Account unavailable');
      }
    }));
    // One budget for the entire listing. Slow probes remain shared by later requests.
    let timer;
    await Promise.race([ready, new Promise(resolve => { timer = setTimeout(resolve, displayBudget); })]);
    clearTimeout(timer);
    checkOpen();
    const visible = config.accounts.length && config !== read() ? [] : accounts.map((status, index) => {
      const account = config.accounts[index];
      if (status.expiresAt && (Date.parse(status.expiresAt) <= Date.now()
          || cache.get(account)?.status !== status)) return unavailable(account, 'Refresh required');
      return structuredClone(status);
    });
    const tools = definitions.map(({ name: id, operations }) => {
      const available = operations.filter(op => visible.some(a => a.supportedOperations[id]?.includes(op)));
      if (available.length) return { id, available: true, operations: available };
      const reason = !implemented.has(id) ? 'Not implemented'
        : config.reason ?? (visible.length ? 'No eligible account' : 'No accounts available');
      return { id, available: false, operations: [], reason };
    });
    const probePending = config.accounts.some(account => cache.get(account)?.pending);
    return { accounts: visible, tools, probePending };
  }

  async function describe() {
    const { accounts, tools } = await listing();
    return { accounts, tools };
  }

  function allowed(status, name, input) {
    return status.supportedOperations[name]?.includes(input.operation)
      && (input.model === undefined || status.model === input.model)
      && Date.parse(status.expiresAt) > Date.now();
  }

  function validate(name, input) {
    if (!implemented.get(name)?.includes(input?.operation)) throw failure(404, 'Operation unavailable');
    const parsed = tools.find(tool => tool.name === name)?.inputSchema.safeParse(input);
    if (!parsed?.success) throw failure(400, 'Invalid Gemini input');
    return parsed.data;
  }

  async function prepare(name, raw) {
    checkOpen();
    const input = validate(name, raw);
    const target = history.lookup(input)?.accountId ?? input.accountId;
    let diagnostic;
    for (const account of read().accounts) {
      if (target !== undefined && target !== account.id) continue;
      if (!account.verified[name]?.includes(input.operation) || disabled(account)) continue;
      const status = await probe(account, true);
      checkCurrent(account);
      if (!allowed(status, name, input)) {
        diagnostic ??= probePermissionReason(status);
        continue;
      }
      history.lookup(input);
      history.bind(account);
      return { accountId: account.id };
    }
    throw failure(503, diagnostic ?? 'No eligible Gemini account');
  }

  // Discovery can hide a tool before prepare() runs. Reuse its safe, current
  // probe reason without initiating another browser operation.
  function admissionDiagnostic(name, input) {
    let target;
    try { target = history.lookup(input)?.accountId ?? input.accountId; } catch { return; }
    for (const account of read().accounts) {
      if ((target !== undefined && target !== account.id) || disabled(account)
          || !account.verified[name]?.includes(input.operation)) continue;
      const entry = cache.get(account);
      if (entry?.until > Date.now()) {
        const diagnostic = probePermissionReason(entry.status);
        if (diagnostic) return diagnostic;
      }
    }
  }

  async function execute(name, raw, { signal, accountId, writeArtifact, taskId, assertEnabled }) {
    checkOpen(signal);
    const input = validate(name, raw);
    const account = read().accounts.find(a => a.id === accountId);
    if (!account || (input.accountId !== undefined && input.accountId !== accountId)
        || !account.verified[name]?.includes(input.operation) || disabled(account)) {
      throw failure(503, 'Bound Gemini account unavailable');
    }
    const combined = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    cache.delete(account);
    return enqueue(account, async () => {
      checkCurrent(account, combined);
      const previous = history.lookup(input, account.id);
      const status = await inspect(account, combined);
      checkCurrent(account, combined);
      if (!allowed(status, name, input)) throw failure(503, probePermissionReason(status) ?? 'Gemini eligibility changed');
      if (previous) input.externalConversationId = previous.externalId;
      assertEnabled?.();
      history.bind(account);
      history.begin(account, taskId);
      // The provider may spend time preparing a request. Recheck synchronously
      // immediately before sending, without treating our own pending row as a block.
      function beforeSend() {
        checkCurrent(account, combined);
        assertEnabled?.();
      }
      let response;
      try {
        response = await provider.execute(structuredClone(account), name, input,
          { signal: combined, writeArtifact, taskId, beforeSend });
      } catch (error) {
        const diagnostic = permissionDiagnostic(error);
        if (error?.remoteState === 'notStarted') {
          history.clear(account);
          throw failure(503, diagnostic ? 'Gemini submission did not start. ' + diagnostic : 'Gemini submission did not start');
        }
        throw failure(503, diagnostic ? 'Gemini submission needs reconciliation. ' + diagnostic
          : 'Gemini submission needs reconciliation', 'unknown');
      }
      try {
        return history.finish(account, previous, status.model, response);
      } catch {
        throw failure(503, 'Unconfirmed Gemini result requires reconciliation', 'unknown');
      }
    });
  }

  function moduleFor({ name, group, description, schemaFor }, operations) {
    return {
      name, pool: 'gemini', group, description, inputSchema: schemaFor(operations),
      execute: (input, context) => execute(name, input, context),
    };
  }

  const tools = definitions.map(def => moduleFor(def, def.operations));

  async function availableTools() {
    const { tools: states, probePending } = await listing();
    const available = states.flatMap((tool, i) => tool.available ? [moduleFor(definitions[i], tool.operations)] : []);
    if (probePending) Object.defineProperty(available, 'probePending', { value: true });
    return available;
  }

  function close() {
    if (!closing) {
      shutdown.abort();
      closing = Promise.all(tails.values()).then(async () => {
        history.close();
        await provider.close?.();
      });
    }
    return closing;
  }

  return { tools, describe, availableTools, prepare, admissionDiagnostic, invalidate, close };
}
