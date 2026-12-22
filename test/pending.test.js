import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { runCli } from '../src/cli.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const canvas = { operation: 'create', kind: 'app', prompt: '计数器' };
const verified = { 'gemini.chat': ['new', 'continue'], 'gemini.canvas': ['create', 'get'] };
const identityOf = id => createHash('sha256').update(id).digest('hex');

// A worker with real pipes. `remote.json` says what Google does; `log.jsonl` records every call.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME;
  const sha = value => crypto.createHash('sha256').update(value).digest('hex');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw), input = request.input;
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const fail = (code, remoteState) =>
      process.stdout.write(JSON.stringify({ ok: false, error: { code, remoteState, retryable: false } }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: sha(request.accountId), authenticated: true, model: 'Auto', capabilities: ${JSON.stringify(verified)},
        windows: [{ kind: '5h', remainingPercent: request.accountId === 'alpha' ? 90 : 50 }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    fs.appendFileSync(path.join(home, 'log.jsonl'), JSON.stringify({ account: request.accountId, action: request.action, input }) + '\\n');
    const done = cid => {
      const bytes = Buffer.from('<!doctype html><html><body>1</body></html>');
      fs.writeFileSync(path.join(request.stagingDir, 'canvas.html'), bytes);
      return { externalConversationId: cid, turnId: 'rc_1', state: 'done', kind: 'code', requestedKind: 'app', title: 't', language: 'html',
        files: [{ name: 'canvas.html', sizeBytes: bytes.length, sha256: sha(bytes) }] };
    };
    if (request.action === 'reconcile') {
      if (input.operation === 'release') return emit({ outcome: 'released' });
      if (remote.found === 'done') return emit({ outcome: 'done', reply: done('c_lost') });
      if (remote.found === 'undownloaded') return emit({ outcome: 'done',
        reply: { externalConversationId: 'c_lost', turnId: 'rc_1', state: 'downloadFailed', notice: '下载连接失败' } });
      if (remote.found === 'empty') return emit({ outcome: 'done', reply: null });
      if (remote.found === 'broken') return fail('SDK_UNAVAILABLE', 'notStarted');
      return emit({ outcome: remote.found, complete: remote.complete !== false });
    }
    if (request.action === 'chat') return emit({ text: '好', externalConversationId: 'c_' + input.requestId, turnId: 'rc_9', model: 'Auto' });
    if (input.operation === 'read') return emit(done(input.externalConversationId));
    if (remote.lose === request.accountId) return fail('UNCERTAIN', 'unknown');
    emit(done('c_' + input.requestId));
  });
`;

function fixture(t, ids = ['alpha'], remote = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-pending-'));
  const file = join(home, 'remote.json');
  const world = { lose: 'alpha', found: 'absent', ...remote };
  const update = fields => {
    writeFileSync(file + '.new', JSON.stringify(Object.assign(world, fields)));
    renameSync(file + '.new', file);
  };
  update({});
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: ids.map(id => {
    const account = { id, transport: 'gemini-webapi', identity: identityOf(id), enabled: true, verified, acceptance: {} };
    for (const [name, ops] of Object.entries(verified)) for (const op of ops) account.acceptance[name + '.' + op] = {
      binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
    return account;
  }) }));
  const direct = createDirectProvider(home, { settleDelayMs: 5,
    spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions, { loadDirect: async () => direct });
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
  let n = 0;
  async function run(name, input) {
    const { id } = await tasks.submit(name, { requestId: 'r' + ++n, ...input });
    for (let i = 0; i < 600; i++) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) return task;
      await delay(20);
    }
    assert.fail('task did not finish');
  }
  // Moves a submission, and optionally the last complete look without a trace, into the past.
  function age(id, minutes, absentMinutes) {
    const receipt = join(home, 'gemini-receipts', createHash('sha256').update(id).digest('hex') + '.json');
    writeFileSync(receipt, JSON.stringify({ ...JSON.parse(readFileSync(receipt, 'utf8')),
      attemptedAt: new Date(Date.now() - minutes * 60_000).toISOString() }));
    if (absentMinutes === undefined) return;
    const db = new DatabaseSync(join(home, 'gemini.sqlite'));
    db.prepare('UPDATE pendingChecks SET absentAt = ? WHERE taskId = ?').run(Date.now() - absentMinutes * 60_000, id);
    db.close();
  }
  const sends = () => log().filter(row => ['canvas', 'chat'].includes(row.action) && row.input.operation !== 'read');
  return { home, store, tasks, access, update, log, run, age, sends };
}

test('an unresolved submission blocks only new work, moves it elsewhere and says why', async t => {
  const f = fixture(t, ['alpha', 'beta']);
  f.update({ lose: '' });
  const made = await f.run('gemini.canvas', { ...canvas, accountId: 'alpha' });
  f.update({ lose: 'alpha' });
  const lost = await f.run('gemini.canvas', canvas);
  assert.equal(lost.accountId, 'alpha');
  assert.equal(lost.remoteState, 'unknown');
  assert.match(lost.error, /^提交结果不明，没有重发。.*账号 alpha 先不接新的生成。只读查询照常。.*pending/);
  assert.doesNotMatch(lost.error, /probe|探测|账号检查/);

  // Reading on the blocked account goes on; new work goes to the other one.
  const read = await f.run('gemini.canvas', { operation: 'get', canvasId: made.result.canvasId, requestId: undefined });
  assert.equal(read.status, 'succeeded');
  assert.equal(read.accountId, 'alpha');
  assert.equal((await f.run('gemini.chat', { operation: 'new', prompt: 'hi' })).accountId, 'beta');
  await assert.rejects(f.tasks.submit('gemini.chat', { operation: 'new', prompt: 'hi', requestId: 'x', accountId: 'alpha' }),
    error => error.statusCode === 503 && error.message.includes('账号 alpha 暂不接新的生成：任务 ' + lost.id));

  const { accounts } = await f.tasks.describe();
  const [alpha, beta] = accounts;
  assert.equal(alpha.pending.taskId, lost.id);
  assert.match(alpha.reason, new RegExp('任务 ' + lost.id + ' .*pending check ' + lost.id));
  assert.deepEqual(alpha.supportedOperations, { 'gemini.canvas': ['get'] });
  assert.equal(alpha.windows.length, 2);
  assert.equal(beta.pending, undefined);
  assert.equal(f.sends().length, 3);
});

test('with every account blocked a new request is refused with the task and the next step', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.canvas', canvas);
  await assert.rejects(f.tasks.submit('gemini.canvas', { ...canvas, requestId: 'next' }),
    error => error.explain === true && error.message.includes(lost.id) && /pending check/.test(error.message));
  assert.equal(f.sends().length, 1);
});

test('a result found at Google is fetched and the task turns into a success', async t => {
  const f = fixture(t, ['alpha'], { found: 'running' });
  const lost = await f.run('gemini.canvas', canvas);
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'pending');
  assert.equal(f.tasks.pendingSubmissions()[0].checks, 1);
  f.update({ found: 'done' });
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'done');
  const task = f.tasks.getTask(lost.id);
  assert.equal(task.status, 'succeeded');
  assert.equal(task.error, undefined);
  assert.equal(task.remoteState, undefined);
  assert.ok(existsSync(task.result.artifacts[0].path));
  assert.equal(task.result.externalConversationId, 'c_lost');
  assert.deepEqual(f.tasks.pendingSubmissions(), []);
  const [look] = f.log().filter(row => row.action === 'reconcile');
  assert.equal(look.input.operation, 'read');
  assert.equal(look.input.request.prompt, canvas.prompt);
  // The account sends again, in this process too, and the lost request was sent once.
  f.update({ lose: '' });
  assert.equal((await f.run('gemini.canvas', canvas)).status, 'succeeded');
  assert.equal(f.sends().filter(row => row.input.requestId === lost.requestId).length, 1);
});

test('no trace releases the account only after two complete looks, long enough after sending', async t => {
  const f = fixture(t);
  const lost = await f.run('gemini.canvas', canvas);
  const check = async () => (await f.tasks.checkPending(lost.id)).outcome;
  assert.equal(await check(), 'pending');
  // Time spent queueing before the send does not count.
  f.store.save({ ...f.store.get(lost.id), createdAt: new Date(Date.now() - 3600_000).toISOString() });
  f.age(lost.id, 10, 9);
  assert.equal(await check(), 'pending', 'too early');
  f.age(lost.id, 20);
  assert.equal(await check(), 'pending', 'first complete look');
  assert.equal(await check(), 'pending', 'too close to the first');
  f.age(lost.id, 20, 5);
  f.update({ complete: false });
  assert.equal(await check(), 'pending', 'an incomplete look proves nothing');
  f.update({ complete: true });
  assert.equal(await check(), 'pending', 'and starts over');
  assert.equal(f.log().filter(row => row.input.operation === 'release').length, 0);
  f.age(lost.id, 26, 5);
  assert.equal(await check(), 'notSubmitted');
  const task = f.tasks.getTask(lost.id);
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /没有这次提交/);
  assert.equal((await f.run('gemini.chat', { operation: 'new', prompt: 'hi' })).status, 'succeeded');
});

test('a request that never left, or finished with nothing, is settled at once', async t => {
  for (const [found, remoteState] of [['unsent', 'notStarted'], ['empty', 'completed']]) {
    const f = fixture(t, ['alpha'], { found });
    const lost = await f.run('gemini.canvas', canvas);
    await f.tasks.checkPending(lost.id);
    const task = f.tasks.getTask(lost.id);
    assert.equal(task.status, 'failed');
    assert.equal(task.remoteState, remoteState);
    assert.deepEqual(f.tasks.pendingSubmissions(), []);
  }
});

test('the service settles it in the background and a failed look changes nothing', async t => {
  const f = fixture(t, ['alpha'], { found: 'broken' });
  const lost = await f.run('gemini.canvas', canvas);
  f.tasks.watchPending({ everyMs: 20, delayFor: () => 0 });
  for (let i = 0; i < 300 && !f.tasks.pendingSubmissions()[0].checks; i++) await delay(20);
  assert.match(f.tasks.pendingSubmissions()[0].finding, /这次没核对成/);
  assert.equal(f.tasks.getTask(lost.id).remoteState, 'unknown');
  f.update({ found: 'done' });
  for (let i = 0; i < 300 && f.tasks.getTask(lost.id).status !== 'succeeded'; i++) await delay(20);
  assert.equal(f.tasks.getTask(lost.id).status, 'succeeded');
  assert.equal(f.sends().length, 1);
});

test('the local commands list, check and release while the service runs', async t => {
  const f = fixture(t, ['alpha'], { found: 'unclear' });
  const lost = await f.run('gemini.canvas', canvas);
  const token = 'a'.repeat(64);
  const server = http.createServer(createHandler({ store: f.store, tasks: f.tasks, mcp() {}, token }));
  await listenLoopback(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  writeFileSync(join(f.home, 'connection.json'), JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port, token }));
  const before = process.env.GAM_HOME;
  process.env.GAM_HOME = f.home;
  t.after(() => { if (before === undefined) delete process.env.GAM_HOME; else process.env.GAM_HOME = before; });
  t.mock.method(console, 'log', () => {});

  const [row] = (await runCli(['pending'])).pending;
  assert.equal(row.accountId, 'alpha');
  assert.equal(row.tool, 'gemini.canvas');
  assert.match(row.next, /pending release .* --confirm/);
  const { tools, pendingAccounts } = await runCli(['tools', '--available']);
  assert.deepEqual(tools.map(tool => [tool.id, tool.operations]), [['gemini.canvas', ['get']]]);
  assert.equal(pendingAccounts[0].taskId, lost.id);
  assert.match(pendingAccounts[0].reason, /账号 alpha 暂不接新的生成/);
  assert.match((await runCli(['pending', 'check', lost.id])).finding, /人工核对/);
  await assert.rejects(runCli(['pending', 'release', lost.id]), /Invalid command/);
  await assert.rejects(runCli(['pending', 'release', 'other', '--confirm']), /没有未决/);
  assert.equal((await runCli(['pending', 'release', lost.id, '--confirm'])).outcome, 'released');
  assert.deepEqual((await runCli(['pending'])).pending, []);
  assert.equal(f.tasks.getTask(lost.id).remoteState, 'unknown');
  f.update({ lose: '' });
  assert.equal((await f.run('gemini.canvas', canvas)).status, 'succeeded');
});

test('a result that was made but cannot be fetched keeps the ID to fetch it with', async t => {
  const f = fixture(t, ['alpha'], { found: 'undownloaded' });
  const lost = await f.run('gemini.canvas', canvas);
  assert.equal((await f.tasks.checkPending(lost.id)).outcome, 'failed');
  const task = f.tasks.getTask(lost.id);
  assert.deepEqual([task.status, task.remoteState, task.progress.externalConversationId], ['failed', 'completed', 'c_lost']);
  assert.ok(task.error.includes('canvasId=' + task.progress.canvasId), task.error);
  assert.deepEqual(f.tasks.pendingSubmissions(), []);
  const read = await f.run('gemini.canvas', { operation: 'get', canvasId: task.progress.canvasId, requestId: undefined });
  assert.equal(read.status, 'succeeded', read.error);
  assert.equal(f.sends().length, 1);
});
