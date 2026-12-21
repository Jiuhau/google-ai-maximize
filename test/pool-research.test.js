import test from 'node:test';
import assert from 'node:assert/strict';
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
    name: 'gemini.research', input: { operation, externalConversationId: 'conversation' },
    signal: new AbortController().signal, session: { async page(path) { assert.equal(path, page.path); return page; } },
    deadline: Date.now() + 10000, confirmed: false,
    beforeSend() { calls.push('authorize'); }, markAttempt() { calls.push('attempt'); }, ...overrides,
  };
  return { ctx, calls };
}

test('ordinary page cannot qualify as a native research page', () => {
  assert.deepEqual(researchPage({ all: () => [], only: () => null, onTarget: () => true, options: { action: 'read' } }), { error: 'model' });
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
  const only = selector => selector.includes('deep-research-panel') ? panel : selector.includes('research-plan') ? plan : null;
  const all = selector => selector === 'button' ? [button] : [];
  const original = globalThis.document;
  globalThis.document = { elementFromPoint: () => button };
  try {
    const args = { all, only, onTarget: () => true, options: { action: 'read' } };
    assert.deepEqual(researchPage(args), awaiting);
    args.options = { action: 'confirmPlan', deadline: Date.now() + 1000, snapshot: { ...awaiting, planText: 'old' } };
    assert.deepEqual(researchPage(args), { error: 'stale' });
    args.options.snapshot = awaiting;
    assert.deepEqual(researchPage(args), { submitted: true });
    assert.equal(clicked, 1);
  } finally { globalThis.document = original; }
});

test('plan records conversation before returning native approval state', async () => {
  const { ctx, calls } = context('plan');
  ctx.input = { operation: 'plan', topic: 'Public documents' };
  ctx.onConversation = id => calls.push(id);
  ctx.page = { path: '/app', async evaluate(expression, signal, guard, phase) {
    if (phase === 'compose') return { identity, prepared: true };
    if (phase === 'submit') { guard(); return { identity, submitted: true }; }
    if (phase === 'conversation-path') return '/app/conversation';
    return { identity, ...awaiting };
  } };
  assert.equal((await execute(ctx)).researchState, 'awaitingConfirmation');
  assert.deepEqual(calls, ['authorize', 'attempt', 'conversation']);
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
