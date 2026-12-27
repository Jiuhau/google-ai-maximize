import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { nextLook } from '../src/gemini/access/media-follow.js';
import { conversations } from '../src/gemini/access/conversations.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { outputs } from '../src/gemini/access/materials.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { longrunFollows, longrunOperations } from '../src/gemini/longrun/registry.js';
import { scheduleRequest, scheduleResult, scheduleView, zoned } from '../src/gemini/longrun/schedule.js';
import { tasksNotConnected } from '../src/gemini/longrun/tasks-link.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const identity = 'c'.repeat(64);

// A worker with real pipes over a tiny remote world kept in remote.json.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME, logFile = path.join(home, 'log.jsonl'), worldFile = path.join(home, 'remote.json');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const world = JSON.parse(fs.readFileSync(worldFile, 'utf8'));
    const save = () => { fs.writeFileSync(worldFile + '.w', JSON.stringify(world)); fs.renameSync(worldFile + '.w', worldFile); };
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const fail = (code, remoteState) => process.stdout.write(JSON.stringify({ ok: false,
      error: { code, remoteState, retryable: false, message: 'x' } }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.research': ['run', 'followUp', 'status', 'get'],
          'gemini.podcast': ['generate', 'get'], 'gemini.agent': ['start', 'status', 'get'],
          'gemini.schedule': ['create', 'list', 'get', 'update', 'pause', 'resume', 'delete'] },
        windows: [{ kind: '5h', remainingPercent: world.quota }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: world.paid !== true, checkedAt: now, expiresAt: now + 10000 });
    }
    const input = request.input, op = input.operation;
    fs.appendFileSync(logFile, JSON.stringify({ action: request.action, input,
      ...(request.shared && { shared: true }) }) + '\\n');
    // A read beside the account that finds it needs the account to itself.
    if (request.shared && world.needsTurn) return fail('ACCOUNT_BUSY', 'notStarted');
    // A generation that runs until the test lets it go.
    if (world.hold && op === 'start') {
      return setTimeout(function wait() {
        if (!fs.existsSync(path.join(home, 'go'))) return setTimeout(wait, 20);
        emit({ externalConversationId: 'c_agent', state: 'running' });
      }, 20);
    }
    if (request.action === 'podcast') {
      const base = { externalId: input.externalId || 'r_' + input.requestId,
        externalConversationId: input.externalConversationId, turnId: 'rc_9' };
      const gaveUp = { ...base, state: 'failed', notice: '出了点问题。请重试。' };
      if (op === 'generate') return emit(world.failure === 'at once' ? gaveUp : { ...base, state: 'generating' });
      if (world.failure) return emit(gaveUp);
      world.reads = (world.reads || 0) + 1;
      save();
      if (world.reads < world.ready) return emit({ ...base, state: 'generating' });
      const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A audio-bytes and padding here')]);
      fs.writeFileSync(path.join(request.stagingDir, 'audio-overview.m4a'), bytes);
      return emit({ ...base, state: 'done', durationMs: 61000, mimeType: 'audio/mp4', files: [{ name: 'audio-overview.m4a',
        sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] });
    }
    if (request.action === 'agent') {
      const base = { externalConversationId: 'c_agent', turnId: 'rc_a' };
      if (op === 'start') return emit({ externalConversationId: 'c_agent', state: 'running' });
      const steps = [{ stepId: 's1', summary: '查找天气', evidenceRefs: ['Google Search'] }];
      if (world.agent === 'running') return emit({ ...base, state: 'running', steps });
      if (world.agent === 'failed') return emit({ ...base, state: 'failed', notice: '没有进入任务模式。' });
      if (world.agent === 'confirm') return emit({ ...base, state: 'needsConfirmation', cancelled: true, notice: '要发邮件', steps });
      return emit({ ...base, state: 'completed', summary: '今天晴。', steps });
    }
    // Google keeps a repeat rule but no next run, and the wording of an end date never reaches it.
    const timed = input => input.repeat
      ? { timeZone: input.repeat.timeZone, epoch: null,
          repeat: Object.fromEntries(Object.entries(input.repeat).filter(([key]) => key !== 'endDate')) }
      : { timeZone: input.when.timeZone, epoch: input.when.epoch, repeat: null };
    const view = task => {
      const versionId = crypto.createHash('sha256').update(JSON.stringify(task)).digest('hex').slice(0, 32);
      return { externalId: 't-1', externalConversationId: 'c_task', title: task.title || '喝水提醒', prompt: task.prompt,
        timeZone: task.timeZone, epoch: task.epoch, state: task.state, versionId,
        ...(task.repeat && { repeat: task.repeat }) };
    };
    const done = task => emit(task ? { ...view(task), state: 'done', taskState: task.state }
      : { externalId: 't-1', state: 'done', taskState: 'deleted', versionId: 'd'.repeat(32) });
    if (op === 'read') return input.externalId ? done(world.task)
      : emit({ state: 'done', schedules: world.task ? [view(world.task)] : [] });
    if (op === 'create') {
      world.pendingTask = { prompt: input.prompt, ...timed(input), state: 'active' };
      save();
      return emit({ state: 'pending', externalConversationId: 'c_task', ...(world.notice && { notice: world.notice }) });
    }
    if (op === 'finish') {
      world.finishes = (world.finishes || 0) + 1;
      if (world.nothing) { save(); return emit({ state: input.final ? 'failed' : 'pending' }); }
      if (world.never || world.finishes < 2) { save(); return emit({ state: 'pending' }); }
      world.task = world.pendingTask;
      save();
      return done(world.task);
    }
    if (world.ignore) return fail('WRITE_REJECTED', 'completed');
    if (op === 'delete') delete world.task;
    if (op === 'pause') world.task.state = 'paused';
    if (op === 'resume') world.task.state = 'active';
    if (op === 'update') Object.assign(world.task, timed(input), input.title ? { title: input.title } : {});
    save();
    done(world.task);
  });
`;

function fixture(t, world = {}, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-longrun-'));
  const file = join(home, 'remote.json');
  writeFileSync(file, JSON.stringify({ quota: 50, ready: 1, ...world }));
  const update = fields => {
    writeFileSync(file + '.new', JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...fields }));
    renameSync(file + '.new', file);
  };
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  const operations = { 'gemini.chat': ['new', 'continue'], 'gemini.research': ['get'], ...longrunOperations };
  for (const [name, ops] of Object.entries(operations)) {
    account.verified[name] = [...ops];
    for (const op of ops) account.acceptance[name + '.' + op] = {
      binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const direct = createDirectProvider(home, { settleDelayMs: 5,
    spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct, longPollMs: 5, ...options });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  store.setEnabled('tool', 'gemini.podcast', true);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function run(name, input) {
    const { id } = await tasks.submit(name, input);
    for (const deadline = Date.now() + 60000; Date.now() < deadline; await delay(10)) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) return task;
    }
    assert.fail('Task did not finish');
  }
  // Synthetic local approval row, as test/pool-consent.test.js does. Hash built independently.
  function approve(name, input) {
    const sort = value => Array.isArray(value) ? value.map(sort) : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
    const digest = createHash('sha256').update(JSON.stringify(sort({ accountId: 'alpha', name, input }))).digest('hex');
    const db = new DatabaseSync(join(home, 'consent.sqlite'));
    db.exec('CREATE TABLE IF NOT EXISTS consents (requestId TEXT PRIMARY KEY, digest TEXT NOT NULL, alias TEXT NOT NULL UNIQUE,'
      + ' issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1)))');
    db.prepare('INSERT INTO consents (requestId,digest,alias,issuedAt,expiresAt) VALUES (?,?,?,?,?)')
      .run(input.requestId, digest, 'alias-' + input.requestId, Date.now() - 1000, Date.now() + 60000);
    db.close();
    return run(name, input);
  }
  // A research this service already finished.
  function research() {
    const db = conversations(home);
    db.bind(account);
    const result = db.finish({ account, name: 'gemini.research', input: { operation: 'run' }, readOnly: true,
      outputs: outputs(), refs: [], result: { externalId: 'c_research', externalConversationId: 'c_research',
        researchState: 'completed', reportText: '报告', sources: [], citations: [], groundingUnavailable: true } });
    db.close();
    return result.researchId;
  }
  const sends = () => log().filter(row => !['read', 'finish'].includes(row.input.operation));
  return { home, run, approve, research, log, sends, update, tasks };
}

const tomorrow = () => zoned(Math.floor(Date.now() / 86_400_000) * 86_400 + 90_000, 'Asia/Shanghai');

describe('direct podcast, schedule and agent', { concurrency: 3 }, () => {
test('two scheduled tasks are created one after the other', async t => {
  const f = fixture(t);
  const create = requestId => f.approve('gemini.schedule', { operation: 'create', accountId: 'alpha', requestId, kind: 'chat',
    prompt: '喝水', timing: { timeZone: 'Asia/Shanghai', mode: 'once', runAt: tomorrow() } });
  const tasks = await Promise.all([create('one'), create('two')]);
  assert.equal(tasks[0].status, 'succeeded', tasks[0].error);
  const order = f.log().filter(row => ['create', 'finish'].includes(row.input.operation)).map(row => row.input.requestId);
  assert.deepEqual([order.indexOf('two') > order.lastIndexOf('one'), new Set(order).size], [true, 2]);
});

// An agent start that keeps its account until the file `go` appears.
async function held(f) {
  const generation = f.approve('gemini.agent', { operation: 'start', requestId: 'long', goal: '查天气' });
  while (!f.log().some(row => row.input.operation === 'start')) await delay(10);
  return { generation, finish: () => writeFileSync(join(f.home, 'go'), '') };
}

test('lookups return within seconds while a long generation holds the account', async t => {
  const f = fixture(t, { hold: true, task: { prompt: '喝水', timeZone: 'Asia/Shanghai', epoch: 4102444800, state: 'active' } });
  const idle = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.equal(idle.status, 'succeeded', idle.error);
  assert.equal(f.log().at(-1).shared, undefined); // a free account is read as before
  const long = await held(f);
  const started = Date.now();
  const list = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.equal(list.status, 'succeeded', list.error);
  // Two looks at one object at the same time must both be recorded.
  const get = () => f.run('gemini.schedule', { operation: 'get', scheduleId: list.result.schedules[0].scheduleId });
  for (const task of await Promise.all([get(), get()])) assert.equal(task.status, 'succeeded', task.error);
  assert.ok(Date.now() - started < 20_000);
  assert.deepEqual(f.log().filter(row => row.input.operation === 'read').slice(1).map(row => row.shared), [true, true, true]);
  assert.equal(f.tasks.list().find(task => task.requestId === 'long').status, 'running');
  long.finish();
  await long.generation;
});

test('a lookup that needs the account to itself takes its turn', async t => {
  const f = fixture(t, { hold: true, needsTurn: true });
  const long = await held(f);
  const { id } = await f.tasks.submit('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  while (!f.log().some(row => row.shared)) await delay(10);
  await delay(100);
  assert.equal(f.tasks.getTask(id).status, 'running');
  long.finish();
  await long.generation;
  while (f.tasks.getTask(id).status === 'running') await delay(10);
  assert.equal(f.tasks.getTask(id).status, 'succeeded', f.tasks.getTask(id).error);
  assert.equal(f.log().at(-1).shared, undefined);
});

test('schedule requests keep the wall clock of an explicit zone and refuse what cannot be kept', () => {
  const create = (timing, extra = {}) => scheduleRequest({ operation: 'create', requestId: 'r', kind: 'chat', prompt: 'p', timing, ...extra });
  const made = create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-12-23T09:30:00+08:00' });
  assert.deepEqual(made.when, { date: [2099, 12, 23], time: [9, 30], timeZone: 'Asia/Shanghai',
    epoch: Date.parse('2099-12-23T01:30:00Z') / 1000 });
  assert.equal(zoned(made.when.epoch, 'Asia/Tokyo'), '2099-12-23T10:30:00+09:00');
  for (const refused of [
    create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2000-01-01T09:00:00+08:00' }),
    create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-12-23T09:00:30+08:00' }),
    create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-12-23T09:00:00+08:00' }, { kind: 'tasks' }),
    create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-12-23T09:00:00+08:00' }, { constraints: 'x' }),
  ]) assert.equal(refused, undefined);
});

test('a repeat rule travels in the web client s own vocabulary, and a one-off request is untouched', () => {
  const create = timing => scheduleRequest({ operation: 'create', requestId: 'r', kind: 'chat', prompt: 'p', timing });
  const rule = timing => create({ timeZone: 'Asia/Shanghai', ...timing }).repeat;
  assert.deepEqual(rule({ mode: 'hourly', minute: 30 }),
    { mode: 'hourly', timeZone: 'Asia/Shanghai', minute: 30 });
  assert.deepEqual(rule({ mode: 'daily', localTime: '09:00' }),
    { mode: 'daily', timeZone: 'Asia/Shanghai', hour: 9 });
  // Days are sorted so the same week always produces the same request.
  assert.deepEqual(rule({ mode: 'weekly', localTime: '00:00', weekdays: [5, 1, 3] }),
    { mode: 'weekly', timeZone: 'Asia/Shanghai', hour: 0, weekdays: [1, 3, 5] });
  assert.deepEqual(rule({ mode: 'monthly', localTime: '10:00', dayOfMonth: 15 }),
    { mode: 'monthly', timeZone: 'Asia/Shanghai', hour: 10, dayOfMonth: 15 });
  assert.deepEqual(rule({ mode: 'yearly', localTime: '09:00', month: 5, dayOfMonth: 26 }),
    { mode: 'yearly', timeZone: 'Asia/Shanghai', hour: 9, month: 5, dayOfMonth: 26 });
  // An end date is the last run's own clock time on that day, as the web client writes it.
  assert.deepEqual(rule({ mode: 'daily', localTime: '09:00', endDate: '2027-01-26' }),
    { mode: 'daily', timeZone: 'Asia/Shanghai', hour: 9,
      endEpoch: Date.parse('2027-01-26T09:00:00+08:00') / 1000, endDate: '2027-01-26' });
  assert.deepEqual(rule({ mode: 'hourly', minute: 15, endDate: '2027-01-26' }),
    { mode: 'hourly', timeZone: 'Asia/Shanghai', minute: 15,
      endEpoch: Date.parse('2027-01-26T23:15:00+08:00') / 1000, endDate: '2027-01-26' });
  // A zone whose offset changes during the year still gets the clock time it asked for.
  assert.deepEqual(rule({ mode: 'daily', localTime: '09:00', timeZone: 'Europe/Berlin', endDate: '2027-07-01' }).endEpoch,
    Date.parse('2027-07-01T09:00:00+02:00') / 1000);
  // Nothing about a one-off request changes: still a when, and no repeat.
  const once = create({ timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-12-23T09:30:00+08:00' });
  assert.deepEqual(Object.keys(once).sort(), ['operation', 'prompt', 'requestId', 'when']);
});

test('podcast from a research report waits and delivers the audio file', async t => {
  const f = fixture(t, { ready: 3 });
  const researchId = f.research();
  const task = await f.run('gemini.podcast', { operation: 'generate', researchId, requestId: 'one' });
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.result.podcastState, 'completed');
  assert.equal(task.result.durationMs, 61000);
  const [artifact] = task.result.artifacts;
  assert.match(readFileSync(artifact.path, 'utf8'), /audio-bytes/);
  assert.equal(artifact.mimeType, 'audio/mp4');
  assert.deepEqual(f.sends().map(row => row.input.externalConversationId), ['c_research']);
  const again = await f.run('gemini.podcast', { operation: 'get', podcastId: task.result.podcastId });
  assert.equal(again.status, 'succeeded', again.error);
  assert.equal(again.result.podcastState, 'completed');
});

test('podcast options that cannot be honoured never reach the worker', async t => {
  const f = fixture(t);
  const researchId = f.research();
  // Refused at admission, or by the adapter while a probe is pending.
  await f.run('gemini.podcast', { operation: 'generate', researchId, requestId: 'one', style: '轻松' })
    .then(task => assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted']), () => {});
  assert.deepEqual(f.sends(), []);
});

for (const failure of ['at once', 'while generating']) {
  test('a podcast Google gives up on ' + failure + ' fails clearly and leaves the account free', async t => {
    const f = fixture(t, { failure });
    const input = { operation: 'generate', researchId: f.research(), requestId: 'one' };
    const task = await f.run('gemini.podcast', input);
    assert.equal(task.status, 'failed');
    assert.equal(task.remoteState, 'completed');
    assert.match(task.error, /没能生成.*出了点问题.*不会自动重发/);
    // The same requestId returns the same record without sending again.
    assert.equal((await f.run('gemini.podcast', input)).id, task.id);
    assert.equal(f.sends().length, 1);
    f.update({ failure: false });
    const next = await f.run('gemini.podcast', { ...input, requestId: 'two' });
    assert.equal(next.status, 'succeeded', next.error);
    assert.equal(f.sends().length, 2);
  });
}

test('a podcast still not there when the wait ends is undecided, not sent again and can be read back', async t => {
  assert.equal(longrunFollows['gemini.podcast'].waitMs, 15 * 60_000);
  const f = fixture(t, { ready: 1e9 }, { longWaitMs: 300 });
  const input = { operation: 'generate', researchId: f.research(), requestId: 'one' };
  const task = await f.run('gemini.podcast', input);
  assert.deepEqual([task.status, task.remoteState, task.retryable, task.result],
    ['interrupted', 'unknown', false, undefined]);
  assert.match(task.error, /超过 15 分钟仍未生成，通常已经失败，可稍后用 get 回读确认.*不要重发/);
  const { podcastId, podcastState } = task.progress;
  assert.equal(podcastState, 'generating');
  assert.match(task.error, new RegExp('podcastId=' + podcastId));
  assert.equal((await f.run('gemini.podcast', input)).id, task.id);
  assert.equal(f.sends().length, 1);
  assert.equal(task.recovery.state, 'fetching');
  assert.equal((await f.tasks.checkPending(task.id)).outcome, 'pending');
  f.update({ ready: 0 });
  assert.equal((await f.tasks.checkPending(task.id)).outcome, 'done');
  const done = f.tasks.getTask(task.id);
  assert.deepEqual([done.status, done.result.podcastState, done.result.podcastId], ['succeeded', 'completed', podcastId]);
  assert.deepEqual(f.tasks.lostReplies(), []);
  const read = await f.run('gemini.podcast', { operation: 'get', podcastId });
  assert.equal(read.status, 'succeeded', read.error);
  assert.equal(read.result.podcastState, 'completed');
});

test('looks at a running result are close together at first and never exceed the limit', () => {
  const after = (seconds, limit = 20_000) => Math.round(nextLook(Date.now() - seconds * 1000, limit) / 1000);
  assert.deepEqual([0, 20, 60, 600].map(seconds => after(seconds)), [5, 5, 10, 20]);
  assert.equal(nextLook(Date.now(), 5), 5);
});

test('scheduled task: create reconciled from the list, then every change', async t => {
  const f = fixture(t);
  const timing = { timeZone: 'Asia/Shanghai', mode: 'once', runAt: tomorrow() };
  const created = await f.approve('gemini.schedule', { operation: 'create', accountId: 'alpha', requestId: 'c', kind: 'chat',
    prompt: '提醒我喝水', timing });
  assert.equal(created.status, 'succeeded', created.error);
  assert.deepEqual(created.result.timing, timing);
  assert.equal(created.result.state, 'active');
  assert.equal(f.log().filter(row => row.input.operation === 'finish').length, 2);
  assert.equal(f.sends().length, 1);
  const { scheduleId } = created.result;

  const listed = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.equal(listed.status, 'succeeded', listed.error);
  assert.deepEqual(listed.result.schedules.map(row => [row.scheduleId, row.nextRunAt]), [[scheduleId, timing.runAt]]);

  let versionId = listed.result.schedules[0].versionId;
  const change = async (operation, requestId, extra = {}) => {
    const task = await f.approve('gemini.schedule', { operation, requestId, scheduleId, expectedVersionId: versionId, ...extra });
    assert.equal(task.status, 'succeeded', task.error);
    versionId = task.result.versionId;
    return task.result;
  };
  const later = { timeZone: 'Asia/Shanghai', mode: 'once', runAt: timing.runAt.replace('T09:00', 'T10:15') };
  assert.deepEqual((await change('update', 'u', { changes: { timing: later } })).timing, later);
  assert.equal((await change('pause', 'p')).nextRunAt, null);
  assert.equal((await change('resume', 'r')).nextRunAt, later.runAt);
  assert.equal((await change('delete', 'd')).state, 'deleted');
  const empty = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.deepEqual(empty.result.schedules, []);
});

test('a repeating reminder is created, listed, retimed, paused and deleted', async t => {
  const f = fixture(t);
  const timing = { timeZone: 'Asia/Shanghai', mode: 'daily', localTime: '09:00' };
  const created = await f.approve('gemini.schedule', { operation: 'create', accountId: 'alpha', requestId: 'c',
    kind: 'chat', prompt: '提醒我喝水', timing });
  assert.equal(created.status, 'succeeded', created.error);
  assert.deepEqual(created.result.timing, timing);
  // A repeat rule has no stored next run, and the worker is told the rule, never an instant.
  assert.equal(created.result.nextRunAt, null);
  const [sent] = f.log().filter(row => row.input.operation === 'create');
  assert.deepEqual(sent.input.repeat, { mode: 'daily', timeZone: 'Asia/Shanghai', hour: 9 });
  assert.equal(sent.input.when, undefined);

  const { scheduleId } = created.result;
  const listed = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.deepEqual(listed.result.schedules[0].timing, timing);
  let versionId = listed.result.schedules[0].versionId;
  const change = async (operation, requestId, extra = {}) => {
    const task = await f.approve('gemini.schedule', { operation, requestId, scheduleId, expectedVersionId: versionId, ...extra });
    assert.equal(task.status, 'succeeded', task.error);
    versionId = task.result.versionId;
    return task.result;
  };
  const weekly = { timeZone: 'Asia/Shanghai', mode: 'weekly', localTime: '21:00', weekdays: [2, 4], endDate: '2027-01-26' };
  assert.deepEqual((await change('update', 'u', { changes: { timing: weekly } })).timing, weekly);
  assert.equal((await change('pause', 'p')).state, 'paused');
  assert.deepEqual((await change('resume', 'r')).timing, weekly);
  // A title-only change keeps the rule the task already has.
  assert.deepEqual((await change('t', 'x', { operation: 'update', changes: { title: '新标题' } })).timing, weekly);
  assert.equal((await change('delete', 'd')).state, 'deleted');
});

test('a one-off reminder whose time has gone by can still be renamed', async t => {
  // Every write carries the whole timing, so keeping the time it already has means writing an
  // instant that has passed. Refusing that would make the task unnameable for ever.
  const epoch = Math.floor(Date.now() / 60_000) * 60 - 3600;
  const f = fixture(t, { task: { prompt: '提醒我喝水', timeZone: 'Asia/Shanghai', epoch, state: 'active' } });
  const listed = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  const [{ scheduleId, versionId }] = listed.result.schedules;
  const renamed = await f.approve('gemini.schedule', { operation: 'update', requestId: 'x',
    scheduleId, expectedVersionId: versionId, changes: { title: '新标题' } });
  assert.equal(renamed.status, 'succeeded', renamed.error);
  assert.equal(renamed.result.title, '新标题');
  assert.equal(Date.parse(renamed.result.nextRunAt), epoch * 1000);
});

test('schedule writes need local consent, and an ignored write is not reported as done', async t => {
  const f = fixture(t, { ignore: true,
    task: { prompt: 'p', timeZone: 'Asia/Shanghai', epoch: 4_000_000_000, state: 'active' } });
  const listed = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  const [{ scheduleId, versionId }] = listed.result.schedules;
  const input = { operation: 'delete', requestId: 'd', scheduleId, expectedVersionId: versionId };
  const denied = await f.run('gemini.schedule', input);
  assert.equal(denied.status, 'failed');
  assert.deepEqual(f.sends(), []);
  const ignored = await f.approve('gemini.schedule', { ...input, requestId: 'e' });
  assert.equal(ignored.status, 'failed');
  assert.equal(ignored.remoteState, 'completed');
});

test('a time that has gone by can still be recognised, but not requested', () => {
  const past = { operation: 'update', requestId: 'r', externalId: 't', expectedVersionId: 'v',
    changes: { timing: { timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2020-01-01T09:00:00+08:00' } } };
  assert.equal(scheduleRequest(past), undefined);
  assert.deepEqual(scheduleRequest(past, undefined, { past: true }).when.date, [2020, 1, 1]);
});

test('a repeating task reports its rule and admits it has no stored next run', () => {
  class error extends Error {
    constructor(code, state) {
      super(code);
      Object.assign(this, { code, remoteState: state });
    }
  }
  const row = (repeat, extra = {}) => ({ externalId: 't-1', versionId: 'a'.repeat(32), state: 'active',
    title: 'x', prompt: 'p', timeZone: 'Asia/Shanghai', epoch: null, repeat, ...extra });
  const weekly = { mode: 'weekly', timeZone: 'Asia/Shanghai', hour: 9, weekdays: [1, 3, 5], endEpoch: null };
  const view = scheduleView(row(weekly), error, 'notStarted');
  assert.deepEqual(view.timing, { timeZone: 'Asia/Shanghai', mode: 'weekly', localTime: '09:00', weekdays: [1, 3, 5] });
  assert.equal(view.nextRunAt, null);
  assert.equal(view.scheduledAt, undefined);
  // Gemini keeps a next run on a rule it built itself, and it is reported when it is there.
  const worked = scheduleView(row(weekly, { epoch: Date.parse('2099-12-23T09:00:00+08:00') / 1000 }), error, 'x');
  assert.equal(worked.nextRunAt, '2099-12-23T09:00:00+08:00');
  assert.deepEqual(worked.timing, view.timing);
  // The end instant is reported as the day it falls on in the task's own zone.
  const ending = scheduleView(row({ ...weekly, endEpoch: Date.parse('2027-01-26T09:00:00+08:00') / 1000 }), error, 'notStarted');
  assert.equal(ending.timing.endDate, '2027-01-26');
  // A listing never hides a rule, while a one-off task's listing is unchanged: no timing.
  assert.deepEqual(scheduleResult({ ...row(weekly), state: 'done', taskState: 'active' }, error, 'x').timing, view.timing);
  const single = { ...row(null), epoch: Date.parse('2099-12-23T09:00:00+08:00') / 1000, state: 'done', taskState: 'active' };
  assert.equal(scheduleResult(single, error, 'x').timing, undefined);
  assert.equal(scheduleResult(single, error, 'x').nextRunAt, '2099-12-23T09:00:00+08:00');
  // A zone Google did not keep, or an unreadable rule, is never passed off as the answer.
  assert.throws(() => scheduleView(row({ ...weekly, timeZone: 'Asia/Tokyo' }), error, 'x'), { code: 'INVALID_RESPONSE' });
  assert.throws(() => scheduleView(row(null), error, 'x'), { code: 'INVALID_RESPONSE' });
});

test('a creation that never shows up stays unresolved and is not resent', async t => {
  const f = fixture(t, { never: true });
  const create = requestId => f.approve('gemini.schedule', { operation: 'create', accountId: 'alpha', requestId,
    kind: 'chat', prompt: 'p', timing: { timeZone: 'Asia/Shanghai', mode: 'once', runAt: tomorrow() } });
  const first = await create('one');
  assert.equal(first.status, 'interrupted');
  assert.equal(first.remoteState, 'unknown');
  await assert.rejects(create('two'));
  assert.equal(f.sends().length, 1);
});

test('a reply asking to connect Google Tasks is explained and the account is avoided until it succeeds', async t => {
  const f = fixture(t, { nothing: true, notice: '首先，您需要连接至 Google Tasks，以打开该扩展' });
  const create = (requestId, extra) => f.approve('gemini.schedule', { operation: 'create', requestId, kind: 'chat',
    prompt: 'p', timing: { timeZone: 'Asia/Shanghai', mode: 'once', runAt: tomorrow() }, ...extra });
  const first = await create('one', { accountId: 'alpha' });
  assert.equal(first.status, 'failed');
  assert.equal(first.remoteState, 'completed');
  assert.match(first.error, /^TASKS_NOT_CONNECTED: 账号 alpha .*额度不退/);
  assert.match(first.error, /Google Tasks is not connected .*account alpha\. No task was created/);
  // Naming it again is answered from the record: nothing is sent.
  await assert.rejects(create('two', { accountId: 'alpha' }), /TASKS_NOT_CONNECTED/);
  assert.equal(f.sends().length, 1);
  // Reading stays available.
  assert.equal((await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' })).status, 'succeeded');
  f.update({ nothing: false, notice: undefined });
  assert.equal((await runAccountsCli(['tasks-reset', 'alpha'], { home: f.home, stdout() {}, stderr() {} })), 0);
  const retried = await create('three', { accountId: 'alpha' });
  assert.equal(retried.status, 'succeeded', retried.error);
});

test('only a request to connect Google Tasks counts, in Chinese or English', () => {
  for (const text of ['首先，您需要连接至 Google Tasks，以打开该扩展', 'To create reminders, first connect Google Tasks.',
    'You need to turn on the Google Tasks app.', '請先啟用 Google 工作']) assert.equal(tasksNotConnected(text), true, text);
  for (const text of ['已创建。', 'I added it to Google Tasks.', '请先连接网络。', 'Please connect your calendar.', undefined]) {
    assert.equal(tasksNotConnected(text), false, String(text));
  }
});

test('agent runs to a result with steps', async t => {
  const f = fixture(t);
  const task = await f.approve('gemini.agent', { operation: 'start', requestId: 'a', goal: '查天气', accountId: 'alpha' });
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.result.agentState, 'completed');
  assert.equal(task.result.summary, '今天晴。');
  assert.equal(task.result.steps.length, 1);
  const status = await f.run('gemini.agent', { operation: 'status', agentId: task.result.agentId });
  assert.equal(status.status, 'succeeded', status.error);
});

test('an agent task still running when the wait ends is undecided, then fetched in the background', async t => {
  assert.equal(longrunFollows['gemini.agent'].waitMs, 30 * 60_000);
  const f = fixture(t, { agent: 'running' }, { longWaitMs: 100 });
  const input = { operation: 'start', requestId: 'a', goal: '查天气', accountId: 'alpha' };
  const task = await f.approve('gemini.agent', input);
  assert.deepEqual([task.status, task.remoteState, task.retryable, task.result],
    ['interrupted', 'unknown', false, undefined]);
  const { agentId, agentState } = task.progress;
  assert.equal(agentState, 'running');
  assert.match(task.error, /任务还在进行。 稍后用 agentId 执行 get 或 status 回读，不要重发。/);
  assert.match(task.error, new RegExp('agentId=' + agentId));
  assert.equal(task.recovery.state, 'fetching');
  assert.equal((await f.tasks.checkPending(task.id)).outcome, 'pending');
  assert.equal(f.tasks.getTask(task.id).status, 'interrupted');
  f.update({ agent: undefined });
  assert.equal((await f.tasks.checkPending(task.id)).outcome, 'done');
  const done = f.tasks.getTask(task.id);
  assert.deepEqual([done.status, done.result.agentState, done.result.summary], ['succeeded', 'completed', '今天晴。']);
  assert.equal(done.result.agentId, agentId);
  assert.equal(f.sends().length, 1);
});

test('an agent task Google gives up on fails, while reading it back still succeeds', async t => {
  const f = fixture(t, { agent: 'failed' });
  const task = await f.approve('gemini.agent', { operation: 'start', requestId: 'a', goal: '查天气', accountId: 'alpha' });
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed']);
  assert.match(task.error, /没能完成这个多步任务（Gemini 回复：没有进入任务模式。）.*agentId=/);
  assert.deepEqual(f.tasks.lostReplies(), []);
  const read = await f.run('gemini.agent', { operation: 'status', agentId: task.progress.agentId });
  assert.equal(read.status, 'succeeded', read.error);
  assert.equal(read.result.agentState, 'failed');
});

test('agent step that needs confirmation is reported and never confirmed', async t => {
  const f = fixture(t, { agent: 'confirm' });
  const task = await f.approve('gemini.agent', { operation: 'start', requestId: 'a', goal: '发邮件', accountId: 'alpha' });
  assert.deepEqual([task.status, task.remoteState, task.retryable, task.result], ['failed', 'completed', false, undefined]);
  const { agentId, agentState } = task.progress;
  assert.equal(agentState, 'cancelled');
  assert.match(task.error, /^任务停在需要确认的步骤，已取消（任务对话已删除），未执行任何对外动作。（Gemini 回复：要发邮件）/);
  assert.match(task.error, new RegExp('agentId=' + agentId));
  assert.deepEqual(f.tasks.lostReplies(), []);
  assert.equal(f.sends().length, 1);
});

test('a confirmation step found by the background read fails the task the same way', async t => {
  const f = fixture(t, { agent: 'running' }, { longWaitMs: 100 });
  const { id } = await f.approve('gemini.agent', { operation: 'start', requestId: 'a', goal: '发邮件', accountId: 'alpha' });
  f.update({ agent: 'confirm' });
  assert.equal((await f.tasks.checkPending(id)).outcome, 'failed');
  const task = f.tasks.getTask(id);
  assert.deepEqual([task.status, task.remoteState, task.recovery, task.progress.agentState],
    ['failed', 'completed', undefined, 'cancelled']);
  assert.match(task.error, /停在需要确认的步骤，已取消.*未执行任何对外动作/);
  assert.equal(f.sends().length, 1);
});

test('paid fallback keeps every send back while reads stay available', async t => {
  const f = fixture(t, { paid: true,
    task: { prompt: 'p', timeZone: 'Asia/Shanghai', epoch: 4_000_000_000, state: 'active' } });
  const listed = await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  assert.equal(listed.status, 'succeeded', listed.error);
  await assert.rejects(f.approve('gemini.agent', { operation: 'start', requestId: 'a', goal: 'g', accountId: 'alpha' }));
  assert.deepEqual(f.sends(), []);
});
});
