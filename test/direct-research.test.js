import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding, accountReader, assess } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { researchResult } from '../src/gemini/direct-research.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const name = 'gemini.research';
const identity = 'a'.repeat(64);
const cid = 'c_research';
const input = { operation: 'run', topic: '更新摘要', requirements: '两段即可', requestId: 'run-1' };

// A worker with real pipes. The test owns `remote.json`; the worker only appends to its log.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  const home = process.env.GAM_HOME, logFile = path.join(home, 'log.jsonl');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\\n').map(JSON.parse) : [];
    const count = name => log.filter(row => row.op === name).length;
    const op = request.action === 'research' ? request.input.operation : request.action;
    fs.appendFileSync(logFile, JSON.stringify({ op, input: request.input }) + '\\n');
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const fail = (code, remoteState) =>
      process.stdout.write(JSON.stringify({ ok: false, error: { code, remoteState, retryable: false } }) + '\\n');
    const plan = { planId: 'rc_1', planText: '更新摘要\\n1. 检索' };
    const base = { externalConversationId: 'c_research' };
    if (op === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.research': ['run', 'followUp', 'status', 'get'] },
        windows: [{ kind: '5h', remainingPercent: count('plan') ? remote.quotaAfterPlan ?? remote.quota : remote.quota }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: remote.billing ?? true, checkedAt: now, expiresAt: now + 10000 });
    }
    if (op === 'chat') return emit({ text: '补充回答', externalConversationId: 'c_research', turnId: 'rc_3', model: 'Auto' });
    if (op === 'plan') {
      if (remote.mode === 'plan lost') return fail('UNCERTAIN', 'unknown');
      if (remote.mode === 'planning') return emit({ ...base, researchState: 'planning' });
      if (remote.mode === 'refuse') return emit({ ...base, turnId: 'rc_1', researchState: 'failed', notice: '请补充范围' });
      return emit({ ...base, ...plan, turnId: 'rc_1', researchState: 'awaitingConfirmation' });
    }
    if (op === 'confirm') {
      if (remote.mode === 'crash') process.exit(1);
      return emit({ ...base, turnId: 'rc_2', researchState: remote.mode === 'lost' ? 'unknown' : 'researching' });
    }
    const reconciling = request.action === 'reconcile';
    const turn = { ...base, ...plan, turnId: count('confirm') ? 'rc_2' : 'rc_1' };
    if (remote.failReads) return fail('ACCOUNT_BUSY', 'notStarted');
    if (!count('confirm')) {
      const waiting = { ...turn, researchState: 'awaitingConfirmation' };
      return emit(reconciling ? { outcome: 'done', reply: waiting } : waiting);
    }
    if (remote.declined) return emit({ ...turn, researchState: 'unknown', notice: '我只是一个语言模型。' });
    if (remote.ended) return emit({ ...turn, researchState: 'failed', notice: '出了点问题。' });
    if (remote.running === true || count('read') < remote.running) {
      const still = { ...turn, researchState: 'researching' };
      return emit(reconciling ? { outcome: 'done', reply: still } : still);
    }
    const reply = { ...turn, researchState: 'completed', reportText: '# 报告\\n第一项更新。 [cite: 1]',
      sources: [{ sourceId: '1', title: '来源', url: 'https://a.example/1' }],
      citations: [{ sourceId: '1', answerSpan: '第一项更新。' }] };
    emit(reconciling ? { outcome: 'done', reply } : reply);
  });
`;

function fixture(t, remote = {}, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-research-'));
  const file = join(home, 'remote.json');
  const control = { quota: 50, running: 1, ...remote };
  const update = fields => {
    writeFileSync(file + '.new', JSON.stringify(Object.assign(control, fields)));
    renameSync(file + '.new', file);
  };
  update({});
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  for (const def of ['gemini.chat', name]) {
    account.verified[def] = def === name ? ['run', 'followUp', 'status', 'get'] : ['new', 'continue'];
    for (const op of account.verified[def]) account.acceptance[def + '.' + op] = {
      binding: acceptanceBinding(account, def, op), record: 'offline', confirmedAt: new Date().toISOString() };
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const open = [];
  function boot() {
    const direct = createDirectProvider(home, { settleDelayMs: 5,
      spawnProcess: (python, args, spawnOptions) => spawn(process.execPath, ['-e', script], spawnOptions) });
    const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
      { loadDirect: async () => direct, researchPollMs: 20, ...options });
    const store = createStore(join(home, 'tasks.sqlite'), access.tools);
    store.interrupt();
    const tasks = createTasks(store, home, access);
    let closed = false;
    const service = { access, tasks, direct, async close() {
      if (closed) return;
      closed = true;
      tasks.close();
      await access.close();
      store.close();
    } };
    open.push(service);
    return service;
  }
  t.after(async () => {
    for (const service of open) await service.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, account, boot, log, update, sends: () => log().filter(r => ['plan', 'confirm', 'chat'].includes(r.op)) };
}

async function until(check, message) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(message);
}
const settled = (tasks, id) => until(() => {
  const task = tasks.getTask(id);
  return !['queued', 'running'].includes(task.status) && task;
}, 'Task did not finish');

describe('direct deep research', { concurrency: 3 }, () => {
test('run plans, confirms, waits for the report, then answers follow-ups and later reads', async t => {
  const f = fixture(t, { running: 2 });
  const { tasks } = f.boot();
  const submitted = await tasks.submit(name, input);
  const { result, status, progress } = await settled(tasks, submitted.id);
  assert.equal(status, 'succeeded');
  assert.equal(progress, undefined);
  assert.equal(result.researchState, 'completed');
  assert.equal(result.externalConversationId, cid);
  assert.equal(result.externalId, cid);
  assert.match(result.reportText, /第一项更新/);
  assert.deepEqual(result.sources, [{ sourceId: '1', title: '来源', url: 'https://a.example/1' }]);
  assert.deepEqual(result.citations, [{ sourceId: '1', answerSpan: '第一项更新。' }]);
  assert.match(result.versionId, /^sha256:/);
  assert.notEqual(result.parentVersionId, result.versionId);
  assert.match(result.planText, /检索/);
  assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm']);
  assert.equal(f.sends()[0].input.prompt, '更新摘要\n\n两段即可');
  assert.equal(f.sends()[1].input.expectedTurnId, 'rc_1');

  // The same request returns the same task. Nothing is sent again.
  assert.equal((await tasks.submit(name, input)).id, submitted.id);
  const { researchId, turnId } = result;
  const follow = await settled(tasks, (await tasks.submit(name,
    { operation: 'followUp', researchId, expectedTurnId: turnId, prompt: '补充', requestId: 'follow-1' })).id);
  assert.equal(follow.result.text, '补充回答');
  assert.equal(follow.result.turnId, 'rc_3');
  assert.equal(follow.result.researchId, researchId);
  const read = await settled(tasks, (await tasks.submit(name, { operation: 'get', researchId })).id);
  assert.equal(read.result.reportText, result.reportText);
  const state = await settled(tasks, (await tasks.submit(name, { operation: 'status', researchId })).id);
  assert.equal(state.result.researchState, 'completed');
  assert.equal(state.result.reportText, undefined);
  assert.equal(f.sends().length, 3);
});

test('waiting publishes progress, leaves the account free and tolerates failed reads', async t => {
  const f = fixture(t, { running: true });
  const { tasks } = f.boot();
  const { id } = await tasks.submit(name, input);
  const waiting = await until(() => tasks.getTask(id).progress && tasks.getTask(id), 'No progress');
  assert.equal(waiting.status, 'running');
  assert.ok(waiting.progress.researchId);
  assert.equal(waiting.progress.externalConversationId, cid);
  assert.equal(waiting.progress.researchState, 'researching');
  assert.match(waiting.progress.planText, /检索/);
  const chat = await settled(tasks, (await tasks.submit('gemini.chat',
    { operation: 'new', prompt: '另一个问题', requestId: 'chat-1' })).id);
  assert.equal(chat.status, 'succeeded');
  assert.equal(tasks.getTask(id).status, 'running');
  const reads = () => f.log().filter(row => row.op === 'read').length;
  f.update({ failReads: true });
  const before = reads();
  await until(() => reads() >= before + 3, 'Reads not retried');
  assert.equal(tasks.getTask(id).status, 'running');
  f.update({ failReads: false, running: 0 });
  assert.equal((await settled(tasks, id)).result.researchState, 'completed');
  assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm', 'chat']);
});

test('a restarted service reads the running research back instead of resending it', async t => {
  const f = fixture(t, { running: true });
  const first = f.boot();
  const { id } = await first.tasks.submit(name, input);
  await until(() => first.tasks.getTask(id).progress, 'No progress');
  await first.close();
  f.update({ running: 0 });
  const second = f.boot();
  const task = second.tasks.getTask(id);
  assert.equal(task.status, 'interrupted');
  assert.equal((await second.tasks.submit(name, input)).id, id);
  const read = await settled(second.tasks, (await second.tasks.submit(name,
    { operation: 'get', researchId: task.progress.researchId })).id);
  assert.equal(read.result.researchState, 'completed');
  assert.match(read.result.reportText, /第一项更新/);
  assert.equal(f.sends().length, 2);
});

test('a restarted service takes the running research up again in the background', async t => {
  const f = fixture(t, { running: true });
  const first = f.boot();
  const { id } = await first.tasks.submit(name, input);
  await until(() => first.tasks.getTask(id).progress?.researchId, 'No progress');
  await first.close();
  const { tasks } = f.boot();
  assert.equal(tasks.getTask(id).recovery, undefined);
  tasks.watchPending({ everyMs: 1e9 });
  const waiting = tasks.getTask(id);
  assert.deepEqual([waiting.status, waiting.recovery.state], ['interrupted', 'fetching']);
  f.update({ running: 0 });
  assert.equal((await tasks.checkPending(id)).outcome, 'done');
  const done = tasks.getTask(id);
  assert.deepEqual([done.status, done.result.researchState, done.result.researchId],
    ['succeeded', 'completed', waiting.progress.researchId]);
  assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm']);
});

test('a research still running when the wait ends is undecided, then fetched in the background', async t => {
  const f = fixture(t, { running: true }, { researchWaitMs: 60 });
  const { tasks } = f.boot();
  const task = await settled(tasks, (await tasks.submit(name, input)).id);
  assert.deepEqual([task.status, task.remoteState, task.retryable, task.result],
    ['interrupted', 'unknown', false, undefined]);
  const { researchId, researchState, planText } = task.progress;
  assert.equal(researchState, 'researching');
  assert.match(planText, /检索/);
  assert.match(task.error, /调研还在进行。 稍后用 researchId 执行 get 或 status 回读，不要重发。/);
  assert.match(task.error, new RegExp('researchId=' + researchId));
  assert.equal(task.recovery.state, 'fetching');
  assert.equal(tasks.lostReplies()[0].automatic, true);

  // Still running: the task stays as it is and goes on being read.
  assert.equal((await tasks.checkPending(task.id)).outcome, 'pending');
  assert.equal(tasks.getTask(task.id).status, 'interrupted');
  assert.equal(tasks.getTask(task.id).recovery.state, 'fetching');
  // The same request returns the same task, and the account is free for other work.
  assert.equal((await tasks.submit(name, input)).id, task.id);
  const chat = await settled(tasks, (await tasks.submit('gemini.chat',
    { operation: 'new', prompt: '另一个问题', requestId: 'chat-1' })).id);
  assert.equal(chat.status, 'succeeded');

  f.update({ running: 0 });
  assert.equal((await tasks.checkPending(task.id)).outcome, 'done');
  const done = tasks.getTask(task.id);
  assert.deepEqual([done.status, done.error, done.remoteState, done.recovery], ['succeeded', undefined, undefined, undefined]);
  assert.equal(done.result.researchId, researchId);
  assert.match(done.result.reportText, /第一项更新/);
  assert.deepEqual(tasks.lostReplies(), []);
  assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm', 'chat']);
});

test('the background read of a research that outlived its wait survives a restart and gives up in the end', async t => {
  const f = fixture(t, { running: true }, { researchWaitMs: 60, lostWindowMs: 200 });
  const first = f.boot();
  const { id } = await settled(first.tasks, (await first.tasks.submit(name, input)).id);
  await first.close();
  const { tasks } = f.boot();
  assert.equal(tasks.getTask(id).recovery.state, 'fetching');
  await delay(250);
  let outcome;
  for (let attempt = 0; attempt < 3; attempt++) ({ outcome } = await tasks.checkPending(id));
  assert.equal(outcome, 'abandoned');
  const task = tasks.getTask(id);
  assert.deepEqual([task.status, task.remoteState, task.recovery.state], ['interrupted', 'unknown', 'gaveUp']);
  assert.match(task.error, /researchId=.*get 回读.*不要重发/);
  assert.equal(f.sends().length, 2);
});

test('a confirmation settled by reconciliation while research is still running goes on being read', async t => {
  const f = fixture(t, { mode: 'crash', failReads: true });
  const first = f.boot();
  const { id } = await settled(first.tasks, (await first.tasks.submit(name, input)).id);
  await first.close();
  f.update({ failReads: false, running: true });
  const { tasks } = f.boot();
  await tasks.checkPending(id);
  const waiting = tasks.getTask(id);
  assert.deepEqual([waiting.status, waiting.remoteState, waiting.recovery.state], ['interrupted', 'unknown', 'fetching']);
  assert.match(waiting.error, /还在进行，稍后用 get 或 status 回读，不要重发。researchId=/);
  assert.deepEqual(tasks.pendingSubmissions(), []);
  f.update({ running: 0 });
  assert.equal((await tasks.checkPending(id)).outcome, 'done');
  assert.equal(tasks.getTask(id).status, 'succeeded');
  assert.equal(tasks.getTask(id).result.researchState, 'completed');
});

test('a confirmation answered without any research is undecided and keeps what Gemini said', async t => {
  const f = fixture(t, { declined: true });
  const { tasks } = f.boot();
  const task = await settled(tasks, (await tasks.submit(name, input)).id);
  assert.deepEqual([task.status, task.remoteState, task.result], ['interrupted', 'unknown', undefined]);
  assert.match(task.error, /没有看到进行中的调研。（Gemini 回复：我只是一个语言模型。） 稍后用 researchId.*researchId=/);
  assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm']);
});

test('a research Google ends without a report during the background read fails', async t => {
  const f = fixture(t, { running: true }, { researchWaitMs: 60 });
  const { tasks } = f.boot();
  const { id } = await settled(tasks, (await tasks.submit(name, input)).id);
  f.update({ ended: true });
  assert.equal((await tasks.checkPending(id)).outcome, 'failed');
  const task = tasks.getTask(id);
  assert.deepEqual([task.status, task.remoteState, task.recovery], ['failed', 'completed', undefined]);
  assert.match(task.error, /没能完成这次调研.*出了点问题.*不会自动重发.*researchId=/);
  assert.deepEqual(tasks.lostReplies(), []);
});

for (const mode of ['planning', 'lost', 'crash']) {
  test('an interrupted ' + mode + ' step is settled by reading, never by sending again', async t => {
    const f = fixture(t, { mode });
    const { tasks } = f.boot();
    const { status, result } = await settled(tasks, (await tasks.submit(name, input)).id);
    assert.equal(status, 'succeeded');
    assert.equal(result.researchState, 'completed');
    assert.deepEqual(f.sends().map(r => r.op), ['plan', 'confirm']);
  });
}

test('a confirmation unresolved at shutdown unblocks the account through a later read', async t => {
  const f = fixture(t, { mode: 'crash', failReads: true });
  const first = f.boot();
  const { id } = await first.tasks.submit(name, input);
  const failed = await settled(first.tasks, id);
  assert.equal(failed.remoteState, 'unknown');
  await first.close();
  f.update({ failReads: false, running: 0 });
  const { access, tasks } = f.boot();
  assert.equal((await tasks.checkPending(id)).outcome, 'done');
  assert.equal(tasks.getTask(id).status, 'succeeded');
  assert.equal(tasks.getTask(id).result.researchState, 'completed');
  assert.deepEqual(await access.prepare('gemini.chat', { operation: 'new', prompt: 'x', requestId: 'n' }), { accountId: 'alpha' });
  assert.equal(f.sends().length, 2);
});

test('a plan found after its reply was lost is not passed off as research, nor confirmed', async t => {
  const f = fixture(t, { mode: 'plan lost' });
  const { tasks } = f.boot();
  const { id } = await settled(tasks, (await tasks.submit(name, input)).id);
  await tasks.checkPending(id);
  const task = tasks.getTask(id);
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'completed');
  assert.match(task.error, /调研没有开始/);
  assert.ok(task.progress.researchId);
  assert.deepEqual(tasks.pendingSubmissions(), []);
  assert.deepEqual(f.sends().map(r => r.op), ['plan']);
});

test('quota or billing changes after planning stop before the confirmation', async t => {
  const f = fixture(t, { quotaAfterPlan: 0 });
  const { tasks } = f.boot();
  const task = await settled(tasks, (await tasks.submit(name, input)).id);
  assert.deepEqual([task.status, task.remoteState, task.retryable, task.result, task.recovery],
    ['failed', 'completed', false, undefined, undefined]);
  const { researchId, researchState, planText } = task.progress;
  assert.equal(researchState, 'awaitingConfirmation');
  assert.match(planText, /检索/);
  assert.match(task.error, /^调研没有开始.*原因：Direct Gemini quota exhausted\..*Gemini 给出的计划：.*检索.*requestId/);
  assert.match(task.error, new RegExp('researchId=' + researchId));
  assert.deepEqual(tasks.lostReplies(), []);
  assert.deepEqual(f.sends().map(r => r.op), ['plan']);
  // Reading back stays possible with an empty quota, sending does not.
  const read = await settled(tasks, (await tasks.submit(name, { operation: 'get', researchId })).id);
  assert.equal(read.result.researchState, 'awaitingConfirmation');
  await assert.rejects(tasks.submit(name, { ...input, requestId: 'run-2' }));
  assert.equal(f.sends().length, 1);
});

test('no message is sent without quota, disabled billing or acceptance', async t => {
  for (const remote of [{ quota: 0 }, { billing: false }]) {
    const f = fixture(t, remote);
    await assert.rejects(f.boot().tasks.submit(name, input));
    assert.equal(f.sends().length, 0);
  }
  const f = fixture(t);
  const options = { taskId: 'task', beforeSend() { assert.fail(); }, beforeConfirm() { assert.fail(); } };
  const { direct } = f.boot();
  await assert.rejects(direct.execute({ ...f.account, verified: {} }, name, input, options), { code: 'INVALID_REQUEST' });
  await assert.rejects(direct.execute(f.account, name, input, { ...options, beforeSend: () => false }), { code: 'NOT_AUTHORIZED' });
  await assert.rejects(direct.execute(f.account, name, { ...input, operation: 'get' }, options), { code: 'INVALID_REQUEST' });
  assert.equal(f.sends().length, 0);
  assert.equal(existsSync(join(f.home, 'gemini-receipts')), false);
});

test('a plain reply instead of a plan fails the research with what Gemini said', async t => {
  const f = fixture(t, { mode: 'refuse' });
  const { tasks } = f.boot();
  const task = await settled(tasks, (await tasks.submit(name, input)).id);
  assert.deepEqual([task.status, task.remoteState, task.retryable], ['failed', 'completed', false]);
  assert.match(task.error, /没能完成这次调研（Gemini 回复：请补充范围）.*researchId=/);
  assert.equal(task.progress.researchState, 'failed');
  assert.ok(task.progress.researchId);
  assert.deepEqual(tasks.lostReplies(), []);
  assert.equal(f.sends().length, 1);
});

test('only direct accounts keep read access when the quota is empty', t => {
  const f = fixture(t);
  const account = accountReader(f.home, definitions)().accounts[0];
  const report = { identity, authenticated: true, model: 'Auto', paidFallbackDisabled: true,
    capabilities: f.account.verified, checkedAt: Date.now(), expiresAt: Date.now() + 9000,
    windows: [{ kind: '5h', remainingPercent: 0 }, { kind: 'week', remainingPercent: 5 }] };
  assert.deepEqual(assess(account, report).supportedOperations, { [name]: ['status', 'get'] });
  assert.deepEqual(assess({ ...account, transport: 'browser' }, report).supportedOperations, {});
});

test('a report without resolvable sources is delivered and marked', () => {
  const invalid = () => new Error('invalid');
  const value = { externalConversationId: cid, turnId: 'rc_2', researchState: 'completed', reportText: '正文', sources: [], citations: [] };
  assert.deepEqual(researchResult(value, invalid), { externalId: cid, externalConversationId: cid, turnId: 'rc_2',
    researchState: 'completed', reportText: '正文', sources: [], citations: [], groundingUnavailable: true });
  assert.throws(() => researchResult({ ...value, reportText: '' }, invalid), /invalid/);
  assert.throws(() => researchResult({ ...value, externalConversationId: '../x' }, invalid), /invalid/);
});
});
