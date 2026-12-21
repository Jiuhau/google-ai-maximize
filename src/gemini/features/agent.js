import { readPage } from '../browser/dom.js';
import { BrowserError, chatId } from '../browser/session.js';
import { boundId, homePath, validate } from './automation-common.js';

// Offline implementation candidate; actual capability probing must keep it hidden until verified.
export const operations = Object.freeze(['status']);

// Google documents status icons next to Tasks threads under All in the sidebar.
// Accept only an exposed, unambiguous accessibility label on the same native
// link. No internal data attributes or assumed task/run IDs.
export function taskSidebar({ all, onTarget, options }) {
  const links = all('nav a[href],aside a[href],[role=navigation] a[href]').filter(link =>
    !link.closest('model-response,user-query,message-content') &&
    link.href === location.origin + options.home + '/' + options.externalId);
  if (links.length !== 1 || !onTarget()) return { error: 'stale' };
  const labels = ['Ready', 'Needs attention', 'In progress'];
  const indicators = all('img,[role=img]', links[0]).flatMap(element =>
    [element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('alt')]
      .filter(label => labels.includes(label)));
  const states = [...new Set(indicators)];
  if (states.length !== 1) return { error: 'unsafe' };
  return { nativeStatus: states[0] };
}

// Trusted local management entry: the operator selects an existing Task thread
// in Gemini and supplies its opaque app-thread ID. This function checks the
// selected account's own sidebar before the caller persists a local mapping.
// It never accepts a URL, runs a task or fabricates an execution ID.
export async function inspectTaskBinding(ctx, nativeThreadId) {
  validate(ctx, 'gemini.agent', operations);
  if (ctx.input.accountId !== ctx.account.id || !chatId(nativeThreadId)) {
    throw new BrowserError('Explicit account and native task thread ID required.', 400);
  }
  const path = homePath(ctx.account);
  const { nativeStatus } = await readPage(ctx.page, taskSidebar, ctx.signal, {
    path, home: path, identity: ctx.account.identity,
    externalId: nativeThreadId,
  });
  validate(ctx, 'gemini.agent', operations);
  if (!['Ready', 'Needs attention', 'In progress'].includes(nativeStatus)) {
    throw new BrowserError('Native Tasks indicator unavailable.', 409);
  }
  return {
    accountId: ctx.account.id,
    externalId: nativeThreadId,
    externalRunId: null,
    objectKind: 'taskThread',
    agentState: nativeStatus === 'In progress' ? 'running' : 'unknown',
    nativeStatus,
    steps: [],
    stepsState: 'unknown',
    artifacts: [],
  };
}

export async function execute(ctx) {
  validate(ctx, 'gemini.agent', operations);
  const externalId = boundId(ctx.input);
  const record = await inspectTaskBinding({
    ...ctx, input: { ...ctx.input, accountId: ctx.account.id },
  }, externalId);
  return { ...record, agentId: ctx.input.agentId };
}
