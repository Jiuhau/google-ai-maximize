import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export class BrowserError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.statusCode = statusCode;
  }
}

function permissionMessage(phase, action) {
  const valid = phase === 'session' ? ['start', 'stop'].includes(action)
    : phase === 'open-page' ? action === 'create'
      : ['read', 'probe', 'compose', 'check-submit', 'submit', 'conversation-path', 'reply', 'recover-reply'].includes(phase)
        && ['observe', 'sync', 'evaluate'].includes(action);
  return valid ? `BrowserSkill permission_denied during ${phase} (${action}).` : undefined;
}

export class BrowserPermissionError extends BrowserError {
  constructor(phase, action) {
    super(permissionMessage(phase, action) ?? 'BrowserSkill permission_denied.', 403);
    this.code = 'permission_denied';
    if (permissionMessage(phase, action)) {
      this.phase = phase;
      this.action = action;
    }
  }
}

export class BrowserStageError extends BrowserError {
  constructor(phase, action, statusCode = 503) {
    const diagnostic = permissionMessage(phase, action)?.replace('permission_denied', 'operation failed');
    super(diagnostic ?? 'BrowserSkill operation failed.', statusCode);
    if (diagnostic) {
      this.phase = phase;
      this.action = action;
    }
  }
}

export function permissionDiagnostic(error) {
  if (error instanceof BrowserPermissionError && error.code === 'permission_denied') {
    return permissionMessage(error.phase, error.action) ?? 'BrowserSkill permission_denied.';
  }
  if (error instanceof BrowserStageError) {
    return permissionMessage(error.phase, error.action)?.replace('permission_denied', 'operation failed');
  }
}

export function checkTarget({ browser, profile }) {
  if (typeof browser !== 'string' || !browser.trim() || browser.length > 256
      || /[\x00-\x1f]/u.test(browser)
      || (profile !== undefined && (typeof profile !== 'string' || !/^(0|[1-9]\d*)$/.test(profile)))) {
    throw new BrowserError('Specify a unique browser and an optional numeric Google profile.', 400);
  }
}

export function chatId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function route(account, page, id) {
  checkTarget(account);
  if (!['usage', 'app'].includes(page) || (id !== undefined && (page !== 'app' || !chatId(id)))) {
    throw new BrowserError('Invalid Gemini destination.', 400);
  }
  const prefix = account.profile === undefined ? '' : '/u/' + account.profile;
  return prefix + '/' + page + (id === undefined ? '' : '/' + id);
}

// Only the opaque scope and static command are passed outside stdio. In particular
// neither prompts nor observations belong on a command line or in a caller error.
export async function openSession(account, signal) {
  checkTarget(account);
  const scope = 'gam-' + randomUUID();
  const client = new Client({ name: 'gam', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: 'bsk', args: ['mcp'], stderr: 'ignore', maxBufferSize: 2 ** 21,
    env: { BSK_SCOPE: scope, BSK_AUTO_START: '0' },
  });
  let session;
  let started = false;
  let closing;

  async function call(tool, action, params, signal, phase = 'session') {
    const args = { action, ...(tool === 'tabs' ? { caller_scope: scope } : { scope }),
      ...(session && { session }), ...params };
    try {
      signal?.throwIfAborted();
      const result = await client.callTool({ name: 'bsk_' + tool, arguments: args },
        undefined, { signal, timeout: action === 'stop' ? 2500 : 9000 });
      const data = JSON.parse(result.content[0].text);
      if (data?.code === 'permission_denied') throw new BrowserPermissionError(phase, action);
      const effect = data?.data?.effect_state ?? data?.effect_state;
      if (!result.isError && data && typeof data === 'object' && data.ok !== false &&
          effect !== 'unknown') return data;
      if (['observe', 'sync'].includes(action) && effect !== 'unknown' &&
          (data?.code === 'cooperation_sync_required' ||
            /No observable document|still finishing|document (?:was )?replaced|observation changed/i.test(data?.message))) {
        return null;
      }
    } catch (error) {
      if (error instanceof BrowserError) throw error;
      // Never propagate raw browser errors.
    }
    throw new BrowserStageError(phase, action);
  }

  async function stop() {
    try {
      if (started) await call('session', 'stop', {});
    } finally {
      await client.close();
    }
  }

  function close() {
    return closing ??= stop();
  }

  async function page(path, signal) {
    if (!/^\/(?:u\/\d+\/)?(?:usage|app(?:\/[a-zA-Z0-9_-]{1,128})?)$/.test(path)) {
      throw new BrowserError('Invalid Gemini path.', 400);
    }
    const { createTransfer } = await import('./transfer.js');
    const { tab_id } = await call('tabs', 'create',
      { active: false, url: 'https://gemini.google.com' + path }, signal, 'open-page');
    if (!Number.isSafeInteger(tab_id) || tab_id < 1) throw new BrowserError('Missing background tab.');
    async function evaluate(expression, signal, beforeDispatch, phase = 'read') {
      // A retry is allowed only before any evaluate request was sent.
      let lastAction = 'observe';
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await delay(350, null, { signal });
        lastAction = 'observe';
        const seen = await call('inspect', 'observe', { tab_id, max_depth: 1, max_tokens: 100 }, signal, phase);
        if (!seen) continue;
        lastAction = 'sync';
        const sync = await call('session', 'sync', { tab_id, max_tokens: 100 }, signal, phase);
        if (!sync) continue;
        if (sync.tab_id !== tab_id || !sync.context_id || !sync.observation_id) break;
        signal.throwIfAborted();
        beforeDispatch?.();
        lastAction = 'evaluate';
        const result = await call('interact', 'evaluate', {
          context: sync.context_id, observation: sync.observation_id, sync_after: false,
          tab_id, params: { expression, await_promise: true, timeout_ms: 6500 },
        }, signal, phase);
        if (result.ok !== true || result.tab_id !== tab_id) break;
        return result.value;
      }
      throw new BrowserStageError(phase, lastAction);
    }
    return { path, evaluate, ...createTransfer({ scope, session, tabId: tab_id, client, call }) };
  }

  try {
    signal.throwIfAborted();
    await client.connect(transport, { signal, timeout: 4000 });
    started = true;
    const result = await call('session', 'start', { browser: account.browser, focus: false }, signal);
    if (!result.session_id || !result.agent_window_id) throw new BrowserError('Missing isolated browser session.');
    session = result.session_id;
    return { page, close };
  } catch (error) {
    await close().catch(() => {});
    if (error instanceof BrowserError) throw error;
    throw new BrowserError('Start BrowserSkill and connect the selected browser first.');
  }
}
