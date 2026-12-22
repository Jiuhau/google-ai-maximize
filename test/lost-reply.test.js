// A reply lost after Google named its conversation is fetched again by reading that conversation.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { planCleanup } from '../src/gemini/cleanup.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createHandler } from '../src/http.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A worker with real pipes. A prompt or topic containing LOST names its conversation and then dies.
// `lost-<operation>` files do the same for requests without a text, without naming anything.
// `reconcile.json` says what a later read of the conversation finds.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw), input = request.input || {}, op = input.operation || 'probe';
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const log = () => fs.appendFileSync(path.join(home, 'log.jsonl'),
      JSON.stringify({ action: request.action, op, input }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: 'a'.repeat(64), authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.canvas': ['create', 'get'],
          'gemini.research': ['run', 'followUp', 'status', 'get'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 14000 });
    }
    log();
    const files = () => {
      const bytes = Buffer.from('<button>0</button>');
      fs.writeFileSync(path.join(request.stagingDir, 'canvas.html'), bytes);
      return [{ name: 'canvas.html', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }];
    };
    if (request.action === 'reconcile') {
      if (op === 'release') return emit({ outcome: 'released' });
      const file = path.join(home, 'reconcile.json');
      const found = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { outcome: 'absent', complete: true };
      if (found.files) { delete found.files; found.reply.files = files(); }
      return emit(found);
    }
    const cid = input.externalConversationId || 'c_' + input.requestId, text = input.prompt || '';
    if (request.action === 'research' && op === 'read') {
      return emit({ externalConversationId: cid, planId: 'rc_1', planText: '计划', turnId: 'rc_2', researchState: 'completed',
        reportText: '报告', sources: [{ sourceId: '1', title: '来源', url: 'https://a.example/1' }],
        citations: [{ sourceId: '1', answerSpan: '报告' }] });
    }
    if (request.early) process.stdout.write(JSON.stringify({ event: 'opened', externalConversationId: cid }) + '\\n');
    if (text.includes('LOST') || fs.existsSync(path.join(home, 'lost-' + op))) process.exit(1);
    emit({ text: '好', externalConversationId: cid, turnId: 'rc_' + crypto.randomUUID().slice(0, 8), model: 'Auto' });
  });
`;

const verified = { 'gemini.chat': ['new', 'continue'], 'gemini.canvas': ['create', 'get'],
  'gemini.research': ['run', 'followUp', 'status', 'get'] };

function fixture(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-lost-reply-'));
  const account = { id: 'a', transport: 'gemini-webapi', identity: 'a'.repeat(64), enabled: true, acceptance: {}, verified };
  for (const [name, ops] of Object.entries(verified)) for (const op of ops) {
    account.acceptance[name + '.' + op] = { binding: acceptanceBinding(account, name, op), record: 'offline',
      confirmedAt: new Date().toISOString() };
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  let running;
  function start() {
    const direct = createDirectProvider(home, { settleDelayMs: 5,
      spawnProcess: (python, args, spawnOptions) => spawn(process.execPath, ['-e', script], spawnOptions) });
    const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
      { loadDirect: async () => direct, researchPollMs: 20, ...options });
    const store = createStore(join(home, 'tasks.sqlite'), access.tools);
    store.interrupt();
    const tasks = createTasks(store, home, access);
    let stopped;
    running = { access, store, tasks, stop: () => stopped ??= (async () => {
      tasks.close();
      await access.close();
      store.close();
    })() };
    return running;
  }
  t.after(async () => {
    await running.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  start();
  return {
    home, log, start,
    get tasks() { return running.tasks; },
    stop: () => running.stop(),
    finds: found => writeFileSync(join(home, 'reconcile.json'), JSON.stringify(found)),
    file: name => writeFileSync(join(home, name), ''),
    async run(tool, input) {
      const { id } = await running.tasks.submit(tool, input);
      for (const deadline = Date.now() + 40_000; Date.now() < deadline; await delay(10)) {
        const task = running.tasks.getTask(id);
        if (!['queued', 'running'].includes(task.status)) return task;
      }
      assert.fail('Timed out: ' + tool);
    },
    rows(table) {
      const db = new DatabaseSync(join(home, 'gemini.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT * FROM ' + table).all(); } finally { db.close(); }
    },
  };
}

const canvas = { operation: 'create', kind: 'app', prompt: 'LOST', requestId: 'c1' };
const found = { outcome: 'done', files: true, reply: { externalConversationId: 'c_c1', state: 'done', turnId: 'rc_1',
  kind: 'code', requestedKind: 'app', language: 'html' } };
const chatReply = (cid, turnId, text = '取回的回复') => ({ outcome: 'done',
  reply: { externalConversationId: cid, turnId, text, model: 'Auto' } });
const sent = (f, action) => f.log().filter(row => row.action === action && row.op !== 'read').length;

describe('lost reply', { concurrency: 3 }, () => {
test('a lost reply is fetched from its conversation and the task succeeds with the files', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.canvas', canvas);
  assert.deepEqual([lost.status, lost.remoteState, lost.recovery.state], ['interrupted', 'unknown', 'fetching']);
  assert.match(lost.error, /后台按这个对话只读取回/);
  assert.deepEqual(f.rows('pending'), []);
  assert.deepEqual(f.tasks.lostReplies().map(row => [row.taskId, row.automatic]), [[lost.id, true]]);
  // Still fetching: cleanup leaves the conversation alone.
  const [kept] = planCleanup(f.home, { ids: ['c_c1'] }).conversations;
  assert.deepEqual([kept.status, kept.reason], ['skipped', '有结果未决的请求，先核对']);
  // Nothing found yet, and no trace is never read as "not submitted" for a named conversation.
  for (let i = 0; i < 3; i++) assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'pending');
  assert.equal(f.tasks.getTask(lost.id).recovery.checks, 3);
  f.finds(found);
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'done');
  const task = f.tasks.getTask(lost.id);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual([task.recovery, task.error, task.remoteState], [undefined, undefined, undefined]);
  assert.ok(task.reconciledAt);
  assert.ok(task.result.canvasId);
  assert.equal(readFileSync(task.result.artifacts[0].path, 'utf8'), '<button>0</button>');
  assert.deepEqual([f.rows('awaited'), f.rows('pendingChecks')], [[], []]);
  assert.equal(sent(f, 'canvas'), 1);
  const read = f.log().find(row => row.action === 'reconcile').input;
  assert.deepEqual([read.action, read.externalConversationId, read.request.requestId], ['canvas', 'c_c1', 'c1']);
});

test('a recovered first reply can be continued, and a lost follow-up is matched to its own turn', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.chat', { operation: 'new', prompt: 'LOST 一', requestId: 'n' });
  assert.equal(lost.recovery.state, 'fetching');
  f.finds(chatReply('c_n', 'rc_first'));
  await f.tasks.checkPending(lost.id);
  const first = f.tasks.getTask(lost.id);
  assert.equal(first.status, 'succeeded', first.error);
  assert.equal(first.result.text, '取回的回复');

  // The account stays blocked here: nobody else may add a turn meanwhile.
  const next = await f.run('gemini.chat', { operation: 'continue', prompt: 'LOST 二', requestId: 'n2',
    conversationId: first.result.conversationId, expectedTurnId: 'rc_first' });
  assert.deepEqual([next.status, next.recovery.state], ['interrupted', 'fetching']);
  assert.equal(f.rows('pending').length, 1);
  assert.deepEqual(f.rows('awaited'), []);
  // The turn that was already there is not this request's answer.
  f.finds(chatReply('c_n', 'rc_first'));
  await f.tasks.checkPending(next.id);
  assert.notEqual(f.tasks.getTask(next.id).status, 'succeeded');

  const second = fixture(t);
  const start = await second.run('gemini.chat', { operation: 'new', prompt: '一', requestId: 'm' });
  const reply = await second.run('gemini.chat', { operation: 'continue', prompt: 'LOST 二', requestId: 'm2',
    conversationId: start.result.conversationId, expectedTurnId: start.result.turnId });
  second.finds(chatReply('c_m', 'rc_second', '第二轮'));
  await second.tasks.checkPending(reply.id);
  const done = second.tasks.getTask(reply.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.deepEqual([done.result.text, done.result.turnId, done.result.parentTurnId, done.result.conversationId],
    ['第二轮', 'rc_second', start.result.turnId, start.result.conversationId]);
  const read = second.log().find(row => row.action === 'reconcile').input;
  assert.deepEqual([read.externalConversationId, read.request.expectedTurnId, read.request.prompt],
    ['c_m', start.result.turnId, 'LOST 二']);
});

test('after the window the outcome stays unknown and the task says where to look', async t => {
  const f = fixture(t, { lostWindowMs: 0 });
  const lost = await f.run('gemini.canvas', canvas);
  const outcomes = [];
  for (let i = 0; i < 3; i++) outcomes.push((await f.tasks.checkPending(lost.id)).outcome);
  assert.deepEqual(outcomes, ['pending', 'pending', 'abandoned']);
  const task = f.tasks.getTask(lost.id);
  assert.deepEqual([task.status, task.remoteState, task.recovery.state], ['interrupted', 'unknown', 'gaveUp']);
  assert.match(task.error, /执行 get 回读/);
  assert.match(task.error, /不要重发/);
  assert.ok(task.error.includes('canvasId=' + task.progress.canvasId));
  assert.equal(task.progress.externalConversationId, 'c_c1');
  assert.deepEqual([f.rows('awaited'), f.tasks.lostReplies()], [[], []]);
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'gone');

  // An unresolved follow-up keeps its account and its checks, but is no longer waited for.
  const chat = await f.run('gemini.chat', { operation: 'new', prompt: '一', requestId: 'n' });
  const next = await f.run('gemini.chat', { operation: 'continue', prompt: 'LOST', requestId: 'n2',
    conversationId: chat.result.conversationId, expectedTurnId: chat.result.turnId });
  for (let i = 0; i < 3; i++) await f.tasks.checkPending(next.id);
  const stalled = f.tasks.getTask(next.id);
  assert.deepEqual([stalled.status, stalled.recovery.state], ['interrupted', 'stalled']);
  assert.match(stalled.recovery.message, /Gemini 网页/);
  assert.equal(f.rows('pending').length, 1);
});

test('failing to read at all does not give up as fast as reading and finding nothing', async t => {
  const f = fixture(t, { lostWindowMs: 60_000 });
  const lost = await f.run('gemini.canvas', canvas);
  const db = new DatabaseSync(join(f.home, 'gemini.sqlite'));
  db.prepare('UPDATE awaited SET openedAt = openedAt - 120000').run();
  db.close();
  f.finds({ outcome: 'broken' });
  for (let i = 0; i < 4; i++) assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'pending');
  const { recovery } = f.tasks.getTask(lost.id);
  assert.equal(recovery.state, 'stalled');
  assert.match(recovery.message, /一直读不到/);
  f.finds({ outcome: 'absent', complete: true });
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'abandoned');
});

test('research still running when its lost reply is recovered is read on until it is done', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.research', { operation: 'run', topic: 'LOST', requestId: 'r' });
  assert.equal(lost.recovery?.state, 'fetching', lost.error);
  f.finds({ outcome: 'done', reply: { externalConversationId: 'c_r', turnId: 'rc_2', planId: 'rc_1', planText: '计划',
    researchState: 'researching' } });
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'pending');
  assert.equal(f.tasks.getTask(lost.id).status, 'interrupted');
  assert.equal(f.rows('awaited').length, 1);
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'done');
  const task = f.tasks.getTask(lost.id);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual([task.result.researchState, task.result.reportText], ['completed', '报告']);
  assert.equal(f.log().filter(row => row.action === 'reconcile').length, 1);
  assert.equal(f.log().filter(row => row.action === 'research' && row.op !== 'read').length, 1);
});

test('a restarted service goes on fetching, and the watcher does it by itself', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.canvas', canvas);
  await f.stop();
  f.start();
  assert.equal(f.tasks.getTask(lost.id).recovery.state, 'fetching');
  f.finds(found);
  f.tasks.watchPending({ everyMs: 10, delayFor: () => 0 });
  for (const deadline = Date.now() + 20_000; f.tasks.getTask(lost.id).status !== 'succeeded'; await delay(20)) {
    assert.ok(Date.now() < deadline, 'watcher did not finish the task');
  }
});

test('get --wait waits through the unknown state for the final result', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.canvas', canvas);
  const token = 'offline-test-token';
  const server = http.createServer((req, res) =>
    createHandler({ store: {}, tasks: f.tasks, mcp() {}, token })(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  writeFileSync(join(f.home, 'connection.json'),
    JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port, token }));
  const cli = (...args) => new Promise(resolve => {
    const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
    execFile(process.execPath, [main, ...args], { env: { ...process.env, GAM_HOME: f.home }, encoding: 'utf8' },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const listed = JSON.parse((await cli('pending')).stdout);
  assert.deepEqual(listed.fetching.map(row => row.taskId), [lost.id]);
  const waiting = cli('get', lost.id, '--wait', '--timeout', '30');
  await delay(1500);
  f.finds(found);
  await f.tasks.checkPending(lost.id);
  const { code, stdout, stderr } = await waiting;
  assert.equal(code, 0, stderr);
  assert.match(stderr, /后台只读取回/);
  assert.equal(JSON.parse(stdout).status, 'succeeded');
});
});
