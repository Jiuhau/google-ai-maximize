import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import * as agent from '../src/gemini/features/agent.js';
import * as schedule from '../src/gemini/features/schedule.js';

const identity = createHash('sha256').update('fixture@example.invalid').digest('hex');
const origin = 'https://gemini.google.com';
const account = {
  enabled: true, id: 'fixture', browser: 'fixture', identity,
  verified: { 'gemini.agent': ['status'], 'gemini.schedule': ['list'] },
};

function element(props = {}) {
  return {
    checkVisibility: () => true, getClientRects: () => [{}], closest: () => null,
    querySelectorAll: () => [], getAttribute: () => null, hasAttribute: () => false, ...props,
  };
}

function fixture(options = {}) {
  const location = { origin, pathname: '/app', search: '', hash: '' };
  const events = [];
  const taskIcon = element({ getAttribute: key => key === 'aria-label' ? options.status ?? 'In progress' : null });
  const taskLink = element({
    href: origin + '/app/task-one', innerText: 'Existing task',
    querySelectorAll: selector => selector === 'img,[role=img]' && !options.chat ? [taskIcon] : [],
  });
  const navLink = element({
    href: options.navHref ?? origin + '/scheduled', innerText: 'Scheduled',
    click() { events.push('navigate'); location.pathname = '/scheduled'; },
  });
  const recordLink = element({
    href: options.recordHref ?? origin + '/scheduled/remote-one', innerText: 'Existing schedule',
  });
  const row = element({
    querySelectorAll: selector => selector === 'a[href]' ? [recordLink] : [],
  });
  const list = element({
    querySelectorAll: selector => selector.startsWith(':scope > li,') ? [row] : [],
  });
  const heading = element({ innerText: options.state ?? 'Active' });
  const section = element({
    querySelectorAll: selector => selector.startsWith(':scope > h1') ? [heading]
      : selector.startsWith(':scope > ul') ? [list] : [],
  });
  const main = element({
    querySelectorAll: selector => selector === 'section,[role=region]' ? [section] : [],
  });
  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith('a[href*="SignOutOptions"]')) {
        return [element({ ariaLabel: 'Google Account (' + (options.email ?? 'fixture@example.invalid') + ')' })];
      }
      if (selector.startsWith('nav a[href]')) return [taskLink, navLink];
      if (selector === 'main,[role=main]' && location.pathname === '/scheduled') return [main];
      return [];
    },
  };
  const page = {
    path: '/app',
    async evaluate(expression, signal, beforeDispatch) {
      signal.throwIfAborted();
      if (beforeDispatch) throw new Error('Read-only fixture must never dispatch a write');
      // Serialize to emulate the real browser transport, avoiding cross-realm prototypes.
      return JSON.parse(JSON.stringify(await runInNewContext(expression, { location, document, crypto, TextEncoder })));
    },
  };
  const context = (name, input, extra = {}) => ({
    name, account, input, page, deadline: Date.now() + 10_000,
    signal: new AbortController().signal,
    beforeSend() { throw new Error('Read must not authorize a write'); },
    markAttempt() { throw new Error('Read must not mark an attempt'); },
    ...extra,
  });
  return { context, events };
}

test('can bind an existing native Task thread and re-read its status without a submit', async () => {
  const { context, events } = fixture();
  const ctx = context('gemini.agent', { operation: 'status', accountId: account.id });
  const result = await agent.inspectTaskBinding(ctx, 'task-one');
  assert.equal(result.externalId, 'task-one');
  assert.equal(result.accountId, account.id);
  assert.equal(result.externalRunId, null);
  assert.equal(result.agentState, 'running');
  const status = await agent.execute(context('gemini.agent', {
    operation: 'status', agentId: 'local-one', externalId: result.externalId,
  }));
  assert.equal(status.agentId, 'local-one');
  assert.equal(status.nativeStatus, 'In progress');
  assert.deepEqual(events, []);
});

test('ready and needs attention do not invent completion or action requirements', async () => {
  for (const nativeStatus of ['Ready', 'Needs attention']) {
    const { context } = fixture({ status: nativeStatus });
    const record = await agent.inspectTaskBinding(context('gemini.agent', {
      operation: 'status', accountId: account.id,
    }), 'task-one');
    assert.equal(record.agentState, 'unknown');
    assert.equal(record.nativeStatus, nativeStatus);
  }
});

test('chat link, wrong identity, missing binding and foreign account fail closed', async () => {
  for (const options of [{ chat: true }, { email: 'other@example.invalid' }]) {
    const { context } = fixture(options);
    await assert.rejects(agent.inspectTaskBinding(context('gemini.agent', {
      operation: 'status', accountId: account.id,
    }), 'task-one'));
  }
  const { context } = fixture();
  for (const input of [
    { operation: 'status', agentId: 'local-one' },
    { operation: 'status', agentId: 'local-one', externalId: 'task-one', accountId: 'other' },
    { operation: 'status', agentId: 'local-one', externalId: '../task-one' },
  ]) await assert.rejects(agent.execute(context('gemini.agent', input)));
});

test('schedule list uses actual link ID and explicit state; binding rechecks same account', async () => {
  const input = { operation: 'list', accountId: account.id };
  const first = fixture();
  const result = await schedule.execute(first.context('gemini.schedule', input));
  assert.deepEqual(first.events, ['navigate']);
  assert.equal(result.schedules.length, 1);
  const record = result.schedules[0];
  assert.equal(record.externalId, 'remote-one');
  assert.equal(record.detailPath, '/scheduled/remote-one');
  assert.equal(record.accountId, account.id);
  assert.equal(record.state, 'active');
  assert.equal(record.kind, null);
  assert.equal(record.versionId, null);
  assert.equal(record.timingState, 'unknown');
  const second = fixture({ state: 'Paused' });
  const bound = await schedule.inspectScheduleBinding(second.context('gemini.schedule', input), record.externalId);
  assert.equal(bound.state, 'paused');
  assert.equal(bound.externalId, record.externalId);
});

test('schedule navigation refuses foreign origin, profile, bad links and unknown section', async () => {
  for (const options of [
    { navHref: 'https://example.invalid/scheduled' },
    { navHref: origin + '/u/1/scheduled' },
    { recordHref: origin + '/app/chat-one' },
    { recordHref: origin + '/scheduled/remote-one?token=bad' },
    { state: 'Unknown' },
    { email: 'other@example.invalid' },
  ]) {
    const { context } = fixture(options);
    await assert.rejects(schedule.execute(context('gemini.schedule', { operation: 'list', accountId: account.id })));
  }
  const { context } = fixture();
  for (const input of [
    { operation: 'list' },
    { operation: 'list', accountId: account.id, kind: 'tasks' },
    { operation: 'list', accountId: account.id, cursor: 'next' },
  ]) await assert.rejects(schedule.execute(context('gemini.schedule', input)));
});

test('all unverified side effects reject even a trusted confirmation and configured verification', async () => {
  const { context, events } = fixture();
  for (const [module, name, writes] of [
    [agent, 'gemini.agent', ['start', 'confirmAction', 'provideInput', 'cancel']],
    [schedule, 'gemini.schedule', ['create', 'update', 'pause', 'resume', 'delete']],
  ]) {
    for (const operation of writes) {
      for (const confirmed of [undefined, false, true]) {
        const configured = { ...account, verified: { [name]: [operation] } };
        await assert.rejects(module.execute(context(name, {
          operation, requestId: 'fixture-request', accountId: account.id, externalId: 'remote-one',
          confirmed: true,
        }, { account: configured, confirmed })), /Unsupported/);
      }
      assert.ok(!module.operations.includes(operation));
    }
  }
  assert.deepEqual(events, []);
});

test('expired and unverified reads fail before page navigation', async () => {
  const { context, events } = fixture();
  const input = { operation: 'list', accountId: account.id };
  await assert.rejects(schedule.execute(context('gemini.schedule', input, { deadline: Date.now() - 1 })), /expired/);
  await assert.rejects(schedule.execute(context('gemini.schedule', input, {
    account: { ...account, verified: {} },
  })), /not verified/);
  assert.deepEqual(events, []);
});
