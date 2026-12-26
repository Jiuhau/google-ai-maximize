import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runAccountsCli } from '../src/accounts-cli.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { annotateAuto, autoCleanupSettings, autoCleanupStatus, autoCleanupSummary, defaultDelayMinutes,
  maxDelayMinutes, notSentDelayMinutes, perRound, retryDelaysMinutes, setAutoCleanup, sweepAutoCleanup,
  watchAutoCleanup } from '../src/gemini/auto-cleanup.js';
import { planCleanup } from '../src/gemini/cleanup.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const identity = 'e'.repeat(64);
const minute = 60_000;
const main = fileURLToPath(new URL('../src/main.js', import.meta.url));

// The same stand-in worker the manual cleanup tests use: it logs everything it is sent.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const world = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    const input = request.input;
    fs.appendFileSync(path.join(home, 'log.jsonl'), JSON.stringify({ action: request.action, input }) + '\\n');
    if (request.action === 'chat') {
      return emit({ text: '好', externalConversationId: input.externalConversationId || 'c_' + input.requestId,
        turnId: 'rc_' + input.requestId, model: input.model });
    }
    if (world.busy) {
      return process.stdout.write(JSON.stringify({ ok: false,
        error: { code: 'ACCOUNT_BUSY', remoteState: 'notStarted', retryable: false, message: 'busy' } }) + '\\n');
    }
    emit({ conversations: input.conversations.map(item => ({ id: item.id, status: world.status?.[item.id] || 'deleted' })) });
  });
`;

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-autoclean-'));
  const world = fields => writeFileSync(join(home, 'remote.json'), JSON.stringify(fields));
  world({});
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  for (const [name, ops] of Object.entries({ 'gemini.chat': ['new', 'continue'] })) {
    account.verified[name] = ops;
    for (const op of ops) account.acceptance[name + '.' + op] = {
      binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const direct = createDirectProvider(home,
    { spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function chat(requestId) {
    const { id } = await tasks.submit('gemini.chat', { operation: 'new', prompt: '测试 ' + requestId, requestId });
    for (const deadline = Date.now() + 30000; Date.now() < deadline; await delay(10)) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) {
        assert.equal(task.status, 'succeeded', task.error);
        return task;
      }
    }
    assert.fail('Task did not finish');
  }
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const deletions = () => log().filter(entry => entry.action === 'delete').flatMap(entry => entry.input.conversations);
  const sql = (file, statement, ...values) => {
    const db = new DatabaseSync(join(home, file), { timeout: 5000 });
    try { return db.prepare(statement).all(...values); } finally { db.close(); }
  };
  // A task and the two receipt files of one send, as the service leaves them.
  function sent(taskId, tool, operation, { after, status = 'succeeded', ...fields } = {}) {
    store.save({ id: taskId, tool, status, accountId: 'alpha', createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), input: { operation, prompt: taskId }, ...fields });
    if (after === undefined) return;
    const file = join(home, 'gemini-receipts', createHash('sha256').update(taskId).digest('hex'));
    mkdirSync(join(home, 'gemini-receipts'), { recursive: true });
    writeFileSync(file + '.json', JSON.stringify({ taskId, externalConversationId: null }));
    writeFileSync(file + '.remote.json', JSON.stringify({ taskId, externalConversationId: after }));
  }
  const accountsCli = async (...args) => {
    let printed;
    const code = await runAccountsCli(args, { home, stdout: text => { printed = text; }, stderr: () => {} });
    return { code, value: printed === undefined ? undefined : JSON.parse(printed) };
  };
  // What the sweep would do right now, without doing it.
  const auto = (now = Date.now()) => annotateAuto(home, planCleanup(home), { now });
  const states = plan => Object.fromEntries(plan.conversations.map(item => [item.id, item.auto?.state]));
  const sweep = (now = Date.now()) => sweepAutoCleanup(home, tasks.removeConversations, { now });
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [main, 'cleanup', ...args],
      { env: { ...process.env, GAM_HOME: home, NODE_NO_WARNINGS: '1' } });
    return JSON.parse(stdout);
  };
  return { home, world, tasks, store, chat, log, deletions, sql, sent, accountsCli, auto, states, sweep, cli };
}

test('the sweep is off until it is turned on, and off it reads, queues and sends nothing', async t => {
  const f = await fixture(t);
  await f.chat('one');
  assert.deepEqual(autoCleanupStatus(f.home), { autoCleanup: 'off', deleteAfterMinutes: defaultDelayMinutes });
  assert.deepEqual(await f.accountsCli('autoclean-status'),
    { code: 0, value: { autoCleanup: 'off', deleteAfterMinutes: 1440 } });

  const before = readdirSync(f.home).sort();
  // Long past any delay: still nothing, because the setting is what decides.
  assert.deepEqual(await f.sweep(Date.now() + 30 * 24 * 60 * minute), { autoCleanup: 'off' });
  assert.deepEqual(f.deletions(), [], 'nothing is sent while it is off');
  assert.deepEqual(readdirSync(f.home).sort(), before, 'and nothing is written');
  assert.equal(existsSync(join(f.home, 'gemini-auto-cleanup.json')), false);
  assert.equal(existsSync(join(f.home, 'gemini-auto-cleanup-state.json')), false);
  assert.equal(f.sql('gemini.sqlite', 'SELECT * FROM removals').length, 0);

  // The listing says the same, and no line carries a queue of its own.
  const plan = f.auto();
  assert.deepEqual(f.states(plan), { c_one: undefined });
  assert.deepEqual(autoCleanupSummary(f.home, plan), { autoCleanup: 'off', deleteAfterMinutes: 1440 });

  // Turning it off again while it is already off leaves no file behind either.
  assert.deepEqual(await f.accountsCli('autoclean-off'),
    { code: 0, value: { autoCleanup: 'off', deleteAfterMinutes: 1440 } });
  assert.deepEqual(readdirSync(f.home).sort(), before);
});

test('on, and once the delay has passed, the service deletes what it opened', async t => {
  const f = await fixture(t);
  const task = await f.chat('one');
  assert.deepEqual(await f.accountsCli('autoclean-on'),
    { code: 0, value: { autoCleanup: 'on', deleteAfterMinutes: 1440 } });

  // The default day has not passed, so it only waits, and says when its turn comes.
  const queued = f.auto();
  assert.equal(queued.conversations[0].auto.state, 'queued');
  assert.match(queued.conversations[0].auto.dueAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.deepEqual(autoCleanupSummary(f.home, queued),
    { autoCleanup: 'on', deleteAfterMinutes: 1440, due: 0, queued: 1, gaveUp: 0,
      nextDueAt: queued.conversations[0].auto.dueAt });
  assert.deepEqual(await f.sweep(), { autoCleanup: 'on', deleted: 0, failed: 0, skipped: 0 });
  assert.deepEqual(f.deletions(), []);

  const later = Date.now() + 1441 * minute;
  assert.deepEqual(f.states(f.auto(later)), { c_one: 'due' });
  assert.deepEqual(await f.sweep(later), { autoCleanup: 'on', deleted: 1, failed: 0, skipped: 0 });
  assert.deepEqual(f.deletions(), [{ id: 'c_one', turnIds: ['rc_one'], attempted: false }]);
  assert.equal(f.sql('gemini.sqlite', 'SELECT * FROM removals')[0].deletedAt !== null, true);
  // The same record a manual deletion leaves: the task keeps its own result.
  assert.equal(f.tasks.getTask(task.id).conversationDeleted.externalConversationId, 'c_one');
  assert.equal(f.tasks.getTask(task.id).result.text, '好');
  assert.deepEqual(f.states(f.auto(later)), { c_one: undefined });

  // A second round has nothing left to do and sends nothing.
  assert.deepEqual(await f.sweep(later), { autoCleanup: 'on', deleted: 0, failed: 0, skipped: 0 });
  assert.equal(f.deletions().length, 1);
});

test('the delay counts from the last thing done in the conversation', async t => {
  const f = await fixture(t);
  await f.chat('one');
  assert.deepEqual(await f.accountsCli('autoclean-after', '60'),
    { code: 0, value: { autoCleanup: 'off', deleteAfterMinutes: 60 } });
  await f.accountsCli('autoclean-on');
  const due = () => Date.parse(f.auto().conversations[0].auto.dueAt);
  const firstDue = due();
  assert.ok(firstDue - Date.now() > 55 * minute && firstDue - Date.now() <= 60 * minute, String(firstDue));

  // A follow-up two hours later moves the deadline out with it: a caller still using the
  // conversation must not lose it an hour after the first message.
  f.sent('later', 'gemini.chat', 'continue', { updatedAt: new Date(Date.now() + 120 * minute).toISOString(),
    result: { externalConversationId: 'c_one', turnId: 'rc_later' } });
  assert.ok(due() - firstDue > 115 * minute, String(due() - firstDue));
  assert.deepEqual(await f.sweep(firstDue + minute), { autoCleanup: 'on', deleted: 0, failed: 0, skipped: 0 });
  assert.deepEqual(f.deletions(), []);
  assert.deepEqual(await f.sweep(due() + minute), { autoCleanup: 'on', deleted: 1, failed: 0, skipped: 0 });
});

test('reminders, agent runs and anything unsettled are never swept', async t => {
  const f = await fixture(t);
  await f.chat('one');
  f.sent('reminder', 'gemini.schedule', 'create', { after: 'c_reminder' });
  f.sent('agent', 'gemini.agent', 'start', { after: 'c_agent',
    result: { agentId: 'a1', agentState: 'completed' } });
  // A request whose outcome was never settled: Google may yet have done something there.
  f.sent('unsure', 'gemini.image', 'generate', { after: 'c_unsure', status: 'interrupted',
    remoteState: 'unknown' });
  // Plainly failed, with nothing to fetch: that one is swept like any other.
  f.sent('refused', 'gemini.image', 'generate', { after: 'c_refused', status: 'failed',
    remoteState: 'completed', error: 'Gemini 没有生成' });
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');

  const plan = f.auto();
  assert.deepEqual(f.states(plan),
    { c_one: 'due', c_reminder: 'never', c_agent: 'never', c_unsure: 'never', c_refused: 'due' });
  const reasons = Object.fromEntries(plan.conversations.map(item => [item.id, item.auto.reason]));
  assert.match(reasons.c_reminder, /gemini\.schedule/);
  assert.match(reasons.c_agent, /gemini\.agent/);
  assert.match(reasons.c_unsure, /结果不明/);
  await f.sweep();
  assert.deepEqual(f.deletions().map(item => item.id).sort(), ['c_one', 'c_refused']);
});

test('whatever the manual rules refuse to delete, the sweep leaves waiting', async t => {
  const f = await fixture(t);
  await f.chat('one');
  // A result that was made but never fetched: the manual command skips it, and so does this.
  f.sent('image', 'gemini.image', 'generate', { after: 'c_image' });
  const db = new DatabaseSync(join(f.home, 'gemini.sqlite'), { timeout: 5000 });
  try {
    db.prepare('INSERT INTO objects (id, accountId, tool, externalId, metadata) VALUES (?,?,?,?,?)')
      .run('obj', 'alpha', 'gemini.image', 'c_image',
        JSON.stringify({ externalConversationId: 'c_image', undelivered: true }));
  } finally { db.close(); }
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');

  const plan = f.auto();
  assert.deepEqual(f.states(plan), { c_one: 'due', c_image: 'waiting' });
  assert.match(plan.conversations.find(item => item.id === 'c_image').auto.reason, /成品还没取到本机/);
  await f.sweep();
  assert.deepEqual(f.deletions().map(item => item.id), ['c_one']);
});

test('a deletion that fails is tried again later, then given up on', async t => {
  const f = await fixture(t);
  await f.chat('one');
  f.world({ status: { c_one: 'stillPresent' } });
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');

  let now = Date.now();
  for (let attempt = 1; attempt <= retryDelaysMinutes.length; attempt++) {
    assert.deepEqual(await f.sweep(now), { autoCleanup: 'on', deleted: 0, failed: 1, skipped: 0 },
      'attempt ' + attempt);
    assert.equal(f.deletions().length, attempt);
    const waiting = f.auto(now).conversations[0].auto;
    if (attempt < retryDelaysMinutes.length) {
      assert.equal(waiting.state, 'queued');
      assert.equal(waiting.attempts, attempt);
      // Nothing more goes out until the backoff is over.
      await f.sweep(now + retryDelaysMinutes[attempt - 1] * minute - minute);
      assert.equal(f.deletions().length, attempt, 'no retry before its time');
      now += retryDelaysMinutes[attempt - 1] * minute;
    }
  }
  const final = f.auto(now + 30 * 24 * 60 * minute).conversations[0].auto;
  assert.equal(final.state, 'gaveUp');
  assert.equal(final.attempts, retryDelaysMinutes.length);
  assert.match(final.reason, /不再重试/);
  await f.sweep(now + 30 * 24 * 60 * minute);
  assert.equal(f.deletions().length, retryDelaysMinutes.length, 'it stops trying');
  // Every round of it is on record locally, with Google's own words for why.
  const state = JSON.parse(readFileSync(join(f.home, 'gemini-auto-cleanup-state.json'), 'utf8'));
  assert.equal(Object.values(state.entries)[0].attempts, retryDelaysMinutes.length);
  assert.match(Object.values(state.entries)[0].reason, /回读时对话还在/);
  assert.deepEqual(state.lastSweep.failed, 1);
});

test('a conversation the rules turn down waits longer each round, and is left alone in the end', async t => {
  const f = await fixture(t);
  await f.chat('one');
  // Deleted on the web already, or carried on with there: the worker reads it and does nothing.
  f.world({ status: { c_one: 'unreadable' } });
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');

  let now = Date.now();
  for (let attempt = 1; attempt <= retryDelaysMinutes.length; attempt++) {
    assert.deepEqual(await f.sweep(now), { autoCleanup: 'on', deleted: 0, failed: 0, skipped: 1 },
      'attempt ' + attempt);
    assert.equal(f.deletions().length, attempt);
    // It must not be asked about again a minute later: that would be a round trip every minute.
    await f.sweep(now + minute);
    assert.equal(f.deletions().length, attempt, 'no retry a minute later');
    now += retryDelaysMinutes[attempt - 1] * minute;
  }
  const final = f.auto(now).conversations[0].auto;
  assert.equal(final.state, 'gaveUp');
  assert.match(final.lastFailure, /读不到这个对话/);
  await f.sweep(now);
  assert.equal(f.deletions().length, retryDelaysMinutes.length, 'it stops asking');
});

test('a round that never reached Google waits, but is not counted against the conversation', async t => {
  const f = await fixture(t);
  await f.chat('one');
  f.world({ busy: true });
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');

  let now = Date.now();
  // Far more rounds than it takes to give up on a real failure: the account is simply in use.
  for (let round = 1; round <= retryDelaysMinutes.length + 3; round++) {
    assert.deepEqual(await f.sweep(now), { autoCleanup: 'on', deleted: 0, failed: 1, skipped: 0 },
      'round ' + round);
    const waiting = f.auto(now).conversations[0].auto;
    assert.equal(waiting.state, 'queued', 'round ' + round);
    assert.equal(waiting.attempts, undefined);
    assert.match(waiting.lastFailure, /ACCOUNT_BUSY/);
    // It waits before trying again, rather than asking every minute.
    await f.sweep(now + minute);
    now += notSentDelayMinutes * minute;
  }
  // Once the account is free again the very next round deletes it.
  f.world({});
  assert.deepEqual(await f.sweep(now), { autoCleanup: 'on', deleted: 1, failed: 0, skipped: 0 });
});

test('the sweep judges again behind the account queue, and drops what no longer qualifies', async t => {
  const f = await fixture(t);
  await f.chat('one');
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');
  const ids = { ids: ['c_one'] };

  // Turned off while the batch waited its turn: nothing is sent.
  await f.accountsCli('autoclean-off');
  const off = await f.tasks.removeConversations(ids, { auto: true, now: Date.now() });
  assert.equal(off.conversations[0].status, 'skipped');
  assert.match(off.conversations[0].reason, /自动清理被关掉/);
  assert.equal(f.deletions().length, 0);

  // Worked on again while it waited, so the delay has not passed after all: still nothing.
  await f.accountsCli('autoclean-on');
  await f.accountsCli('autoclean-after', '60');
  const early = await f.tasks.removeConversations(ids, { auto: true, now: Date.now() });
  assert.equal(early.conversations[0].status, 'skipped');
  assert.match(early.conversations[0].reason, /还没到自动删除的时间/);
  assert.equal(f.deletions().length, 0);

  // A deletion asked for by hand is not held to any of this.
  const byHand = await f.tasks.removeConversations(ids);
  assert.equal(byHand.conversations[0].status, 'deleted');
  assert.equal(f.deletions().length, 1);
});

test('one round deletes no more than its batch, the rest wait for the next', async t => {
  const f = await fixture(t);
  // One real send first: it is what binds the account to this service's records.
  await f.chat('one');
  for (let index = 0; index < perRound + 2; index++) f.sent('t' + index, 'gemini.image', 'generate', { after: 'c_' + index });
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');
  assert.equal(f.auto().conversations.filter(item => item.auto.state === 'due').length, perRound + 3);

  assert.deepEqual(await f.sweep(), { autoCleanup: 'on', deleted: perRound, failed: 0, skipped: 0 });
  assert.equal(f.deletions().length, perRound);
  assert.deepEqual(await f.sweep(), { autoCleanup: 'on', deleted: 3, failed: 0, skipped: 0 });
  assert.equal(f.deletions().length, perRound + 3);
});

test('the setting survives being read back, and refuses a delay out of range', async t => {
  const f = await fixture(t);
  assert.deepEqual(setAutoCleanup(f.home, { enabled: true, delayMinutes: 0 }),
    { autoCleanup: 'on', deleteAfterMinutes: 0 });
  assert.deepEqual(autoCleanupSettings(f.home), { enabled: true, delayMinutes: 0 });
  // Turning it off keeps a delay that is not the default one.
  assert.deepEqual(setAutoCleanup(f.home, { enabled: false }), { autoCleanup: 'off', deleteAfterMinutes: 0 });
  assert.deepEqual(setAutoCleanup(f.home, { delayMinutes: defaultDelayMinutes }),
    { autoCleanup: 'off', deleteAfterMinutes: defaultDelayMinutes });
  assert.equal(existsSync(join(f.home, 'gemini-auto-cleanup.json')), false, 'the default is no file at all');

  for (const minutes of [-1, 1.5, maxDelayMinutes + 1, '60', null]) {
    assert.throws(() => setAutoCleanup(f.home, { delayMinutes: minutes }), /延时/, String(minutes));
  }
  for (const args of [['autoclean-after'], ['autoclean-after', '-1'], ['autoclean-after', '10081'],
    ['autoclean-after', '1.5'], ['autoclean-after', '60', 'extra'], ['autoclean-on', 'alpha']]) {
    assert.equal((await f.accountsCli(...args)).code, 1, args.join(' '));
  }
  assert.deepEqual(await f.accountsCli('autoclean-after', '10080'),
    { code: 0, value: { autoCleanup: 'off', deleteAfterMinutes: 10080 } });
  // A damaged settings file falls back to off, never to deleting.
  writeFileSync(join(f.home, 'gemini-auto-cleanup.json'), '{ not json');
  assert.deepEqual(autoCleanupSettings(f.home), { enabled: false, delayMinutes: defaultDelayMinutes });
});

test('the preview says what is queued and when, and stays as it was while off', async t => {
  const f = await fixture(t);
  await f.chat('one');
  f.sent('reminder', 'gemini.schedule', 'create', { after: 'c_reminder' });
  const off = await f.cli();
  assert.deepEqual(off.autoCleanup, 'off');
  assert.deepEqual(off.deleteAfterMinutes, 1440);
  assert.equal(off.conversations.some(item => item.auto), false, 'no line is queued while it is off');
  assert.deepEqual(Object.keys(off.conversations[0]).filter(key => !['id', 'account', 'createdAt', 'tools',
    'prompt', 'status', 'reason'].includes(key)), [], 'and nothing else is added to a line');

  await f.accountsCli('autoclean-on');
  const on = await f.cli();
  assert.equal(on.autoCleanup, 'on');
  assert.equal(on.queued, 1);
  assert.equal(on.due, 0);
  assert.match(on.nextDueAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  const lines = Object.fromEntries(on.conversations.map(item => [item.id, item.auto]));
  assert.equal(lines.c_one.state, 'queued');
  assert.equal(lines.c_one.dueAt, on.nextDueAt);
  assert.equal(lines.c_reminder.state, 'never');
  // A preview still deletes nothing, automatic sweep or not.
  assert.deepEqual(f.deletions(), []);
});

test('the background watch sweeps on its own and stops when closed', async t => {
  const f = await fixture(t);
  await f.chat('one');
  await f.accountsCli('autoclean-after', '0');
  await f.accountsCli('autoclean-on');
  const watch = watchAutoCleanup(f.home, f.tasks.removeConversations, { everyMs: 20 });
  t.after(() => watch.close());
  for (const deadline = Date.now() + 10000; Date.now() < deadline && !f.deletions().length; await delay(20));
  assert.deepEqual(f.deletions().map(item => item.id), ['c_one']);
  watch.close();
  const seen = f.log().length;
  await delay(100);
  assert.equal(f.log().length, seen, 'a closed watch sweeps no more');
});
