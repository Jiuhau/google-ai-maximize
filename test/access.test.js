import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createAccess } from '../src/gemini/access/gateway.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const chat = 'gemini.chat';
const search = 'gemini.search';
const both = ['new', 'continue'];
const initial = { operation: 'new', requestId: 'request', prompt: 'Hello' };

function account(id = 'a', changes = {}) {
  return {
    id, enabled: true, browser: 'private-browser-' + id, identity: 'opaque-' + id,
    verified: { [chat]: both }, ...changes,
  };
}

function evidence({ identity }, changes = {}) {
  return {
    identity, paidFallbackDisabled: true, model: 'test-model',
    windows: [{ kind: '5h', remainingPercent: 0.25 }, { kind: 'week', remainingPercent: 100 }],
    capabilities: { [chat]: both, [search]: ['search'] }, ...changes,
  };
}

function response(number, changes = {}) {
  return {
    externalConversationId: 'remote-' + number, turnId: 'turn-' + number,
    text: 'Reply', model: 'test-model', ...changes,
  };
}

// Only the metadata and schema interface needed to exercise access in isolation.
const fixtures = [[chat, both], [search, ['search']]].map(([name, operations]) => ({
  name, operations, group: 'test', description: 'Test',
  schemaFor: ops => z.strictObject({
    operation: z.enum(ops), requestId: z.string(), prompt: z.string(),
    model: z.string().optional(), accountId: z.string().optional(),
    conversationId: z.string().optional(), expectedTurnId: z.string().optional(),
  }),
}));

function setup(t, factory = (home, provider) => createAccess(home, provider, fixtures)) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'gam-access-'));
  const file = path.join(home, 'accounts.json');
  const probes = [];
  const submissions = [];
  const fake = {
    probe: a => evidence(a),
    execute: () => response(submissions.length),
  };
  const provider = {
    probe(a, options) {
      probes.push(a.id);
      return fake.probe(a, options);
    },
    execute(a, name, input, options) {
      submissions.push({ id: a.id, name, input, options });
      return fake.execute(a, input, options);
    },
    close: () => fake.close?.(),
  };
  const instances = [];
  function open() {
    const gateway = factory(home, provider);
    instances.push(gateway);
    return gateway;
  }
  t.after(async () => {
    await Promise.all(instances.map(g => g.close()));
    rmSync(home, { recursive: true, force: true });
  });
  function configure(...accounts) {
    writeFileSync(file, JSON.stringify({ accounts }));
  }
  const gateway = open();
  const execute = (input = initial, id = 'a', options = {}) =>
    instances.at(-1).tools.find(tool => tool.name === chat).execute(input, { accountId: id, taskId: 't', ...options });
  return { home, gateway, execute, open, file, configure, probes, submissions, fake };
}

test('missing, disabled, empty, unimplemented and invalid configurations do not probe', async t => {
  const { gateway, file, configure, probes } = setup(t);
  assert.deepEqual((await gateway.describe()).accounts, []);
  assert.deepEqual(await gateway.availableTools(), []);
  configure(account('a', { enabled: false }), account('b', { verified: undefined }),
    account('c', { verified: { [search]: ['search'] } }));
  assert.equal((await gateway.describe()).accounts.length, 3);
  await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
  await assert.rejects(gateway.prepare(search, { operation: 'search' }), { statusCode: 404 });
  for (const rows of [
    [account(), account()], [account(), account('b', { identity: 'opaque-a' })],
    [account('a', { verified: { [chat]: ['typo'] } })], [account('a', { profile: 'wrong' })],
    [account('a', { enabled: 'false' })], [account('a', { identity: 'invalid@example.org' })],
  ]) {
    configure(...rows);
    assert.deepEqual((await gateway.describe()).accounts, []);
  }
  writeFileSync(file, '{');
  assert.deepEqual(await gateway.availableTools(), []);
  assert.deepEqual(probes, []);
});

test('per-account intersection, schema narrowing, cache isolation and dynamic priority', async t => {
  const { gateway, configure, fake, probes } = setup(t);
  const a = account('a', { verified: { [chat]: ['new'], [search]: ['search'] } });
  configure(a);
  const [tools, status] = await Promise.all([gateway.availableTools(), gateway.describe()]);
  assert.deepEqual(probes, ['a']);
  assert.deepEqual(tools.map(tool => tool.name), [chat]);
  assert.deepEqual(z.toJSONSchema(tools[0].inputSchema, { io: 'input' }).properties.operation.enum, ['new']);
  assert.equal(tools[0].inputSchema.safeParse({ ...initial, operation: 'continue' }).success, false);
  assert.doesNotMatch(JSON.stringify(status), /opaque-|private-browser|identity|browser/);
  status.accounts[0].supportedOperations[chat].push('continue');
  assert.deepEqual((await gateway.describe()).tools[0].operations, ['new']);
  assert.deepEqual(probes, ['a']);
  const input = Object.freeze({ ...initial });
  assert.deepEqual(await gateway.prepare(chat, input), { accountId: 'a' });
  assert.deepEqual(probes, ['a', 'a']);
  assert.deepEqual(input, initial);

  configure(account('b'), a);
  fake.probe = row => row.id === 'a' ? evidence(row) : evidence(row, { capabilities: { [chat]: ['continue'] } });
  assert.deepEqual((await gateway.describe()).tools[0].operations, both);
  assert.deepEqual(await gateway.prepare(chat, input), { accountId: 'a' });
  await assert.rejects(gateway.prepare(chat, { ...input, accountId: 'b' }), { statusCode: 503 });
  fake.probe = row => evidence(row);
  assert.deepEqual(await gateway.prepare(chat, input), { accountId: 'b' });
  await assert.rejects(gateway.prepare(chat, { ...input, model: 'different' }), { statusCode: 503 });
});

test('bad billing, mismatched accounts, malformed or missing quota and failed probes fail closed', async t => {
  const { gateway, configure, fake, submissions } = setup(t);
  const [short, week] = evidence(account()).windows;
  const windows = [
    [], [short], [short, short], [short, week, short],
    [short, { ...week, resetAt: 'bad' }], [{ ...short, resetAt: '2000-01-01T00:00:00Z' }, week],
    ...[0, -1, 101, '50', null, NaN, Infinity].flatMap(remainingPercent =>
      [[short, { ...week, remainingPercent }], [{ ...short, remainingPercent }, week]]),
  ];
  configure(account());
  for (const changes of [
    { paidFallbackDisabled: false }, { paidFallbackDisabled: undefined }, { identity: 'other' },
    { capabilities: {} }, { capabilities: { [chat]: 'new' } }, ...windows.map(windows => ({ windows })),
  ]) {
    fake.probe = row => evidence(row, changes);
    await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
    assert.deepEqual(await gateway.availableTools(), []);
  }
  fake.probe = () => { throw new Error('private-browser'); };
  await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
  assert.doesNotMatch(JSON.stringify(await gateway.describe()), /private-browser/);
  assert.equal(submissions.length, 0);
});

test('listings return fast accounts within a single budget and keep slow probes in flight', async t => {
  const { gateway, configure, probes, fake } = setup(t,
    (home, provider) => createAccess(home, provider, fixtures, { listWaitMs: 400, describeWaitMs: 400 }));
  const gate = Promise.withResolvers();
  configure(account(), account('b'));
  fake.probe = async row => {
    if (row.id === 'a') await gate.promise;
    return evidence(row, { capabilities: { [chat]: row.id === 'a' ? both : ['new'] } });
  };
  const start = performance.now();
  try {
    const [tools, status] = await Promise.all([gateway.availableTools(), gateway.describe()]);
    assert.ok(performance.now() - start < 1500);
    assert.equal(tools.probePending, true);
    assert.equal(Object.keys(tools).includes('probePending'), false);
    assert.deepEqual(status.tools[0].operations, ['new']);
    assert.equal((await gateway.availableTools()).probePending, true);
    assert.deepEqual(probes, ['a', 'b']);
  } finally {
    gate.resolve();
  }
  await setImmediate();
  assert.deepEqual((await gateway.describe()).tools[0].operations, both);
  assert.equal((await gateway.availableTools()).probePending, undefined);
  assert.deepEqual(probes, ['a', 'b']);
});

test('an expired snapshot keeps the last answer listed while admission waits for the new one', async t => {
  const { gateway, configure, fake, submissions } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  configure(account(), account('b'));
  await gateway.describe();
  const gate = Promise.withResolvers();
  fake.probe = async a => {
    await gate.promise;
    return evidence(a, { paidFallbackDisabled: false });
  };
  t.mock.timers.tick(60_000);
  const start = performance.now();
  const [tools, status] = await Promise.all([gateway.availableTools(), gateway.describe()]);
  assert.ok(performance.now() - start < 1500, 'a known account is not waited for');
  assert.deepEqual(tools.map(tool => tool.name), [chat]);
  assert.equal(tools.probePending, true);
  assert.deepEqual(status.accounts.map(a => [a.quotaState, a.refreshing]), [['available', true], ['available', true]]);
  let settled = false;
  const rejected = assert.rejects(gateway.prepare(chat, initial).finally(() => { settled = true; }), { statusCode: 503 });
  await delay(250);
  assert.equal(settled, false, 'admission waits for the probe in flight');
  gate.resolve();
  await rejected;
  assert.deepEqual(await gateway.availableTools(), []);
  // A known refusal stays a refusal while the next probe runs.
  const again = Promise.withResolvers();
  fake.probe = async a => {
    await again.promise;
    return evidence(a);
  };
  t.mock.timers.tick(60_000);
  assert.deepEqual(await gateway.availableTools(), []);
  const [refused] = (await gateway.describe()).accounts;
  assert.equal(refused.refreshing, true);
  assert.match(refused.reason, /Paid fallback/);
  again.resolve();
  await setImmediate();
  assert.equal((await gateway.availableTools()).length, 1);
  assert.equal((await gateway.describe()).accounts[0].refreshing, undefined);
  assert.equal(submissions.length, 0);
});

test('the first listing and one after a failed probe wait for the answer', async t => {
  const { gateway, configure, fake } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  configure(account());
  const slow = async a => {
    await delay(400);
    return evidence(a);
  };
  fake.probe = slow;
  const first = await gateway.availableTools();
  assert.equal(first.length, 1);
  assert.equal(first.probePending, undefined);
  fake.probe = () => { throw new Error('transient'); };
  t.mock.timers.tick(60_000);
  await gateway.describe();
  await setImmediate();
  t.mock.timers.tick(60_000);
  fake.probe = slow;
  assert.equal((await gateway.availableTools()).length, 1);
});

test('a submission in flight keeps its account listed and an unreconciled one hides it', async t => {
  const { gateway, configure, execute, fake } = setup(t);
  configure(account());
  await gateway.describe();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  fake.execute = async () => {
    started.resolve();
    await gate.promise;
    throw new Error('reply lost');
  };
  const running = assert.rejects(execute(), { remoteState: 'unknown' });
  try {
    await started.promise;
    const tools = await gateway.availableTools();
    assert.equal(tools.length, 1);
    assert.equal(tools.probePending, true);
  } finally {
    gate.resolve();
  }
  await running;
  assert.deepEqual(await gateway.availableTools(), []);
  assert.match((await gateway.describe()).accounts[0].reason, /needs reconciliation/);
});

test('cache starts at observation, expires at reset or TTL and refreshes after submission', async t => {
  const { gateway, configure, probes, fake, execute } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  configure(account());
  fake.probe = row => {
    t.mock.timers.tick(21_000);
    const data = evidence(row);
    if (probes.length === 1) data.windows[0].resetAt = new Date(Date.now() + 2000).toISOString();
    return data;
  };
  assert.equal((await gateway.availableTools()).length, 1);
  t.mock.timers.tick(1999);
  await gateway.describe();
  assert.equal(probes.length, 1);
  t.mock.timers.tick(1);
  await gateway.describe();
  assert.equal(probes.length, 2);
  t.mock.timers.tick(15_000);
  await gateway.describe();
  assert.equal(probes.length, 3);
  await execute();
  await gateway.describe();
  assert.equal(probes.length, 5);
});

test('provider timestamps cap quota validity at observation, provider expiry and window reset', async t => {
  const { gateway, configure, probes, fake } = setup(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  configure(account());
  const timing = { checkedAt: now - 10_000, expiresAt: now + 2_000 };
  fake.probe = row => evidence(row, timing);
  const [status] = (await gateway.describe()).accounts;
  assert.equal(Date.parse(status.checkedAt), timing.checkedAt);
  assert.equal(Date.parse(status.expiresAt), timing.expiresAt);
  t.mock.timers.tick(2000);
  assert.deepEqual(await gateway.availableTools(), []);
  assert.equal(probes.length, 2);
  timing.expiresAt = now + 60_000;
  await gateway.prepare(chat, initial);
  assert.equal(Date.parse((await gateway.describe()).accounts[0].expiresAt), now + 5000);
  timing.windows = evidence(account()).windows;
  timing.windows[0].resetAt = new Date(now + 3000).toISOString();
  await gateway.prepare(chat, initial);
  assert.equal(Date.parse((await gateway.describe()).accounts[0].expiresAt), now + 3000);
  for (const invalid of [
    { checkedAt: now }, { expiresAt: now + 1000 },
    { checkedAt: now + 3000, expiresAt: now + 4000 },
    { checkedAt: now - 15000, expiresAt: now + 4000 },
    { checkedAt: null, expiresAt: now + 4000 },
  ]) {
    fake.probe = row => evidence(row, invalid);
    await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
  }
});

test('beforeSend rechecks configuration, cancellation and switches while the submission is pending', async t => {
  const { configure, execute, fake, gateway } = setup(t);
  configure(account());
  let sent = 0;
  let change;
  const controller = new AbortController();
  let enabled = true;
  const assertEnabled = () => {
    if (!enabled) throw Object.assign(new Error('Disabled'), { remoteState: 'notStarted' });
  };
  fake.execute = (_row, _input, { beforeSend }) => {
    change();
    assert.equal(beforeSend(), undefined);
    sent++;
    return response(sent);
  };
  change = () => configure(account('a', { browser: 'another-browser' }));
  await assert.rejects(execute(), { remoteState: 'notStarted' });
  change = () => controller.abort();
  await assert.rejects(execute(initial, 'a', { signal: controller.signal }), { remoteState: 'notStarted' });
  change = () => { enabled = false; };
  await assert.rejects(execute(initial, 'a', { assertEnabled }), { remoteState: 'notStarted' });
  assert.equal(sent, 0);
  assert.equal((await gateway.availableTools()).length, 1);
  change = () => {};
  enabled = true;
  await execute(initial, 'a', { assertEnabled });
  assert.equal(sent, 1);
});

test('billing uncertainty preserves verified balances only for the correct account', async t => {
  const { gateway, configure, fake } = setup(t);
  configure(account());
  fake.probe = a => evidence(a, { paidFallbackDisabled: undefined, capabilities: undefined });
  const { accounts: [status], tools } = await gateway.describe();
  assert.deepEqual(status.windows, evidence(account()).windows);
  assert.equal(status.balanceState, 'reported');
  assert.match(status.reason, /Paid fallback/);
  assert.equal(tools[0].available, false);
  fake.probe = a => evidence(a, { identity: 'wrong' });
  await assert.rejects(gateway.prepare(chat, initial));
  assert.equal((await gateway.describe()).accounts[0].windows, undefined);
});

test('queued execution rechecks quota and user switches without switching accounts', async t => {
  const { gateway, configure, fake, submissions, execute, probes } = setup(t);
  configure(account(), account('b'));
  const { accountId } = await gateway.prepare(chat, initial);
  fake.probe = a => evidence(a, { paidFallbackDisabled: false });
  await assert.rejects(execute(initial, accountId), { statusCode: 503, remoteState: 'notStarted' });
  // Preparation compares both accounts; execution only rechecks the bound one.
  assert.deepEqual(probes, ['a', 'b', 'a']);
  let enabled = true;
  let checked = 0;
  fake.probe = async a => {
    await setImmediate();
    enabled = false;
    return evidence(a);
  };
  const assertEnabled = () => {
    checked++;
    if (!enabled) throw new Error('Switch off');
  };
  await assert.rejects(execute(initial, accountId, { assertEnabled }), /Switch off/);
  assert.equal(checked, 1);
  fake.probe = a => {
    configure(account('a', { enabled: false }));
    return evidence(a);
  };
  await assert.rejects(execute(), { statusCode: 503 });
  assert.equal(submissions.length, 0);
  assert.deepEqual(await gateway.availableTools(), []);
});

// A generation that holds the account queue until the returned gate opens.
function holdGeneration(fake) {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  fake.execute = async (a, input, options) => {
    options.beforeSend();
    started.resolve();
    await gate.promise;
    return response(1);
  };
  return { gate, started: started.promise };
}

test('submissions and lookups answer at once while the same account is generating', async t => {
  const { home, gateway, configure, fake, probes, submissions } = setup(t);
  configure(account());
  const { gate, started } = holdGeneration(fake);
  const store = createStore(path.join(home, 'tasks.sqlite'), gateway.tools);
  const tasks = createTasks(store, home, gateway);
  const settled = async id => {
    for (let i = 0; i < 200 && ['queued', 'running'].includes(tasks.getTask(id).status); i++) await delay(10);
    return tasks.getTask(id);
  };
  const first = await tasks.submit(chat, initial);
  await started;
  const before = probes.length;
  const begun = performance.now();
  try {
    const second = await tasks.submit(chat, { ...initial, requestId: 'second' });
    assert.equal(second.status, 'queued');
    const named = await tasks.submit(chat, { ...initial, requestId: 'named', accountId: 'a' });
    assert.equal(named.status, 'queued');
    await assert.rejects(tasks.submit(chat, { ...initial, operation: 'continue', requestId: 'missing',
      conversationId: 'unknown', expectedTurnId: 'turn-1' }), error => [400, 404].includes(error.statusCode));
    assert.ok(performance.now() - begun < 3000);
    assert.equal(tasks.getTask(first.id).status, 'running');
    assert.equal(probes.length, before);
    assert.equal(submissions.length, 1);
    // The quota is gone by the time the queue is free: fresh evidence refuses both, unsent.
    fake.probe = a => evidence(a, { paidFallbackDisabled: false });
    gate.resolve();
    assert.equal((await settled(first.id)).status, 'succeeded');
    for (const { id } of [second, named]) {
      const task = await settled(id);
      assert.equal(task.status, 'failed');
      assert.equal(task.remoteState, 'notStarted');
    }
    assert.ok(probes.length > before);
    assert.equal(submissions.length, 1);
  } finally {
    gate.resolve();
    tasks.close();
    await gateway.close();
    store.close();
  }
});

test('an idle account is probed and preferred; a generating one takes work only when none is left', async t => {
  const { gateway, configure, fake, execute, probes } = setup(t);
  const left = percent => ['5h', 'week'].map(kind => ({ kind, remainingPercent: percent }));
  configure(account(), account('b'));
  fake.probe = a => evidence(a, { windows: left(a.id === 'a' ? 90 : 40) });
  const { gate, started } = holdGeneration(fake);
  const running = execute();
  await started;
  try {
    assert.deepEqual(await gateway.prepare(chat, initial), { accountId: 'b' });
    fake.probe = a => evidence(a, { paidFallbackDisabled: a.id === 'a' });
    assert.deepEqual(await gateway.prepare(chat, initial), { accountId: 'a' });
    assert.deepEqual(probes, ['a', 'b', 'b']);
  } finally { gate.resolve(); }
  await running;
  fake.probe = a => evidence(a, { paidFallbackDisabled: false });
  await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
  assert.deepEqual(probes.slice(3).sort(), ['a', 'b']);
});

test('admission takes the answer of an eligibility check already ahead in the queue', async t => {
  const { gateway, configure, fake, execute, probes } = setup(t);
  configure(account());
  const { gate, started } = holdGeneration(fake);
  const checking = Promise.withResolvers();
  let usable = true;
  fake.probe = async a => { await checking.promise; return evidence(a, { paidFallbackDisabled: usable }); };
  const running = execute();
  const accepted = gateway.prepare(chat, initial);
  checking.resolve();
  assert.deepEqual(await accepted, { accountId: 'a' });
  await started;
  assert.deepEqual(probes, ['a']);
  gate.resolve();
  await running;

  usable = false;
  await assert.rejects(execute(), { statusCode: 503 });
  await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
});

test('without any answer an occupied account is accepted after a bounded wait and checked before sending', async t => {
  const { gateway, configure, fake, execute, submissions } = setup(t,
    (home, provider) => createAccess(home, provider, fixtures, { busyWaitMs: 50 }));
  configure(account());
  const checking = Promise.withResolvers();
  fake.probe = async a => { await checking.promise; return evidence(a, { paidFallbackDisabled: false }); };
  const running = assert.rejects(execute(), { statusCode: 503 });
  assert.deepEqual(await gateway.prepare(chat, initial), { accountId: 'a' });
  const queued = assert.rejects(execute(), { statusCode: 503 });
  checking.resolve();
  await running;
  await queued;
  assert.equal(submissions.length, 0);
});

test('preparation pins identity even before a first conversation is saved', async t => {
  const { gateway, configure, execute, submissions } = setup(t);
  configure(account());
  await gateway.prepare(chat, initial);
  configure(account('a', { identity: 'replacement' }));
  await assert.rejects(execute(), { statusCode: 503 });
  configure(account('alias', { identity: 'opaque-a' }));
  await assert.rejects(gateway.prepare(chat, initial), { statusCode: 503 });
  assert.deepEqual(submissions, []);
});

test('serializes a single account while another can submit and a queued request must recheck', async t => {
  const { configure, fake, execute, probes, submissions } = setup(t);
  configure(account(), account('b'));
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let spent = false;
  fake.probe = a => evidence(a, { paidFallbackDisabled: !spent });
  fake.execute = async a => {
    if (a.id === 'a') {
      started.resolve();
      await gate.promise;
      spent = true;
    }
    return response(1);
  };
  const first = execute();
  await started.promise;
  const second = execute();
  const rejected = assert.rejects(second, { statusCode: 503 });
  try {
    const other = await execute(initial, 'b');
    assert.equal(other.turnId, 'turn-1');
    assert.deepEqual(probes, ['a', 'b']);
  } finally {
    gate.resolve();
  }
  await first;
  await rejected;
  assert.deepEqual(probes, ['a', 'b', 'a']);
  assert.deepEqual(submissions.map(s => s.id), ['a', 'b']);
});

test('restart restores the native conversation, enforces account ownership and detects competing turns', async t => {
  const { gateway, configure, execute, fake, submissions, open } = setup(t);
  configure(account(), account('b'));
  const first = await execute(initial, 'b');
  assert.notEqual(first.conversationId, first.externalConversationId);
  assert.equal(first.parentTurnId, null);
  await gateway.close();
  const reopened = open();
  const reply = Object.freeze({
    operation: 'continue', conversationId: first.conversationId, expectedTurnId: first.turnId,
    requestId: 'next', prompt: 'More',
  });
  await assert.rejects(reopened.prepare(chat, { ...reply, accountId: 'a' }), { statusCode: 404 });
  await assert.rejects(reopened.prepare(chat, { ...reply, conversationId: 'missing' }), { statusCode: 404 });
  await assert.rejects(execute(reply, 'a'), { statusCode: 404 });
  await assert.rejects(execute({ ...reply, expectedTurnId: 'stale' }, 'a'), { statusCode: 404 });
  assert.deepEqual(await reopened.prepare(chat, reply), { accountId: 'b' });
  fake.execute = () => response(2, { externalConversationId: first.externalConversationId, extra: 'private' });
  const [second, stale] = await Promise.allSettled([
    execute(reply, 'b'), execute({ ...reply, requestId: 'other' }, 'b'),
  ]);
  assert.equal(stale.reason.statusCode, 409);
  assert.deepEqual(second.value, {
    ...response(2), conversationId: first.conversationId, parentTurnId: first.turnId,
    externalConversationId: first.externalConversationId,
  });
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1].input.externalConversationId, first.externalConversationId);
  assert.equal(submissions[1].input.expectedTurnId, first.turnId);
  assert.equal(reply.externalConversationId, undefined);
  await assert.rejects(reopened.prepare(chat, reply), { statusCode: 409 });
});

test('provider failures are redacted and uncertain submissions stay blocked across restart', async t => {
  const { gateway, execute, configure, fake, open, submissions } = setup(t);
  configure(account());
  fake.execute = () => { throw Object.assign(new Error('private'), { remoteState: 'notStarted' }); };
  await assert.rejects(execute(), { message: /did not start/, remoteState: 'notStarted' });
  fake.execute = () => { throw new Error('private'); };
  await assert.rejects(execute(), { message: /needs reconciliation/, remoteState: 'unknown' });
  await gateway.close();
  const restarted = open();
  await assert.rejects(restarted.prepare(chat, initial), { statusCode: 503 });
  assert.deepEqual(await restarted.availableTools(), []);
  assert.equal(submissions.length, 2);
});

test('probe denials retain only fixed diagnostics during listing, admission and execution', async t => {
  const { gateway, execute, configure, fake, submissions } = setup(t);
  configure(account());
  const denied = new BrowserPermissionError('probe', 'evaluate');
  denied.message = 'private browser response';
  fake.probe = () => { throw denied; };
  const diagnostic = 'BrowserSkill permission_denied during probe (evaluate).';
  assert.equal((await gateway.describe()).accounts[0].reason, diagnostic);
  assert.equal(gateway.admissionDiagnostic(chat, initial), diagnostic);
  await assert.rejects(gateway.prepare(chat, initial), { message: diagnostic, remoteState: 'notStarted' });
  await assert.rejects(execute(), { message: diagnostic, remoteState: 'notStarted' });
  assert.equal(submissions.length, 0);
  fake.probe = () => { throw Object.assign(new Error('private'), { code: 'permission_denied', phase: 'probe', action: 'evaluate' }); };
  gateway.invalidate();
  assert.equal((await gateway.describe()).accounts[0].reason, 'Account probe failed');
  assert.equal(gateway.admissionDiagnostic(chat, initial), undefined);
  denied.phase = 'private browser data';
  fake.probe = () => { throw denied; };
  gateway.invalidate();
  assert.equal((await gateway.describe()).accounts[0].reason, 'BrowserSkill permission_denied.');
});

test('invalid chat results never overwrite the previous conversation', async t => {
  const { execute, configure, fake, gateway } = setup(t);
  const invalid = [
    { externalConversationId: 'foreign' }, { model: 'different' }, { text: ' ' },
    { turnId: '' }, { turnId: 'turn-1' },
  ];
  configure(...invalid.map((_, i) => account(String(i))));
  for (const [index, changes] of invalid.entries()) {
    const id = String(index);
    fake.execute = () => response(1);
    const first = await execute(initial, id);
    fake.execute = () => response(2, { externalConversationId: first.externalConversationId, ...changes });
    const reply = { ...initial, operation: 'continue', conversationId: first.conversationId, expectedTurnId: first.turnId };
    await assert.rejects(execute(reply, id), /reconciliation/);
    await assert.rejects(gateway.prepare(chat, reply), { statusCode: 503 });
  }
});

test('closing aborts pending probes and closes the provider once', async t => {
  const { gateway, configure, fake, submissions } = setup(t);
  configure(account());
  let closed = 0;
  fake.close = () => { closed++; };
  fake.probe = async (a, { signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return evidence(a);
  };
  const pending = assert.rejects(gateway.prepare(chat, initial));
  await setImmediate();
  await Promise.all([gateway.close(), gateway.close(), pending]);
  assert.equal(closed, 1);
  assert.deepEqual(submissions, []);
});

test('production registry provides all 13 modules but publishes only eligible chat operations', {
  skip: !existsSync(new URL('../src/gemini/contracts.js', import.meta.url)) && 'Requires integrated contracts',
}, async t => {
  const { createGemini } = await import('../src/gemini/index.js');
  const { gateway, configure, execute, fake } = setup(t, createGemini);
  assert.equal(gateway.tools.length, 13);
  for (const tool of gateway.tools) {
    assert.equal(tool.pool, 'gemini');
    z.toJSONSchema(tool.inputSchema, { io: 'input' });
  }
  configure(account('a', { verified: { [chat]: ['new'] } }));
  const tools = await gateway.availableTools();
  assert.deepEqual(tools.map(tool => tool.name), [chat]);
  await assert.rejects(gateway.prepare(chat, { ...initial, conversationId: 'invalid' }), { statusCode: 400 });
  await gateway.prepare(chat, initial);
  const first = await execute();
  configure(account());
  const reply = {
    operation: 'continue', prompt: 'More', requestId: 'next',
    conversationId: first.conversationId, expectedTurnId: first.turnId,
  };
  assert.deepEqual(await gateway.prepare(chat, reply), { accountId: 'a' });
  fake.execute = () => response(2, { externalConversationId: first.externalConversationId });
  assert.equal((await execute(reply)).parentTurnId, first.turnId);
});

test('offline maintenance requires the exclusive service lock, exact IDs and explicit confirmation', async t => {
  const { home, gateway, execute, configure, fake, open, submissions } = setup(t);
  configure(account(), account('b'));
  fake.execute = () => { throw new Error('uncertain'); };
  await assert.rejects(execute());
  await assert.rejects(execute(initial, 'b', { taskId: 'other' }));
  await gateway.close();

  function run(...args) {
    return spawnSync(process.execPath, ['src/gemini/access/pending.js', ...args], {
      env: { ...process.env, GAM_HOME: home }, encoding: 'utf8', timeout: 5000,
    });
  }
  const confirmation = '--confirm-reconciled';
  const release = ['release', 'a', 't', confirmation];
  const lock = new DatabaseSync(path.join(home, 'instance-lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.match(run('list').stderr, /exclusive lock/);
    assert.match(run(...release).stderr, /exclusive lock/);
  } finally {
    lock.close();
  }

  assert.equal(run('release', 'a', 't').status, 1);
  assert.equal(run('release', 'b', 't', confirmation).status, 1);
  assert.equal(run('release', 'a', 'other', confirmation).status, 1);
  assert.deepEqual(JSON.parse(run('list').stdout), [
    { accountId: 'a', taskId: 't' }, { accountId: 'b', taskId: 'other' },
  ]);
  assert.deepEqual(JSON.parse(run(...release).stdout), { accountId: 'a', taskId: 't', released: true });
  assert.equal(run(...release).status, 1);
  assert.deepEqual(JSON.parse(run('list').stdout), [{ accountId: 'b', taskId: 'other' }]);
  const restarted = open();
  assert.deepEqual(await restarted.prepare(chat, initial), { accountId: 'a' });
  await assert.rejects(restarted.prepare(chat, { ...initial, accountId: 'b' }));
  assert.equal(submissions.length, 2);
});
