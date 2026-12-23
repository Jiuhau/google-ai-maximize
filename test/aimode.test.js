import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runAccountsCli } from '../src/accounts-cli.js';
import { aiModeAccounts, defaultPauseMinutes, defaultRestMinutes, pausedPool, quotaUntil, setAiModeAccounts } from '../src/aimode-accounts.js';
import { createAiModeTools } from '../src/aimode.js';
import { createHandler } from '../src/http.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createMcpHandler } from '../src/mcp.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));

// A stand-in for direct/aimode.py with real pipes. The query says per account how it ends, as in
// "a=QUOTA b=HOLD".
const script = `
  const fs = require('node:fs'), path = require('node:path');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), home = process.env.GAM_HOME;
    const how = new RegExp('\\\\b' + request.accountId + '=(\\\\w+)').exec(request.query)?.[1];
    fs.appendFileSync(path.join(home, 'requests.jsonl'), raw);
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message, more) => end({ ok: false, error: { code, remoteState, message, retryable: false, ...more } });
    // Looking a question up later ends as "find=..." in it says, and finds it without one.
    if (request.action === 'find') {
      const ending = /\\bfind=(\\w+)/.exec(request.query)?.[1];
      if (ending) return error(ending, 'notStarted', 'x');
      return end({ ok: true, result: { text: '找回', sources: [], conversationId: 'made-up-thread' } });
    }
    // A read says how it ends in the middle of the made-up conversation id.
    if (request.action === 'get') {
      const ending = request.conversationId.split('-')[1];
      if (ending === 'crash') process.exit(1);
      if (/^[A-Z_]+$/.test(ending)) return error(ending, 'notStarted', 'x');
      const sources = [{ title: '甲', url: 'https://a.example/1', extra: 1 }];
      return end({ ok: true, result: { conversationId: request.conversationId, title: '题', createdAt: '2026-01-01T00:00:00Z',
        text: '好', sources, extra: 1, ...(ending === 'turns' && { complete: false, turns: [{ query: '问', text: '答', sources }] }) } });
    }
    if (how === 'EARLY') return error('LOGIN_REQUIRED', 'notStarted', 'x');
    if (how === 'CRASH') process.exit(1);
    if (how === 'BLOCKED') return error('VERIFICATION_REQUIRED', 'notStarted', 'unusual traffic');
    process.stdout.write('{"event":"submitted"}\\n');
    if (how === 'HOLD') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    if (how === 'LOST') process.exit(1);
    if (how === 'QUOTA') return error('QUOTA_EXHAUSTED', 'completed', 'limit reached, try again in 8 hours');
    if (how === 'PARTIAL') return error('QUOTA_EXHAUSTED', 'completed', 'daily limit', { partial: true });
    if (how === 'MAYBE') return error('QUOTA_EXHAUSTED', 'unknown', 'daily limit');
    if (how === 'VERIFY') return error('VERIFICATION_REQUIRED', 'unknown', 'unusual traffic');
    if (how === 'LIAR') return error('PAGE_CHANGED', 'notStarted', 'x');
    if (how === 'NEW') return error('SOMETHING_NEW', 'completed', 'words of its own');
    const sources = how === 'BARE' ? [] : [{ title: '甲', url: how === 'BADLINK' ? 'javascript:x' : 'https://a.example/1', extra: 1 }];
    end({ ok: true, result: { text: how === 'BLANK' ? ' ' : '好', sources, ...(how === 'MODEL' && { model: 'made-up-model' }), ...(how === 'THREAD' && { conversationId: 'made-up-thread' }), extra: 1 } });
  });
`;

function fixture(t, ids = ['a'], { spawnProcess } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-aimode-'));
  const account = (id, enabled = true) => ({ id, transport: 'gemini-webapi', identity: id.charCodeAt(0).toString(16).repeat(32), enabled,
    verified: {}, acceptance: {} });
  const chatting = account('a');
  chatting.verified = { 'gemini.chat': ['new'] };
  chatting.acceptance['gemini.chat.new'] = { binding: acceptanceBinding(chatting, 'gemini.chat', 'new'), record: 'offline',
    confirmedAt: new Date().toISOString() };
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [chatting, account('b'), account('off', false)] }));
  setAiModeAccounts(home, ids);
  const chats = [];
  const direct = {
    async probe() {
      const now = Date.now();
      return { identity: chatting.identity, authenticated: true, model: 'Auto', capabilities: { 'gemini.chat': ['new'] },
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
  const aimode = createAiModeTools(home, access, { spawnProcess: spawnProcess ?? ((python, args, options) => {
    spawned.push(args);
    return spawn(process.execPath, ['-e', script], options);
  }) });
  const store = createStore(join(home, 'tasks.sqlite'), [...access.tools, ...aimode]);
  const tasks = createTasks(store, home, access);
  const restarted = [];
  t.after(async () => {
    for (const service of [tasks, ...restarted]) service.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const requests = () => existsSync(join(home, 'requests.jsonl'))
    // Only whole lines: the worker may be writing one right now.
    ? readFileSync(join(home, 'requests.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  async function until(check) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out');
  }
  let count = 0;
  return {
    home, tasks, store, access, chats, spawned, requests, until,
    // As the service starts again on the same data, with what the last one left behind.
    restart() {
      const next = createTasks(store, home, access);
      restarted.push(next);
      store.interrupt();
      next.watchPending();
      return next;
    },
    sent: () => requests().map(request => request.accountId).join(''),
    go: id => writeFileSync(join(home, 'go-' + id), ''),
    ask: (query, fields = {}) => tasks.submit('aimode.search', { query, requestId: 'r' + ++count, ...fields }),
    done: ({ id }) => until(() => !['queued', 'running'].includes(tasks.getTask(id).status) && tasks.getTask(id)),
    row: async () => (await tasks.describe()).tools.find(tool => tool.id === 'aimode.search'),
    pool: async () => (await tasks.describe()).pools.find(pool => pool.id === 'aimode'),
    listed: async () => (await tasks.listTools()).map(tool => tool.name),
    async cli(...args) {
      const lines = [];
      const code = await runAccountsCli(args, { home, stdout: line => lines.push(line), stderr: line => lines.push(line) });
      return code ? code : JSON.parse(lines.join('\n'));
    },
  };
}

test('a new install has the pool closed, and it opens and closes by account, pool and tool', async t => {
  const f = fixture(t, []);
  const closed = await f.row();
  assert.equal(closed.effective, false);
  assert.match(closed.reason, /未开通.*aimode-on/);
  assert.ok(!(await f.listed()).includes('aimode.search'));
  await assert.rejects(f.ask('问'), { statusCode: 404, message: /未开通/ });
  for (const args of [['off'], ['missing'], ['a', 'a'], []]) assert.equal(await f.cli('aimode-on', ...args), 1);
  assert.deepEqual(aiModeAccounts(f.home), []);
  assert.deepEqual(await f.cli('aimode-on', 'b', 'a'), { aimode: ['b', 'a'], pauseMinutes: defaultPauseMinutes, restMinutes: defaultRestMinutes });
  assert.deepEqual(await f.cli('aimode-status'),
    { aimode: [{ id: 'b', enabled: true }, { id: 'a', enabled: true }], pauseMinutes: defaultPauseMinutes,
      restMinutes: defaultRestMinutes });
  assert.deepEqual((await f.pool()).accounts, [{ id: 'b', enabled: true }, { id: 'a', enabled: true }]);
  assert.equal((await f.row()).effective, true);
  assert.ok((await f.listed()).includes('aimode.search'));
  await assert.rejects(f.ask('问', { accountId: 'off' }), { statusCode: 404 });
  for (const [kind, id, reason] of [['tool', 'aimode.search', 'Tool disabled'], ['pool', 'aimode', 'Pool disabled']]) {
    f.tasks.setEnabled(kind, id, false);
    assert.equal((await f.row()).reason, reason);
    assert.ok(!(await f.listed()).includes('aimode.search'));
    await assert.rejects(f.ask('问'), { statusCode: 404 });
    f.tasks.setEnabled(kind, id, true);
  }
  assert.deepEqual(await f.cli('aimode-off'), { aimode: null, pauseMinutes: defaultPauseMinutes, restMinutes: defaultRestMinutes });
  assert.equal((await f.row()).effective, false);
  setAiModeAccounts(f.home, ['off']);
  assert.match((await f.row()).reason, /已停用/);
  assert.equal(f.spawned.length, 0);
});

test('one query runs one worker and returns what the tool promises', async t => {
  const f = fixture(t);
  const task = await f.done(await f.ask('问一句'));
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.accountId, 'a');
  assert.deepEqual(task.result, { text: '好', sources: [{ title: '甲', url: 'https://a.example/1' }], accountId: 'a' });
  assert.deepEqual(f.requests(), [{ accountId: 'a', action: 'search', query: '问一句' }]);
  assert.match(f.spawned[0][1], /direct[\\/]aimode\.py$/);
  assert.ok(!JSON.stringify(f.spawned).includes('问一句'));
  // The same request again is the same task, not a second query.
  assert.equal((await f.tasks.submit('aimode.search', { query: '问一句', requestId: 'r1' })).id, task.id);
  assert.equal(f.spawned.length, 1);
  assert.equal((await f.done(await f.ask('a=MODEL'))).result.model, 'made-up-model');
  assert.deepEqual((await f.done(await f.ask('a=BARE'))).result.sources, []);
  assert.equal((await f.done(await f.ask('a=THREAD'))).result.conversationId, 'made-up-thread');
  await f.done(await f.ask('带模型', { model: 'Neon' }));
  assert.equal(f.requests().at(-1).model, 'Neon');
});

test('only the published fields are taken', async t => {
  const f = fixture(t);
  for (const fields of [{ model: 'x' }, { model: 'neon' }, { conversationId: 'x' }, { files: ['C:/a.png'] }, { requestId: '' }, { query: ' ' },
    { query: 'x'.repeat(8001) }]) {
    await assert.rejects(f.ask('问', fields), { statusCode: 400 });
  }
  assert.equal(f.spawned.length, 0);
});

test('failures say what happened and whether it was sent, and are not retried', async t => {
  const f = fixture(t);
  for (const [how, state, message] of [
    ['EARLY', 'notStarted', /^LOGIN_REQUIRED: .*没有发送/], ['CRASH', 'notStarted', /^WORKER_ERROR: /],
    ['LOST', 'unknown', /^WORKER_ERROR: .*不会自动重发/], ['LIAR', 'unknown', /^PAGE_CHANGED: /],
    ['NEW', 'completed', /^SOMETHING_NEW: 页面情况：words of its own /],
    ['BADLINK', 'unknown', /^WORKER_ERROR: /], ['BLANK', 'unknown', /^WORKER_ERROR: /]]) {
    const task = await f.done(await f.ask('a=' + how));
    assert.equal(task.status, 'failed', how);
    assert.equal(task.remoteState, state, how);
    assert.match(task.error, message);
  }
  assert.equal(f.spawned.length, 7);
});

test('the next account takes over only when an allowance is certainly used up', async t => {
  const f = fixture(t, ['a', 'b']);
  const first = await f.done(await f.ask('a=QUOTA'));
  assert.equal(first.status, 'succeeded', first.error);
  assert.deepEqual([first.accountId, first.result.accountId, first.result.switchedFrom],
    ['b', 'b', [{ accountId: 'a', code: 'QUOTA_EXHAUSTED' }]]);
  assert.equal(f.sent(), 'ab');
  const [a] = (await f.cli('aimode-status')).aimode;
  assert.ok(Date.parse(a.quotaExhausted.until) - Date.now() > 7 * 3_600_000);
  // The used-up one is passed over now, unless the caller asks for it, and then there is no other.
  assert.equal((await f.done(await f.ask('问'))).result.accountId, 'b');
  const chosen = await f.done(await f.ask('a=QUOTA', { accountId: 'a' }));
  assert.match(chosen.error, /^QUOTA_EXHAUSTED: /);
  assert.equal(f.sent(), 'abba');
  const last = await f.done(await f.ask('b=QUOTA'));
  assert.equal(last.status, 'failed');
  await assert.rejects(f.ask('问'), error => error.code === 'QUOTA_EXHAUSTED' && error.remoteState === 'notStarted'
    && /a 预计 .* 恢复；b 预计 /.test(error.message));
  assert.equal(f.sent(), 'abbab');
  // Naming them again starts over.
  await f.cli('aimode-on', 'a', 'b');
  for (const how of ['MAYBE', 'PARTIAL']) {
    await f.cli('aimode-on', 'a', 'b');
    const task = await f.done(await f.ask('a=' + how));
    assert.equal(task.status, 'failed', how);
  }
  assert.equal(f.sent(), 'abbabaa');
});

test('a limit told beside part of an answer is not sent again, and the account rests for a while', async t => {
  const f = fixture(t, ['a', 'b']);
  const hours = id => (Date.parse(quotaUntil(f.home, id)) - Date.now()) / 3600_000;
  const stopped = await f.done(await f.ask('a=PARTIAL'));
  assert.equal(stopped.status, 'failed');
  assert.equal(f.sent(), 'a');
  assert.ok(hours('a') > 0.9 && hours('a') <= 1, String(hours('a')));
  // The next request goes to the next account.
  assert.equal((await f.done(await f.ask('问'))).result.accountId, 'b');
  // How long is the owner's choice, and stays when the accounts are named again.
  assert.equal((await f.cli('aimode-on', 'a', 'b', '--rest-minutes', '180', '--pause-minutes', '5')).restMinutes, 180);
  assert.equal((await f.cli('aimode-on', 'a', 'b')).restMinutes, 180);
  await f.done(await f.ask('a=PARTIAL'));
  assert.ok(hours('a') > 2.9 && hours('a') <= 3, String(hours('a')));
  for (const bad of [['0'], ['x'], ['10081'], ['5', '--rest-minutes', '6']]) {
    assert.equal(await f.cli('aimode-on', 'a', '--rest-minutes', ...bad), 1);
  }
  assert.equal(await f.cli('aimode-off', '--rest-minutes', '5'), 1);
});

test('a human check rests the whole pool without trying another account', async t => {
  const f = fixture(t, ['a', 'b']);
  const running = await f.ask('b=HOLD', { accountId: 'b' });
  await f.until(() => f.sent() === 'b');
  const waiting = await f.ask('问', { accountId: 'b' });
  const stopped = await f.done(await f.ask('a=VERIFY'));
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.remoteState, 'unknown');
  assert.match(stopped.error, /^VERIFICATION_REQUIRED: .*整个池暂停到 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d.*aimode-on/);
  assert.equal(f.sent(), 'ba');
  const refused = await f.ask('问').then(() => assert.fail('sent'), error => error);
  assert.deepEqual([refused.code, refused.remoteState, refused.statusCode], ['VERIFICATION_REQUIRED', 'notStarted', 503]);
  assert.match(refused.message, /整个池暂停到 \d{4}/);
  // Still listed, so that a caller is told until when rather than finding nothing.
  assert.ok((await f.listed()).includes('aimode.search'));
  assert.ok((await f.pool()).accounts.every(account => account.paused.until));
  // What had left stays; what was queued is not sent.
  f.go('b');
  assert.equal((await f.done(running)).status, 'succeeded');
  const unsent = await f.done(waiting);
  assert.equal(unsent.remoteState, 'notStarted');
  assert.match(unsent.error, /^VERIFICATION_REQUIRED: .*整个池暂停到/);
  assert.equal(f.sent(), 'ba');
  assert.equal((await f.tasks.submit('aimode.search', { query: 'a=VERIFY', requestId: 'r3' })).id, stopped.id);
  // Success on the request that was already under way did not lift it; the owner does.
  assert.ok(pausedPool(f.home));
  await f.cli('aimode-on', 'a', 'b');
  assert.equal((await f.done(await f.ask('问'))).status, 'succeeded');
});

test('how long the pool rests is the owner\'s setting, and it ends by itself', async t => {
  const f = fixture(t);
  for (const bad of ['0', 'x', '1.5', '10081']) assert.equal(await f.cli('aimode-on', 'a', '--pause-minutes', bad), 1);
  assert.equal(await f.cli('aimode-off', '--pause-minutes', '5'), 1);
  assert.equal((await f.cli('aimode-on', 'a', '--pause-minutes', '5')).pauseMinutes, 5);
  await f.cli('aimode-off');
  assert.equal((await f.cli('aimode-on', 'a')).pauseMinutes, 5);
  const before = Date.now();
  const task = await f.done(await f.ask('a=BLOCKED'));
  assert.equal(task.remoteState, 'notStarted');
  const until = Date.parse(pausedPool(f.home).until);
  assert.ok(until >= before + 5 * 60_000 && until <= Date.now() + 5 * 60_000);
  await assert.rejects(f.ask('问'), { code: 'VERIFICATION_REQUIRED' });
  const file = join(f.home, 'aimode-notes.json');
  const notes = JSON.parse(readFileSync(file, 'utf8'));
  notes.pause.until = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, JSON.stringify(notes));
  assert.equal((await f.done(await f.ask('问'))).status, 'succeeded');
  assert.equal(f.spawned.length, 2);
});

test('a pause that cannot be saved still holds', async t => {
  const f = fixture(t);
  mkdirSync(join(f.home, 'aimode-notes.json'));
  assert.match((await f.done(await f.ask('a=BLOCKED'))).error, /整个池暂停到/);
  await assert.rejects(f.ask('问'), { code: 'VERIFICATION_REQUIRED' });
  assert.equal(f.spawned.length, 1);
});

test('the pool shares the queue of its account and cancelling ends the worker', async t => {
  const f = fixture(t);
  const held = await f.ask('a=HOLD');
  await f.until(() => f.requests().length === 1);
  const chat = await f.tasks.submit('gemini.chat', { operation: 'new', prompt: '短', requestId: 'chat-1' });
  await delay(100);
  assert.deepEqual(f.chats, []);
  assert.match(f.tasks.getTask(chat.id).queueReason, /aimode\.search/);
  assert.equal(f.tasks.cancel(held.id).remoteState, 'unknown');
  assert.equal((await f.done(chat)).status, 'succeeded');
  assert.equal((await f.done(await f.ask('问'))).status, 'succeeded');
});

test('a queued query is not sent once the pool is turned off', async t => {
  const f = fixture(t);
  await f.ask('a=HOLD');
  await f.until(() => f.requests().length === 1);
  const waiting = await f.ask('问');
  setAiModeAccounts(f.home, []);
  f.go('a');
  const task = await f.done(waiting);
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /没有发送/);
  assert.equal(f.requests().length, 1);
});

const read = (f, ending, fields = {}) => f.tasks.submit('aimode.search',
  { operation: 'get', conversationId: `fake-${ending}-conversation`, requestId: `get-${ending}-${fields.accountId ?? ''}`, ...fields });
const source = { title: '甲', url: 'https://a.example/1' };

test('get reads a conversation back, asks nothing and leaves no note', async t => {
  const f = fixture(t);
  const task = await f.done(await read(f, 'ok'));
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(task.result, { conversationId: 'fake-ok-conversation', title: '题', createdAt: '2026-01-01T00:00:00Z',
    text: '好', sources: [source], accountId: 'a' });
  assert.deepEqual(f.requests(), [{ accountId: 'a', action: 'get', conversationId: 'fake-ok-conversation' }]);
  assert.ok(!existsSync(join(f.home, 'aimode-notes.json')));
  const long = (await f.done(await read(f, 'turns'))).result;
  assert.deepEqual([long.complete, long.turns], [false, [{ query: '问', text: '答', sources: [source] }]]);
});

test('get takes its own fields only, and needs to be told the account when there are two', async t => {
  const f = fixture(t, ['a', 'b']);
  for (const input of [{ operation: 'get' }, { operation: 'get', conversationId: ' ' },
    { operation: 'get', conversationId: 'fake-ok-conversation', query: '问' }, { query: '问', conversationId: 'fake-ok-conversation' },
    { operation: 'search' }, {}, { operation: 'list', query: '问' }]) {
    await assert.rejects(f.tasks.submit('aimode.search', { requestId: 'bad', ...input }), { statusCode: 400 });
  }
  await assert.rejects(read(f, 'ok'), { statusCode: 400, message: /accountId/ });
  await assert.rejects(read(f, 'ok', { accountId: 'off' }), { statusCode: 404 });
  assert.equal(f.spawned.length, 0);
  assert.equal((await f.done(await read(f, 'ok', { accountId: 'b' }))).result.accountId, 'b');
  // A used-up allowance keeps no one from reading.
  assert.equal((await f.done(await f.ask('a=QUOTA', { accountId: 'a' }))).status, 'failed');
  assert.equal((await f.done(await read(f, 'ok', { accountId: 'a' }))).status, 'succeeded');
});

test('get waits for no one, even with its account busy', async t => {
  const f = fixture(t);
  const held = await f.ask('a=HOLD');
  await f.until(() => f.requests().length === 1);
  const behind = await f.ask('问');
  const task = await f.done(await read(f, 'ok'));
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.queueReason, undefined);
  assert.equal(f.tasks.getTask(held.id).status, 'running');
  f.go('a');
  assert.equal((await f.done(behind)).status, 'succeeded');
});

test('a read that fails says so and sends nothing; a human check there rests the pool too', async t => {
  const f = fixture(t);
  for (const [ending, message] of [['LOGIN_REQUIRED', /^LOGIN_REQUIRED: /], ['PAGE_CHANGED', /^PAGE_CHANGED: /],
    ['CONVERSATION_NOT_FOUND', /^CONVERSATION_NOT_FOUND: /], ['READ_FAILED', /^READ_FAILED: /], ['crash', /^WORKER_ERROR: /]]) {
    const task = await f.done(await read(f, ending));
    assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted'], ending);
    assert.match(task.error, message);
  }
  assert.ok(!pausedPool(f.home));
  assert.match((await f.done(await read(f, 'VERIFICATION_REQUIRED'))).error, /^VERIFICATION_REQUIRED: .*整个池暂停到/);
  await assert.rejects(read(f, 'ok'), { code: 'VERIFICATION_REQUIRED' });
  await assert.rejects(f.ask('问'), { code: 'VERIFICATION_REQUIRED' });
});

const finds = f => f.requests().filter(request => request.action === 'find');

test('a question cut off with the service is looked up once after the restart, and not sent again', async t => {
  const f = fixture(t);
  const task = await f.ask('a=HOLD', { model: 'Neon' });
  const running = await f.until(() => f.tasks.getTask(task.id).progress);
  assert.equal(running.sentTo, 'a');
  const queued = await f.ask('问');
  f.tasks.close();
  assert.deepEqual([f.store.get(task.id).status, f.store.get(task.id).remoteState], ['interrupted', 'unknown']);
  const next = f.restart();
  const done = await f.until(() => next.getTask(task.id).status === 'succeeded' && next.getTask(task.id));
  assert.deepEqual(done.result, { text: '找回', sources: [], accountId: 'a', conversationId: 'made-up-thread' });
  assert.deepEqual([done.remoteState, done.error, done.progress], [undefined, undefined, undefined]);
  assert.ok(done.lookedBackAt);
  assert.deepEqual(finds(f), [{ accountId: 'a', action: 'find', query: 'a=HOLD', sentAt: Date.parse(running.submittedAt) / 1000, model: 'Neon' }]);
  // What never left has nothing to look up.
  assert.equal(next.getTask(queued.id).remoteState, 'notStarted');
  next.close();
  f.restart();
  await delay(300);
  assert.equal(finds(f).length, 1);
  assert.equal(f.requests().filter(request => request.action === 'search').length, 1);
});

test('what history does not have stays unknown; a read that fails is tried at the next start', async t => {
  const f = fixture(t);
  const none = await f.done(await f.ask('a=LOST find=CONVERSATION_NOT_FOUND'));
  const later = await f.done(await f.ask('a=LOST find=READ_FAILED'));
  // Failed and known to be: nothing to look up.
  await f.done(await f.ask('a=NEW'));
  await f.done(await f.ask('a=CRASH'));
  f.tasks.close();
  const next = f.restart();
  await f.until(() => finds(f).length === 2 && next.getTask(none.id).lookedBackAt);
  next.close();
  const third = f.restart();
  await f.until(() => finds(f).length === 3);
  await delay(200);
  assert.deepEqual(finds(f).map(request => request.query).filter(query => query.includes('NOT_FOUND')).length, 1);
  for (const { id } of [none, later]) {
    assert.deepEqual([third.getTask(id).status, third.getTask(id).remoteState], ['failed', 'unknown']);
  }
  assert.equal(third.getTask(later.id).lookedBackAt, undefined);
});

test('the same question asked again around then leaves a cut-off one unknown', async t => {
  const f = fixture(t);
  const lost = await f.done(await f.ask('a=LOST'));
  await f.done(await f.ask('a=LOST'));
  const other = await f.done(await f.ask('a=LOST 另一个'));
  f.tasks.close();
  const next = f.restart();
  await f.until(() => next.getTask(other.id).status === 'succeeded');
  await delay(200);
  assert.deepEqual(finds(f).map(request => request.query), ['a=LOST 另一个']);
  assert.equal(next.getTask(lost.id).remoteState, 'unknown');
});

test('nothing is looked up while the pool rests, is off, or for a cancelled task', async t => {
  const f = fixture(t);
  const cancelled = await f.ask('a=HOLD');
  await f.until(() => f.tasks.getTask(cancelled.id).progress);
  f.tasks.cancel(cancelled.id);
  await f.done(await f.ask('a=LOST'));
  await f.done(await f.ask('a=VERIFY'));
  f.tasks.close();
  const next = f.restart();
  await delay(300);
  assert.equal(finds(f).length, 0);
  next.close();
  await f.cli('aimode-off');
  f.restart().close();
  await delay(300);
  assert.equal(finds(f).length, 0);
  // Back on and rested: the lost one and the one the check interrupted are looked up, not the cancelled one.
  await f.cli('aimode-on', 'a');
  f.restart();
  await f.until(() => finds(f).length === 2);
  await delay(200);
  assert.deepEqual(finds(f).map(request => request.query).sort(), ['a=LOST', 'a=VERIFY']);
});

async function command(home, argv, input) {
  const child = spawn(process.execPath, [main, ...argv], { env: { ...process.env, GAM_HOME: home }, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout);
}

test('the command line and MCP reach the tool through the service', async t => {
  const f = fixture(t, []);
  const token = 'f'.repeat(64);
  const server = http.createServer(createHandler({ store: f.store, tasks: f.tasks,
    mcp: createMcpHandler(f.tasks), token }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(f.home, 'connection.json'), JSON.stringify({ url, token }));
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    server.close();
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
  const names = async () => (await client.listTools()).tools.map(tool => tool.name);
  const row = async () => (await command(f.home, ['tools'])).tools.find(tool => tool.id === 'aimode.search');
  assert.match((await row()).reason, /aimode-on/);
  assert.ok(!(await names()).includes('aimode.search'));

  await f.cli('aimode-on', 'a');
  assert.equal((await row()).effective, true);
  const listed = (await client.listTools()).tools.find(tool => tool.name === 'aimode.search');
  assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(),
    ['accountId', 'conversationId', 'model', 'operation', 'query', 'requestId']);
  assert.deepEqual(listed.inputSchema.properties.model.enum, ['Hydrogen', 'Helium', 'Neon', 'Carbon']);
  assert.deepEqual(listed.inputSchema.required, ['requestId']);
  const fetched = await command(f.home, ['run', 'aimode.search', '-', '--wait'],
    JSON.stringify({ requestId: 'cli-get', operation: 'get', conversationId: 'fake-ok-conversation' }));
  assert.equal(fetched.status, 'succeeded', fetched.error);
  assert.equal(fetched.result.title, '题');
  const task = await command(f.home, ['run', 'aimode.search', '-', '--wait'], JSON.stringify({ requestId: 'cli-1', query: '问' }));
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.result.sources[0].url, 'https://a.example/1');
  await f.done(await f.ask('a=BLOCKED'));
  const reply = await client.callTool({ name: 'aimode.search', arguments: { requestId: 'mcp-1', query: '问' } });
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /VERIFICATION_REQUIRED.*整个池暂停到 \d{4}/);
});

// The real worker, as far as it goes: it refuses before anything leaves.
const python = process.env.GAM_DIRECT_PYTHON || fileURLToPath(new URL('../direct/.venv/Scripts/python.exe', import.meta.url));
const skip = !existsSync(python) && 'no direct/.venv; set GAM_DIRECT_PYTHON to run it';

test('the real worker sends nothing for an account that never signed in', { skip }, async t => {
  const f = fixture(t, ['a'], { spawnProcess: spawn });
  const task = await f.done(await f.ask('问', { model: 'Carbon' }));
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /^LOGIN_REQUIRED: .*没有发送/);
});
