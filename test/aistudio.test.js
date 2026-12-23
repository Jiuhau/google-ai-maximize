import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { createStudioTool, setStudioAccount, studioAccount, studioModels } from '../src/aistudio.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A worker with real pipes. The prompt says how it ends; HOLD waits for the file `go`.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), has = word => request.prompt.includes(word);
    fs.appendFileSync(path.join(process.env.GAM_HOME, 'requests.jsonl'), raw);
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message) => end({ ok: false, error: { code, remoteState, message, retryable: false } });
    if (has('EARLY')) return error('MODEL_UNAVAILABLE', 'notStarted', 'x');
    if (has('CRASH')) process.exit(1);
    process.stdout.write('{"event":"submitted"}\\n');
    if (has('HOLD')) while (!fs.existsSync(path.join(process.env.GAM_HOME, 'go'))) await new Promise(r => setTimeout(r, 15));
    if (has('LOST')) process.exit(1);
    if (has('QUOTA')) return error('STUDIO_QUOTA_EXHAUSTED', 'completed', '已达到每日限额，8 小时后重置');
    end({ ok: true, result: { model: request.model, text: '# 好', format: 'markdown', sources: [], generationSeconds: 1 } });
  });
`;

function fixture(t, { configured = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-aistudio-'));
  const account = { id: 'a', transport: 'gemini-webapi', identity: 'a'.repeat(64), enabled: true, acceptance: {},
    verified: { 'gemini.chat': ['new'] } };
  account.acceptance['gemini.chat.new'] = { binding: acceptanceBinding(account, 'gemini.chat', 'new'), record: 'offline',
    confirmedAt: new Date().toISOString() };
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account,
    { id: 'off', transport: 'gemini-webapi', identity: 'b'.repeat(64), enabled: false, verified: {}, acceptance: {} }] }));
  if (configured) setStudioAccount(home, 'a');
  const chats = [];
  const direct = {
    async probe() {
      const now = Date.now();
      return { identity: account.identity, authenticated: true, model: 'Auto', capabilities: { 'gemini.chat': ['new'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 14000 };
    },
    async execute(_, name, input, { beforeSend }) {
      beforeSend();
      chats.push(input.requestId);
      return { text: '好', externalConversationId: 'c_1', turnId: 'rc_1', model: 'Auto' };
    },
    async close() {},
  };
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions, { loadDirect: async () => direct });
  const spawned = [];
  const studio = createStudioTool(home, access, { spawnProcess: (python, args, options) => {
    spawned.push(args);
    return spawn(process.execPath, ['-e', script], options);
  } });
  const store = createStore(join(home, 'tasks.sqlite'), [...access.tools, studio]);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const requests = () => existsSync(join(home, 'requests.jsonl'))
    ? readFileSync(join(home, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  async function until(check) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out');
  }
  let count = 0;
  return {
    home, tasks, access, chats, spawned, requests, until,
    ask: (prompt, fields = {}) => tasks.submit('aistudio.generate', { prompt, requestId: 'r' + ++count, ...fields }),
    done: ({ id }) => until(() => !['queued', 'running'].includes(tasks.getTask(id).status) && tasks.getTask(id)),
    row: async () => (await tasks.describe()).tools.find(tool => tool.id === 'aistudio.generate'),
    listed: async () => (await tasks.listTools()).map(tool => tool.name),
  };
}

test('one prompt runs one worker and returns its Markdown', async t => {
  const f = fixture(t);
  assert.equal((await f.row()).effective, true);
  assert.ok((await f.listed()).includes('aistudio.generate'));
  const task = await f.done(await f.ask('写一句', { thinking: 'low', webSearch: false }));
  assert.equal(task.status, 'succeeded');
  assert.equal(task.accountId, 'a');
  assert.deepEqual(task.result, { model: studioModels[0], text: '# 好', format: 'markdown', sources: [], generationSeconds: 1 });
  assert.deepEqual(f.requests(), [{ accountId: 'a', prompt: '写一句', model: 'gemini-4-hydrogen', thinking: 'low', webSearch: false }]);
  assert.match(f.spawned[0][1], /direct[\\/]aistudio\.py$/);
  assert.ok(!JSON.stringify(f.spawned).includes('写一句'));
  // The same request again is the same task, not a second prompt.
  const again = await f.tasks.submit('aistudio.generate', { prompt: '写一句', requestId: 'r1', thinking: 'low', webSearch: false });
  assert.equal(again.id, task.id);
  assert.equal(f.spawned.length, 1);
});

test('the pool stays hidden until an account is named for it', async t => {
  const f = fixture(t, { configured: false });
  const row = await f.row();
  assert.equal(row.effective, false);
  assert.match(row.reason, /aistudio-on/);
  assert.ok(!(await f.listed()).includes('aistudio.generate'));
  await assert.rejects(f.ask('写一句'), { statusCode: 404, message: /未开通/ });
  const cli = async (...args) => {
    const lines = [];
    const code = await runAccountsCli(args, { home: f.home, stdout: line => lines.push(line), stderr: line => lines.push(line) });
    return [code, lines.join('\n')];
  };
  for (const id of ['off', 'missing']) assert.equal((await cli('aistudio-on', id))[0], 1);
  assert.equal(studioAccount(f.home), undefined);
  assert.equal((await cli('aistudio-on', 'a'))[0], 0);
  assert.equal((await f.row()).effective, true);
  await assert.rejects(f.ask('写一句', { accountId: 'off' }), { statusCode: 404 });
  assert.equal((await cli('aistudio-off'))[0], 0);
  assert.equal((await f.row()).effective, false);
  setStudioAccount(f.home, 'off');
  assert.match((await f.row()).reason, /已停用/);
  assert.equal(f.spawned.length, 0);
});

test('failures say what happened and whether it was sent, and are not retried', async t => {
  const f = fixture(t);
  for (const [prompt, state, message] of [
    ['EARLY', 'notStarted', /^MODEL_UNAVAILABLE: .*没有发送/], ['CRASH', 'notStarted', /^WORKER_ERROR: /],
    ['LOST', 'unknown', /^WORKER_ERROR: .*不会自动重发/], ['QUOTA', 'completed', /^STUDIO_QUOTA_EXHAUSTED: .*8 小时后重置/]]) {
    const task = await f.done(await f.ask(prompt));
    assert.equal(task.status, 'failed', prompt);
    assert.equal(task.remoteState, state, prompt);
    assert.match(task.error, message);
  }
  assert.equal(f.spawned.length, 4);
});

test('the pool shares the queue of its account and cancelling ends the worker', async t => {
  const f = fixture(t);
  const held = await f.ask('HOLD');
  await f.until(() => f.requests().length === 1);
  const chat = await f.tasks.submit('gemini.chat', { operation: 'new', prompt: '短', requestId: 'chat-1' });
  await delay(100);
  assert.deepEqual(f.chats, []);
  assert.match(f.tasks.getTask(chat.id).queueReason, /aistudio\.generate/);
  assert.equal(f.tasks.cancel(held.id).remoteState, 'unknown');
  assert.equal((await f.done(chat)).status, 'succeeded');
  assert.equal((await f.done(await f.ask('写一句'))).status, 'succeeded');
});

test('a queued prompt is not sent once the pool is turned off', async t => {
  const f = fixture(t);
  await f.ask('HOLD');
  await f.until(() => f.requests().length === 1);
  const waiting = await f.ask('写一句');
  setStudioAccount(f.home, undefined);
  writeFileSync(join(f.home, 'go'), '');
  const task = await f.done(waiting);
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /没有发送/);
  assert.equal(f.requests().length, 1);
});

test('unknown fields and models are refused before anything runs', async t => {
  const f = fixture(t);
  for (const fields of [{ model: 'gemini-4-carbon' }, { thinking: 'max' }, { operation: 'new' }, { requestId: '' }]) {
    await assert.rejects(f.ask('写一句', fields), { statusCode: 400 });
  }
  await assert.rejects(f.ask(' '), { statusCode: 400 });
  assert.equal(f.spawned.length, 0);
});
