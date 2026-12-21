import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, chatId, route } from '../browser/session.js';
import { readPage } from '../browser/dom.js';
import { researchPage } from './research-page.js';

export const operations = Object.freeze(['plan', 'revisePlan', 'confirmPlan', 'status', 'get', 'cancel', 'export']);
const states = ['planning', 'awaitingConfirmation', 'researching', 'completed', 'cancelled', 'failed'];
const fail = (message, code = 409) => { throw new BrowserError(message, code); };
const fingerprint = values => 'sha256:' + createHash('sha256').update(JSON.stringify(values)).digest('hex');
const validText = value => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= 2 * 1024 * 1024;

// A local version fingerprint is bound to the actual remote object and content.
// It is never presented as a native Gemini identifier.
export function validateSnapshot(snapshot, externalConversationId, expectedId) {
  const { externalId, state, planId, planText, reportText, sources, citations } = snapshot;
  if (!chatId(externalId) || (expectedId && expectedId !== externalId) || !states.includes(state)) {
    fail('Native Deep Research identity or state unavailable.');
  }
  if (state === 'awaitingConfirmation' && (!chatId(planId) || !validText(planText))) fail('Native research plan unavailable.');
  const result = { externalId, externalConversationId, researchState: state };
  if (chatId(planId) && validText(planText)) {
    Object.assign(result, { planId, planText, versionId: fingerprint([externalConversationId, externalId, planId, planText]) });
  }
  if (state === 'completed') {
    if (!validText(reportText) || !Array.isArray(sources) || !sources.length || sources.length > 1000
        || !Array.isArray(citations) || !citations.length || citations.length > 10000) fail('Research report or citations unavailable.');
    const ids = new Set();
    for (const source of sources) {
      let url;
      try { url = new URL(source.url); } catch { fail('Invalid research source.'); }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !validText(source.title)
          || !validText(source.sourceId) || ids.has(source.sourceId) || source.url.length > 4096) fail('Invalid research source.');
      ids.add(source.sourceId);
    }
    for (const citation of citations) {
      if (!ids.has(citation.sourceId) || !validText(citation.answerSpan) || !reportText.includes(citation.answerSpan)) {
        fail('Unresolved native research citation.');
      }
    }
    if (Buffer.byteLength(JSON.stringify([sources, citations])) > 2 * 1024 * 1024) fail('Research sources exceed size limit.');
    Object.assign(result, { reportText, sources, citations, versionId: fingerprint([externalConversationId, externalId, reportText, sources, citations]) });
  }
  return result;
}

export async function execute(ctx) {
  const { account, name, input, signal, session, deadline, confirmed } = ctx;
  const op = input.operation;
  if (name !== 'gemini.research' || !operations.includes(op) || account.enabled !== true
      || !account.verified?.[name]?.includes(op) || !/^[a-f0-9]{64}$/.test(account.identity)
      || (input.accountId && input.accountId !== account.id)) fail('Research operation not verified for this account.', 403);
  if ((op === 'confirmPlan' || input.startMode === 'auto') && confirmed !== true) fail('Trusted research confirmation required.', 403);
  if (input.startMode === 'auto' || input.authorizationId || input.inputRefs?.length || input.sourceRefs?.length
      || input.language || (input.model && input.model !== ctx.model)) fail('Research option not supported by the verified native workflow.', 400);
  if (op === 'export' && input.format !== 'markdown') fail('Only local Markdown report export is supported.', 400);
  signal.throwIfAborted();
  const base = route(account, 'app');
  let id = input.externalConversationId;
  if (op === 'plan' ? id !== undefined || input.externalId !== undefined : !chatId(id) || !chatId(input.externalId)) {
    fail('Missing or unexpected research conversation or object binding.', 400);
  }
  const page = op === 'plan' ? ctx.page : await session.page(route(account, 'app', id), signal);
  const read = (action, extra = {}) => readPage(page, researchPage, signal, {
    identity: account.identity, path: id ? route(account, 'app', id) : base, model: ctx.model, action, ...extra,
  });
  function checkDeadline() {
    signal.throwIfAborted();
    if (!Number.isFinite(deadline) || Date.now() >= deadline) fail('Research preflight expired.');
  }
  function authorizeSelection() {
    checkDeadline();
    const allowed = (ctx.beforePrepare ?? ctx.beforeSend)();
    if (allowed === false || allowed?.then) fail('Research authorization changed.', 403);
  }
  async function dispatch(action, extra) {
    checkDeadline();
    const result = await read(action, {
      ...extra, deadline, phase: 'submit', beforeDispatch() {
        checkDeadline();
        if (typeof ctx.beforeSend !== 'function' || typeof ctx.markAttempt !== 'function') fail('Missing research authorization guard.', 403);
        const allowed = ctx.beforeSend();
        if (allowed === false || allowed?.then) fail('Research authorization changed.', 403);
        signal.throwIfAborted();
        ctx.markAttempt();
      },
    });
    if (!result.submitted) fail('Native research action was not observed.');
  }
  async function snapshot(topicPrompt) {
    const raw = await read('read', { topicPrompt, waitFor: '[data-test-id="deep-research-panel"]' });
    const { identity, ...value } = raw;
    return { raw: value, result: validateSnapshot(value, id, input.externalId) };
  }
  if (op === 'plan') {
    checkDeadline();
    const prompt = [input.topic, input.requirements].filter(Boolean).join('\n\n').trim();
    if (!validText(prompt) || Buffer.byteLength(prompt) > 32000) fail('Invalid research topic or requirements.', 400);
    if (!ctx.model || page.path !== base || !(await read('open', { deadline, phase: 'probe', beforeDispatch: authorizeSelection })).opened
        || !(await read('select', { deadline, phase: 'compose', beforeDispatch: authorizeSelection, waitFor: '[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]' })).selected
        || !(await read('prepare', { prompt, deadline, phase: 'compose', waitFor: '[data-test-id="selected-tool-chip"]' })).prepared) {
      fail('Research composer unavailable.');
    }
    await dispatch('plan', { prompt });
    let researchId;
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(500, null, { signal });
      const path = await page.evaluate('location.origin === "https://gemini.google.com" && !location.search && !location.hash ? location.pathname : null', signal, undefined, 'conversation-path');
      if (path === base && !id) continue;
      if (!path?.startsWith(base + '/') || !chatId(path.slice(base.length + 1))) fail('Unknown research destination.');
      const current = path.slice(base.length + 1);
      if (id && current !== id) fail('Research conversation changed.');
      const first = !id;
      id = current;
      const { result } = await snapshot(prompt);
      if (first) {
        researchId = result.externalId;
        ctx.onConversation?.(id);
      } else if (researchId !== result.externalId) fail('Native research identity changed.');
      if (result.researchState === 'awaitingConfirmation') return result;
      if (result.researchState !== 'planning') fail('Native plan review state not observed.');
    }
    fail('Native research plan not ready.');
  }
  const { raw, result } = await snapshot();
  if (op === 'status') return { externalId: result.externalId, externalConversationId: id, researchState: result.researchState };
  if (op === 'get' || op === 'export') {
    if (input.versionId !== undefined && input.versionId !== result.versionId) fail('Research version changed.');
    if (op === 'get') return result;
    if (result.researchState !== 'completed') fail('Research report not complete.');
    const lines = result.sources.map(source => `- ${source.sourceId.replace(/[\r\n]/g, ' ')}: ${source.title.replace(/[\r\n]/g, ' ')} — ${source.url}`);
    const bytes = Buffer.from(`${result.reportText}\n\n## Sources\n\n${lines.join('\n')}\n`, 'utf8');
    const filename = 'research.md';
    return { ...result, format: 'markdown', artifacts: [{ filename, path: ctx.writeArtifact(filename, bytes), mimeType: 'text/markdown', sizeBytes: bytes.length }] };
  }
  if (op === 'cancel') {
    if (result.researchState !== 'researching') fail('No active native research to cancel.');
  } else if (result.researchState !== 'awaitingConfirmation' || input.planId !== result.planId || input.expectedVersionId !== result.versionId) {
    fail('Research plan or version changed.');
  }
  const prompt = op === 'revisePlan' ? input.instructions.trim() : undefined;
  if (op === 'revisePlan') {
    checkDeadline();
    if (!validText(prompt) || Buffer.byteLength(prompt) > 32000) fail('Invalid plan revision.', 400);
    if (!(await read('edit', { snapshot: raw, prompt, deadline, phase: 'compose' })).prepared) fail('Native plan editor unavailable.');
  }
  await dispatch(op, { snapshot: raw, prompt });
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(500, null, { signal });
    const next = (await snapshot()).result;
    if (next.externalId !== result.externalId) fail('Native research identity changed.');
    if (op === 'confirmPlan' && ['researching', 'completed'].includes(next.researchState)) return next;
    if (op === 'cancel' && next.researchState === 'cancelled') return next;
    if (op === 'revisePlan' && next.researchState === 'awaitingConfirmation' && next.versionId !== result.versionId) {
      return { ...next, parentVersionId: result.versionId };
    }
    if (['failed', 'cancelled', 'completed'].includes(next.researchState)) break;
  }
  fail('Native research transition not confirmed; check Gemini before retrying.');
}
