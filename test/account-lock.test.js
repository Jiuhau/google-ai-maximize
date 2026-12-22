// How long a request keeps its account: only until Google has the message.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A worker with real pipes. A request whose text contains HOLD names its conversation at once and
// finishes only when the file `go-<action>-<operation>` appears. SILENT ones never name it early.
// Files `hold-`, `silent-` and `lost-<operation>` do the same to requests without a text.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), input = request.input || {}, op = input.operation || 'probe';
    const log = event => fs.appendFileSync(path.join(home, 'log.jsonl'),
      JSON.stringify({ event, at: Date.now(), account: request.accountId, action: request.action, op, id: input.requestId }) + '\\n');
    const lock = path.join(home, 'lock-' + request.accountId);
    try { fs.mkdirSync(lock); } catch { log('collision'); }
    const free = () => { try { fs.rmdirSync(lock); } catch {} };
    const emit = result => { free(); log('end'); process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n'); };
    if (request.action === 'probe') {
      const now = Date.now(), quota = JSON.parse(fs.readFileSync(path.join(home, 'quota.json'), 'utf8'))[request.accountId];
      free();
      return process.stdout.write(JSON.stringify({ ok: true, result: { identity: (request.accountId === 'a' ? 'a' : 'b').repeat(64),
        authenticated: true, model: 'Auto', capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.canvas': ['create', 'get'],
          'gemini.research': ['run', 'followUp', 'status', 'get'] },
        windows: [{ kind: '5h', remainingPercent: quota }, { kind: 'week', remainingPercent: quota }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 14000 } }) + '\\n');
    }
    if (request.action === 'reconcile') return emit(op === 'release' ? { outcome: 'released' } : { outcome: 'absent', complete: true });
    log('start');
    const cid = input.externalConversationId || 'c_' + input.requestId, text = input.prompt || '';
    const asked = (word, file) => text.includes(word) || fs.existsSync(path.join(home, file + '-' + op));
    const slow = asked('HOLD', 'hold');
    if (request.early && !asked('SILENT', 'silent')) {
      free();
      process.stdout.write(JSON.stringify({ event: 'opened', externalConversationId: cid }) + '\\n');
      log('opened');
    }
    if (slow) while (!fs.existsSync(path.join(home, 'go-' + request.action + '-' + op))) await new Promise(r => setTimeout(r, 15));
    if (asked('LOST', 'lost')) { log('end'); process.exit(1); }
    if (request.action === 'canvas') {
      const bytes = Buffer.from('<button>0</button>');
      fs.writeFileSync(path.join(request.stagingDir, 'canvas.html'), bytes);
      return emit({ externalConversationId: cid, state: 'done', turnId: 'rc_1', kind: 'code', requestedKind: 'app', language: 'html',
        files: [{ name: 'canvas.html', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] });
    }
    if (request.action === 'research') {
      const plan = { externalConversationId: cid, planId: 'rc_1', planText: '计划' };
      if (op === 'plan') return emit({ ...plan, turnId: 'rc_1', researchState: 'awaitingConfirmation' });
      if (op === 'confirm') return emit({ externalConversationId: cid, turnId: 'rc_2', researchState: 'researching' });
      return emit({ ...plan, turnId: 'rc_2', researchState: 'completed', reportText: '报告',
        sources: [{ sourceId: '1', title: '来源', url: 'https://a.example/1' }], citations: [{ sourceId: '1', answerSpan: '报告' }] });
    }
    emit({ text: '好', externalConversationId: cid, turnId: 'rc_' + crypto.randomUUID().slice(0, 8), model: 'Auto' });
  });
`;

function fixture(t, quotas = { a: 50 }) {
  const home = mkdtempSync(join(tmpdir(), 'gam-account-lock-'));
  writeFileSync(join(home, 'quota.json'), JSON.stringify(quotas));
  const accounts = Object.keys(quotas).map(id => {
    const account = { id, transport: 'gemini-webapi', identity: id.repeat(64), enabled: true, acceptance: {},
      verified: { 'gemini.chat': ['new', 'continue'], 'gemini.canvas': ['create', 'get'],
        'gemini.research': ['run', 'followUp', 'status', 'get'] } };
    for (const [name, ops] of Object.entries(account.verified)) for (const op of ops) {
      account.acceptance[name + '.' + op] = { binding: acceptanceBinding(account, name, op), record: 'offline',
        confirmedAt: new Date().toISOString() };
    }
    return account;
  });
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const direct = createDirectProvider(home, { settleDelayMs: 5,
    spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct, researchPollMs: 20 });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  async function until(check, what) {
    for (const deadline = Date.now() + 40_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out: ' + what);
  }
  return {
    home, tasks, log, until,
    file: name => writeFileSync(join(home, name), ''),
    drop: name => rmSync(join(home, name)),
    chat: (id, fields = {}) => tasks.submit('gemini.chat', { operation: 'new', prompt: '短', requestId: id, ...fields }),
    canvas: (id, prompt = 'HOLD', fields = {}) =>
      tasks.submit('gemini.canvas', { operation: 'create', kind: 'app', prompt, requestId: id, ...fields }),
    event: (id, event) => until(() => log().find(row => row.id === id && row.event === event), id + ' ' + event),
    done: ({ id }) => until(() => {
      const task = tasks.getTask(id);
      return !['queued', 'running'].includes(task.status) && task;
    }, 'task ' + id),
    pending(table = 'pending') {
      const db = new DatabaseSync(join(home, 'gemini.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT * FROM ' + table).all(); } finally { db.close(); }
    },
  };
}

describe('account lock', { concurrency: 3 }, () => {
test('a short request runs while a long reply on the same account is still open', async t => {
  const f = fixture(t);
  const long = await f.canvas('long');
  await f.event('long', 'opened');
  const begun = Date.now();
  const short = await f.done(await f.chat('short'));
  assert.equal(short.status, 'succeeded', short.error);
  assert.ok((await f.event('short', 'start')).at - begun < 5000);
  const open = f.tasks.getTask(long.id);
  assert.equal(open.status, 'running');
  assert.equal(open.progress.externalConversationId, 'c_long');
  assert.deepEqual(f.pending(), []);
  f.file('go-canvas-create');
  const finished = await f.done(long);
  assert.equal(finished.status, 'succeeded', finished.error);
  assert.equal(finished.result.content, '<button>0</button>');
  assert.equal(f.log().some(row => row.event === 'collision'), false);
});

test('deep research gives the account back during the plan and again after confirming', async t => {
  const f = fixture(t);
  f.file('hold-plan');
  f.file('hold-confirm');
  const run = await f.tasks.submit('gemini.research', { operation: 'run', topic: '主题', requestId: 'r' });
  const step = (op, event) => f.until(() => f.log().find(row => row.op === op && row.event === event), op + ' ' + event);
  await step('plan', 'opened');
  assert.equal((await f.done(await f.chat('one'))).status, 'succeeded');
  assert.equal(f.log().some(row => row.op === 'confirm'), false);
  f.file('go-research-plan');
  await step('confirm', 'opened');
  assert.equal((await f.done(await f.chat('two'))).status, 'succeeded');
  assert.deepEqual(f.pending(), []);
  f.file('go-research-confirm');
  const task = await f.done(run);
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.result.researchState, 'completed');
  assert.equal(f.log().filter(row => row.op === 'confirm' && row.event === 'start').length, 1);
  assert.equal(f.log().some(row => row.event === 'collision'), false);
});

test('before Google has the message the next request waits and says for what', async t => {
  const f = fixture(t);
  const long = await f.canvas('long', 'HOLD SILENT');
  await f.event('long', 'start');
  const next = await f.chat('next');
  const last = await f.chat('last');
  assert.equal(next.status, 'queued');
  const reason = f.tasks.getTask(next.id).queueReason;
  assert.ok(reason.includes('账号 a 正在执行任务 ' + long.id) && reason.includes('gemini.canvas'), reason);
  assert.match(f.tasks.getTask(last.id).queueReason, /还有 1 个任务排在本任务前面/);
  assert.equal(f.tasks.list().find(task => task.id === next.id).queueReason, reason);
  assert.equal(f.log().some(row => row.id === 'next'), false);
  f.file('go-canvas-create');
  const finished = await f.done(next);
  assert.equal(finished.status, 'succeeded', finished.error);
  assert.equal(finished.queueReason, undefined);
  await f.done(last);
});

test('a new chat gives the account back once its conversation is named', async t => {
  const f = fixture(t);
  const long = await f.chat('long', { prompt: 'HOLD' });
  await f.event('long', 'opened');
  for (const id of ['second', 'third']) assert.equal((await f.done(await f.chat(id))).status, 'succeeded');
  assert.equal(f.tasks.getTask(long.id).status, 'running');
  f.file('go-chat-new');
  assert.equal((await f.done(long)).status, 'succeeded');
  assert.equal(f.log().some(row => row.event === 'collision'), false);
  assert.deepEqual(f.pending(), []);
});

test('a turn in an existing conversation keeps the account to its end', async t => {
  const f = fixture(t);
  const { result } = await f.done(await f.chat('first'));
  const reply = await f.tasks.submit('gemini.chat', { operation: 'continue', prompt: 'HOLD', requestId: 'again',
    conversationId: result.conversationId, expectedTurnId: result.turnId });
  await f.event('again', 'start');
  const next = await f.chat('next');
  await delay(300);
  assert.equal(f.tasks.getTask(next.id).status, 'queued');
  assert.equal(f.log().some(row => row.id === 'again' && row.event === 'opened'), false);
  f.file('go-chat-continue');
  assert.equal((await f.done(reply)).status, 'succeeded');
  assert.equal((await f.done(next)).status, 'succeeded');
});

test('a reply lost after Google took the message fails alone and is not sent again', async t => {
  const f = fixture(t);
  const lost = await f.done(await f.canvas('lost', 'LOST'));
  assert.deepEqual([lost.status, lost.remoteState], ['interrupted', 'unknown']);
  assert.match(lost.error, /已收到这次请求/);
  assert.equal(lost.progress.externalConversationId, 'c_lost');
  assert.deepEqual(f.pending(), []);
  assert.equal((await f.done(await f.chat('next'))).status, 'succeeded');
  assert.equal(f.log().filter(row => row.id === 'lost' && row.event === 'start').length, 1);
  // Lost before that, nobody knows whether it arrived: the account stays blocked.
  const silent = await f.done(await f.canvas('silent', 'LOST SILENT'));
  assert.equal(silent.remoteState, 'unknown');
  assert.equal(f.pending().length, 1);
});

test('a confirmation being sent is not taken for an unresolved submission, a lost one is', async t => {
  const f = fixture(t);
  for (const name of ['hold-plan', 'hold-confirm', 'silent-confirm']) f.file(name);
  const run = await f.tasks.submit('gemini.research', { operation: 'run', topic: '主题', requestId: 'r' });
  const step = (op, event) => f.until(() => f.log().find(row => row.op === op && row.event === event), op + ' ' + event);
  await step('plan', 'opened');
  // Another submission in between takes over the account and its mark.
  assert.equal((await f.done(await f.chat('one'))).status, 'succeeded');
  f.file('go-research-plan');
  await step('confirm', 'start');
  assert.deepEqual(f.pending().map(row => row.taskId), [run.id]);
  assert.deepEqual(f.tasks.pendingSubmissions(), []);
  const { accounts } = await f.tasks.describe();
  assert.equal(accounts[0].pending, undefined);
  f.file('lost-confirm');
  f.file('go-research-confirm');
  // Nobody knows whether Google got it: now it does hold the account back, under its own task.
  f.file('lost-read');
  const lost = await f.done(run);
  assert.equal(lost.remoteState, 'unknown', lost.error);
  assert.match(lost.error, /先不接新的生成/);
  assert.deepEqual(f.tasks.pendingSubmissions().map(row => row.taskId), [run.id]);
  await assert.rejects(f.chat('two'), /暂不接新的生成/);
});

test('finishing an open reply leaves the unresolved submission of a later request alone', async t => {
  const f = fixture(t);
  const long = await f.canvas('long');
  await f.event('long', 'opened');
  const lost = await f.done(await f.chat('lost', { prompt: 'LOST SILENT' }));
  assert.equal(lost.remoteState, 'unknown');
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'pending');
  f.file('go-canvas-create');
  assert.equal((await f.done(long)).status, 'succeeded');
  assert.deepEqual(f.pending().map(row => row.taskId), [lost.id]);
  assert.deepEqual(f.pending('pendingChecks').map(row => row.taskId), [lost.id]);
  await f.tasks.releasePending(lost.id);
  assert.deepEqual([f.pending(), f.pending('pendingChecks')], [[], []]);
  assert.equal((await f.done(await f.chat('next'))).status, 'succeeded');
});

test('at most three replies stay open next to the one being sent', async t => {
  const f = fixture(t);
  const open = [];
  for (const id of ['r1', 'r2', 'r3', 'r4']) {
    open.push(await f.canvas(id));
    await f.event(id, 'opened');
  }
  const next = await f.chat('next');
  await delay(300);
  assert.equal(f.tasks.getTask(next.id).status, 'queued');
  f.file('go-canvas-create');
  for (const task of [...open, next]) assert.equal((await f.done(task)).status, 'succeeded');
});

test('similar accounts: new work goes to the free one, a named account stays named', async t => {
  const f = fixture(t, { a: 60, b: 57 });
  const long = await f.canvas('long', 'HOLD SILENT');
  assert.equal(long.accountId, 'a');
  await f.event('long', 'start');
  const next = await f.chat('next');
  assert.equal(next.accountId, 'b');
  assert.equal((await f.done(next)).status, 'succeeded');
  const named = await f.chat('named', { accountId: 'a' });
  assert.deepEqual([named.accountId, named.status], ['a', 'queued']);
  f.file('go-canvas-create');
  assert.equal((await f.done(named)).status, 'succeeded');
});

test('similar accounts: a reply still open in the background also steers new work away', async t => {
  const f = fixture(t, { a: 60, b: 57 });
  const long = await f.canvas('long');
  await f.event('long', 'opened');
  assert.equal((await f.chat('next')).accountId, 'b');
  f.file('go-canvas-create');
  await f.done(long);
});

test('requests arriving together are spread, and a nearly empty account is still left alone', async t => {
  const f = fixture(t, { a: 60, b: 57 });
  const both = await Promise.all([f.chat('one'), f.chat('two')]);
  assert.deepEqual(both.map(task => task.accountId).sort(), ['a', 'b']);
  for (const task of both) assert.equal((await f.done(task)).status, 'succeeded');
  const g = fixture(t, { a: 60, b: 4 });
  const pair = await Promise.all([g.chat('one'), g.chat('two')]);
  assert.deepEqual(pair.map(task => task.accountId), ['a', 'a']);
  for (const task of pair) assert.equal((await g.done(task)).status, 'succeeded');
});
});
