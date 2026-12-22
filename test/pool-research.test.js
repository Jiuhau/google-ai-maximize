import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { execute, validateSnapshot } from '../src/gemini/features/research.js';
import { researchPage } from '../src/gemini/features/research-page.js';

const identity = 'a'.repeat(64);
const awaiting = { externalId: 'native-research', state: 'awaitingConfirmation', planId: 'native-plan',
  planText: 'Compare public documents', reportText: null, sources: [], citations: [] };
const completed = { ...awaiting, state: 'completed', reportText: 'Finding [1]',
  sources: [{ sourceId: '1', title: 'Example', url: 'https://example.com/report' }],
  citations: [{ sourceId: '1', answerSpan: '[1]' }] };
function context(operation, snapshot = awaiting, overrides = {}) {
  const calls = [];
  const page = { path: '/app/conversation', async evaluate(expression, signal, beforeDispatch, phase) {
    calls.push(phase);
    if (beforeDispatch) {
      beforeDispatch();
      calls.push('dispatch');
      return { identity, submitted: true };
    }
    return { identity, ...snapshot };
  } };
  const ctx = {
    account: { id: 'fixture', enabled: true, identity, browser: 'fixture', verified: { 'gemini.research': [operation] } },
    name: 'gemini.research', model: 'Auto',
    input: { operation, externalConversationId: 'conversation', externalId: snapshot.externalId },
    signal: new AbortController().signal, session: { async page(path) { assert.equal(path, page.path); return page; } },
    deadline: Date.now() + 10000, confirmed: false,
    beforeSend() { calls.push('authorize'); }, markAttempt() { calls.push('attempt'); }, ...overrides,
  };
  return { ctx, calls };
}

test('ordinary page cannot qualify as a native research page', () => {
  assert.deepEqual(researchPage({ all: () => [], only: () => null, onTarget: () => true, options: { action: 'read' } }), { error: 'model' });
});

// Run the actual serialized DOM functions, starting on the same blank
// profile-scoped page used by the browser provider.
function blankPage(fault) {
  const { ctx, calls } = context('plan');
  const email = 'synthetic@example.invalid';
  ctx.account.identity = createHash('sha256').update(email).digest('hex');
  ctx.account.profile = '2';
  ctx.input = { operation: 'plan', topic: 'Public documents', requestId: 'plan' };
  const location = { origin: 'https://gemini.google.com', pathname: '/u/2/app' };
  const visible = fields => ({ checkVisibility: () => true, getClientRects: () => [1], closest: () => null, ...fields });
  const controls = new Map();
  const put = (selector, ...elements) => controls.set(selector, elements);
  const get = selector => controls.get(selector) ?? [];
  const area = { querySelectorAll: get };
  const editor = visible({ innerText: '', closest: () => area, focus() {} });
  const model = visible({ innerText: '自动' });
  let hit;
  const button = (ariaLabel, click) => visible({ ariaLabel, click,
    getBoundingClientRect() { hit = this; return { left: 0, top: 0, width: 5, height: 5 }; },
    contains(element) { return element === this; },
  });
  const menu = '[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]';
  const select = button('Deep Research', () => {
    calls.push('select');
    put(menu);
    put('[data-test-id="selected-tool-chip"]', visible({ innerText: 'Deep Research' }));
    if (fault === 'model') model.innerText = 'Pro';
    if (fault === 'cost') put('input-area-v2, input-area, [role=status], .banner, .notification', visible({ innerText: '额外用量' }));
  });
  select.getAttribute = () => 'false';
  put('button[data-test-id="tools-menu-button"]', button('上传和工具', () => {
    calls.push('open');
    put(menu, ...fault === 'ambiguous' ? [select, select] : [select]);
  }));
  put('a[href*="SignOutOptions"][aria-label*="@"]', visible({ ariaLabel: 'Google Account (' + email + ')' }));
  put('button[data-test-id="bard-mode-menu-button"]', model);
  put('rich-textarea .ql-editor[contenteditable=true]', editor);
  put('button', button('Create research plan', () => {
    calls.push('create');
    location.pathname += '/conversation';
    put('user-query', visible({ innerText: fault === 'stale' ? 'Other prompt' : editor.innerText }));
    put('[data-test-id="deep-research-panel"]', visible({
      getAttribute: key => key === 'data-research-id' ? awaiting.externalId : awaiting.state, querySelectorAll: get,
    }));
    put('[data-test-id="research-plan"]', visible({ innerText: awaiting.planText, getAttribute: () => awaiting.planId }));
  }));
  const document = { ...area, elementFromPoint: () => hit, execCommand(command, _, value) {
    assert.equal(command, 'insertText');
    editor.innerText = value;
    return true;
  } };
  ctx.onConversation = id => calls.push(id);
  ctx.page = { path: location.pathname, evaluate(expression, signal, guard) {
    guard?.();
    return runInNewContext(expression, { document, location, crypto, TextEncoder, setTimeout });
  } };
  return { ctx, calls };
}

test('select native research from the blank profile and require exact prompt before binding', async () => {
  const { ctx, calls } = blankPage();
  assert.equal((await execute(ctx)).planId, awaiting.planId);
  assert.deepEqual(calls, ['authorize', 'open', 'authorize', 'select', 'authorize', 'attempt', 'create', 'conversation']);
  for (const fault of ['ambiguous', 'model', 'cost', 'stale']) {
    const f = blankPage(fault);
    await assert.rejects(execute(f.ctx), /Gemini|Conversation/);
    assert.equal(f.calls.filter(action => action === 'create').length, fault === 'stale' ? 1 : 0);
    assert.ok(!f.calls.includes('conversation'));
  }
});
test('research status is read only and account verified', async () => {
  const { ctx, calls } = context('status');
  assert.equal((await execute(ctx)).researchState, 'awaitingConfirmation');
  assert.deepEqual(calls, [undefined]);
  ctx.account.verified = {};
  await assert.rejects(execute(ctx), /not verified/);
});
test('model supplied confirmation ID never authorizes start', async () => {
  const { ctx, calls } = context('confirmPlan');
  ctx.input.confirmationId = 'fabricated';
  await assert.rejects(execute(ctx), /Trusted research confirmation required/);
  assert.deepEqual(calls, []);
});
test('confirmed research refuses a changed plan version', async () => {
  const { ctx, calls } = context('confirmPlan');
  ctx.confirmed = true;
  Object.assign(ctx.input, { planId: awaiting.planId, expectedVersionId: 'old' });
  await assert.rejects(execute(ctx), /version changed/);
  assert.deepEqual(calls, [undefined]);
});
test('authorization rechecked immediately before the action', async () => {
  const { ctx, calls } = context('confirmPlan');
  ctx.confirmed = true;
  Object.assign(ctx.input, { planId: awaiting.planId, expectedVersionId: validateSnapshot(awaiting, 'conversation').versionId });
  ctx.beforeSend = () => false;
  await assert.rejects(execute(ctx), /authorization changed/);
  assert.equal(calls.includes('attempt'), false);
  assert.equal(calls.includes('dispatch'), false);
});
test('report must contain verifiable citation mapping', () => {
  assert.equal(validateSnapshot(completed, 'conversation').sources.length, 1);
  assert.throws(() => validateSnapshot({ ...completed, citations: [] }, 'conversation'), /citations unavailable/);
  assert.throws(() => validateSnapshot({ ...completed, citations: [{ sourceId: 'fake', answerSpan: '[1]' }] }, 'conversation'), /Unresolved/);
  assert.throws(() => validateSnapshot({ ...completed, externalId: 'wrong' }, 'conversation', 'native-research'), /identity/);
});
test('local Markdown export checks version and writes actual UTF-8 content without a send', async () => {
  const { ctx, calls } = context('export', completed);
  Object.assign(ctx.input, { versionId: validateSnapshot(completed, 'conversation').versionId, format: 'markdown' });
  let content;
  ctx.writeArtifact = (filename, bytes) => { content = bytes; return '/artifacts/' + filename; };
  const result = await execute(ctx);
  assert.match(content.toString(), /Finding \[1\]/);
  assert.match(content.toString(), /https:\/\/example.com\/report/);
  assert.equal(result.artifacts[0].sizeBytes, content.length);
  assert.deepEqual(calls, [undefined]);
});

test('confirmed start dispatches once and observes native researching state', async () => {
  const { ctx, calls } = context('confirmPlan');
  ctx.confirmed = true;
  Object.assign(ctx.input, { planId: awaiting.planId, expectedVersionId: validateSnapshot(awaiting, 'conversation').versionId });
  let started = false;
  ctx.session.page = async () => ({ path: '/app/conversation', async evaluate(expression, signal, guard) {
    if (guard) {
      guard();
      calls.push('click');
      started = true;
      return { identity, submitted: true };
    }
    return { identity, ...awaiting, state: started ? 'researching' : awaiting.state };
  } });
  assert.equal((await execute(ctx)).researchState, 'researching');
  assert.deepEqual(calls, ['authorize', 'attempt', 'click']);
});
test('native research panel requires unique control and exact snapshot at start', () => {
  const attrs = { 'data-research-state': awaiting.state, 'data-research-id': awaiting.externalId };
  const panel = { getAttribute: key => attrs[key] };
  const plan = { innerText: awaiting.planText, getAttribute: () => awaiting.planId };
  let clicked = 0;
  const button = { ariaLabel: 'Start research', disabled: false, closest: () => null,
    contains: x => x === button, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), click: () => clicked++ };
  const model = { innerText: '自动', closest: () => null };
  const only = selector => selector.includes('deep-research-panel') ? panel : selector.includes('research-plan') ? plan
    : selector.includes('bard-mode-menu-button') ? model : null;
  const all = selector => selector === 'button' ? [button] : [];
  const original = globalThis.document;
  globalThis.document = { elementFromPoint: () => button };
  try {
    const args = { all, only, onTarget: () => true, options: { action: 'read' } };
    assert.deepEqual(researchPage(args), awaiting);
    args.options = { action: 'confirmPlan', model: 'Auto', deadline: Date.now() + 1000, snapshot: { ...awaiting, planText: 'old' } };
    assert.deepEqual(researchPage(args), { error: 'stale' });
    args.options.snapshot = awaiting;
    assert.deepEqual(researchPage(args), { submitted: true });
    assert.equal(clicked, 1);
  } finally { globalThis.document = original; }
});

function planningContext(change) {
  const { ctx, calls } = context('plan');
  ctx.input = { operation: 'plan', topic: 'Public documents' };
  ctx.onConversation = id => calls.push(id);
  let observations = 0;
  ctx.page = { path: '/app', async evaluate(expression, signal, guard, phase) {
    if (phase === 'probe') return { identity, opened: true };
    if (phase === 'compose') return expression.includes('"action":"select"') ? { identity, selected: true } : { identity, prepared: true };
    if (phase === 'submit') { guard(); return { identity, submitted: true }; }
    if (phase === 'conversation-path') return change === 'path' && observations ? '/app/other' : '/app/conversation';
    if (observations++ === 0) return { identity, ...awaiting, state: 'planning' };
    return { identity, ...awaiting, ...(change === 'object' && { externalId: 'other' }) };
  } };
  return { ctx, calls };
}
test('plan records conversation only once while waiting for native approval state', async () => {
  const { ctx, calls } = planningContext();
  assert.equal((await execute(ctx)).researchState, 'awaitingConfirmation');
  assert.deepEqual(calls, ['authorize', 'attempt', 'conversation']);
});
test('plan refuses a different conversation or research object without a second attempt', async () => {
  for (const change of ['path', 'object']) {
    const { ctx, calls } = planningContext(change);
    await assert.rejects(execute(ctx), /changed/);
    assert.deepEqual(calls, ['authorize', 'attempt', 'conversation']);
  }
});
test('reading research requires both native bindings and never accepts another account', async () => {
  const { ctx, calls } = context('get');
  ctx.input.accountId = 'other';
  await assert.rejects(execute(ctx), /not verified/);
  delete ctx.input.accountId;
  delete ctx.input.externalId;
  await assert.rejects(execute(ctx), /binding/);
  assert.deepEqual(calls, []);
});
test('revision returns changed version and remote cancel requires observed terminal state', async () => {
  for (const operation of ['revisePlan', 'cancel']) {
    const initial = operation === 'cancel' ? { ...awaiting, state: 'researching' } : awaiting;
    const after = operation === 'cancel' ? { ...initial, state: 'cancelled' } : { ...initial, planText: 'Changed plan' };
    const { ctx, calls } = context(operation, initial);
    Object.assign(ctx.input, { instructions: 'Change plan', planId: initial.planId, expectedVersionId: validateSnapshot(initial, 'conversation').versionId });
    let sent = false;
    ctx.session.page = async () => ({ path: '/app/conversation', async evaluate(expression, signal, guard, phase) {
      if (phase === 'compose') return { identity, prepared: true };
      if (guard) { guard(); sent = true; return { identity, submitted: true }; }
      return { identity, ...(sent ? after : initial) };
    } });
    const result = await execute(ctx);
    if (operation === 'cancel') assert.equal(result.researchState, 'cancelled');
    else {
      assert.equal(result.parentVersionId, ctx.input.expectedVersionId);
      assert.notEqual(result.versionId, result.parentVersionId);
    }
    assert.deepEqual(calls, ['authorize', 'attempt']);
  }
});
