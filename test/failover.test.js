// Doing a request again on another account when Google delivered nothing: the setting, what moves
// and what stays. The music path here is the real one, worker and receipts included.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { runAccountsCli } from '../src/accounts-cli.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createReceipt } from '../src/gemini/browser/receipt.js';
import { boundTools, failoverEnabled, switchableCodes, switchableNotice } from '../src/gemini/access/failover.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const music = 'gemini.music';
const identities = { alpha: 'b'.repeat(64), beta: 'c'.repeat(64) };
const song = { operation: 'song', prompt: '一段安静的钢琴', requestId: 'song-1' };

// 128 kbit/s, 44.1 kHz frames of 417 bytes, behind a small ID3v2 tag.
function mp3(frames = 100) {
  const one = Buffer.alloc(417);
  one.set([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10]), Buffer.alloc(10),
    ...Array(frames).fill(one)]);
}

// A worker with real pipes, answering for whichever account the request names.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME, logFile = path.join(home, 'log.jsonl');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\\n').map(JSON.parse) : [];
    const op = request.action === 'probe' ? 'probe' : request.input.operation === 'read' ? 'read' : 'submit';
    fs.appendFileSync(logFile, JSON.stringify({ op, accountId: request.accountId, input: request.input }) + '\\n');
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const identities = ${JSON.stringify(identities)};
    if (op === 'probe') {
      const now = Date.now();
      return emit({ identity: identities[request.accountId], authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': [], 'gemini.music': ['song', 'instrumental', 'get'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    if (op === 'submit') {
      if (remote.crash) process.exit(1);
      const count = log.filter(row => row.op === 'submit').length;
      return emit({ externalConversationId: 'c_song_' + request.accountId + '_' + count, state: 'submitted' });
    }
    const id = request.input.externalConversationId;
    const who = id.split('_')[2];
    const base = { externalConversationId: id, turnId: 'rc_1', kind: 'song' };
    const state = remote.state[who];
    if (state !== 'completed') return emit({ ...base, state, notice: remote.notice?.[who] ?? ('说明 ' + state) });
    const bytes = Buffer.from(remote.bytes, 'base64');
    fs.writeFileSync(path.join(request.stagingDir, 'media.mp3'), bytes);
    emit({ ...base, state: 'completed',
      files: [{ name: 'media.mp3', sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] });
  });
`;

function fixture(t, remote = {}, ids = ['alpha', 'beta']) {
  const home = mkdtempSync(join(tmpdir(), 'gam-failover-'));
  const file = join(home, 'remote.json');
  const control = { state: { alpha: 'completed', beta: 'completed' }, bytes: mp3().toString('base64'), ...remote };
  writeFileSync(file + '.new', JSON.stringify(control));
  renameSync(file + '.new', file);
  const accounts = ids.map(id => {
    const account = { id, transport: 'gemini-webapi', identity: identities[id], enabled: true,
      verified: { [music]: ['song', 'instrumental', 'get'] }, acceptance: {} };
    for (const op of account.verified[music]) {
      account.acceptance[music + '.' + op] = { binding: acceptanceBinding(account, music, op),
        record: 'offline', confirmedAt: new Date().toISOString() };
    }
    return account;
  });
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const open = [];
  function boot() {
    const direct = createDirectProvider(home, {
      spawnProcess: (python, args, spawnOptions) => spawn(process.execPath, ['-e', script], spawnOptions) });
    const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
      { loadDirect: async () => direct, mediaPollMs: 20 });
    const store = createStore(join(home, 'tasks.sqlite'), access.tools);
    store.interrupt();
    const tasks = createTasks(store, home, access);
    let closed = false;
    const service = { access, tasks, async close() {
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
  return { home, boot, log, sends: () => log().filter(row => row.op === 'submit') };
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
const run = async (tasks, name, input) => settled(tasks, (await tasks.submit(name, input)).id);
const turnOn = home => writeFileSync(join(home, 'gemini-failover.json'), JSON.stringify({ enabled: true }));

describe('doing a request again on another account', { concurrency: 2 }, () => {
test('off by default, and the commands turn it on, off and show it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'gam-failover-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const said = [];
  const cli = (...args) => runAccountsCli(args, { home, stdout: line => said.push(JSON.parse(line)), stderr: () => {} });
  assert.equal(failoverEnabled(home), false);
  assert.equal(await cli('failover-status'), 0);
  assert.equal(await cli('failover-on'), 0);
  assert.equal(failoverEnabled(home), true);
  assert.equal(await cli('failover-status'), 0);
  assert.equal(await cli('failover-off'), 0);
  assert.equal(failoverEnabled(home), false);
  assert.deepEqual(said, [{ failover: 'off' }, { failover: 'on' }, { failover: 'on' }, { failover: 'off' }]);
  // Nothing else the command takes may turn it on.
  for (const args of [['failover-on', 'alpha'], ['failover'], ['failover-on', '--profile', '0'], ['failover-maybe']]) {
    assert.equal(await cli(...args), 1);
  }
  assert.equal(failoverEnabled(home), false);
  // A file of anything else is off as well.
  for (const content of ['{"enabled":"yes"}', '{}', 'not json']) {
    writeFileSync(join(home, 'gemini-failover.json'), content);
    assert.equal(failoverEnabled(home), false);
  }
});

test('which words leave another account a chance', () => {
  assert.deepEqual([...switchableCodes].filter(code => ['REFUSED', 'INCOMPLETE_DELIVERABLE', 'DOWNLOAD_FAILED',
    'TASKS_NOT_CONNECTED'].includes(code)), []);
  assert.equal(switchableNotice('说明 failed'), true);
  assert.equal(switchableNotice(undefined), true);
  assert.equal(switchableNotice('后端系统繁忙，请稍后再试'), true);
  assert.equal(switchableNotice('今天的生成次数已达上限'), true);
  for (const said of ['我无法为你生成这首音乐', 'I am only a language model and cannot help with that',
    '我不能创作涉及真实歌手声音的音乐。', '无法生成该视频，因为它涉及公众人物。', '视频生成失败：内容不符合安全准则',
    'Your prompt may violate our policies.', "Sorry, I can't do that."]) {
    assert.equal(switchableNotice(said), false, said);
  }
});

test('with the setting off a music Gemini gave up on fails where it is', async t => {
  const f = fixture(t, { state: { alpha: 'failed', beta: 'completed' } });
  const { tasks } = f.boot();
  const task = await run(tasks, music, song);
  assert.deepEqual([task.status, task.accountId, task.remoteState, task.attempts], ['failed', 'alpha', 'completed', undefined]);
  assert.match(task.error, /没能生成这首音乐/);
  assert.deepEqual(f.sends().map(row => row.accountId), ['alpha']);
});

test('with it on the request is done again on the next account, which delivers', async t => {
  const f = fixture(t, { state: { alpha: 'failed', beta: 'completed' } });
  turnOn(f.home);
  const { access, tasks } = f.boot();
  const task = await run(tasks, music, song);
  assert.equal(task.status, 'succeeded');
  assert.equal(task.accountId, 'beta');
  assert.equal(task.result.mediaState, 'completed');
  assert.equal(task.result.artifacts.length, 1);
  assert.equal(task.attempts.length, 1);
  assert.equal(task.attempts[0].accountId, 'alpha');
  assert.equal(task.attempts[0].remoteState, 'completed');
  assert.match(task.attempts[0].error, /没能生成这首音乐（Gemini 回复：说明 failed）/);
  assert.ok(task.attempts[0].progress.musicId);
  assert.deepEqual(f.sends().map(row => row.accountId), ['alpha', 'beta']);
  // Nothing of the first turn is left to reconcile, and the same request still returns this task.
  assert.deepEqual(access.pendingSubmissions(), []);
  assert.deepEqual(access.lostReplies(), []);
  assert.equal((await tasks.submit(music, song)).id, task.id);
  assert.deepEqual(f.sends().length, 2);
});

test('each account is tried once, and the last failure stands with the ones before it', async t => {
  const f = fixture(t, { state: { alpha: 'failed', beta: 'failed' } });
  turnOn(f.home);
  const { tasks } = f.boot();
  const task = await run(tasks, music, song);
  assert.deepEqual([task.status, task.accountId, task.remoteState], ['failed', 'beta', 'completed']);
  assert.deepEqual(task.attempts.map(item => item.accountId), ['alpha']);
  assert.match(task.error, /没能生成这首音乐[\s\S]*先前试过的账号：alpha（/);
  assert.deepEqual(f.sends().map(row => row.accountId), ['alpha', 'beta']);
});

test('nothing is sent again where no other account could take it', async t => {
  for (const [what, remote, ids, input] of [
    ['the only account there is', { state: { alpha: 'failed' } }, ['alpha'], song],
    ['an account the caller named', { state: { alpha: 'failed', beta: 'completed' } }, ['alpha', 'beta'],
      { ...song, accountId: 'alpha' }],
    ['a refusal of the content itself', { state: { alpha: 'failed', beta: 'completed' },
      notice: { alpha: '我无法为你生成这首音乐' } }, ['alpha', 'beta'], song],
  ]) {
    const f = fixture(t, remote, ids);
    turnOn(f.home);
    const { tasks } = f.boot();
    const task = await run(tasks, music, input);
    assert.deepEqual([task.status, task.accountId, task.attempts], ['failed', 'alpha', undefined], what);
    assert.deepEqual(f.sends().map(row => row.accountId), ['alpha'], what);
  }
});

test('an unresolved submission is never handed on, and its receipt stays', async t => {
  const f = fixture(t, { state: { alpha: 'failed', beta: 'completed' }, crash: true });
  turnOn(f.home);
  const { access, tasks } = f.boot();
  const task = await run(tasks, music, song);
  assert.equal(task.remoteState, 'unknown');
  assert.deepEqual([task.attempts, access.pendingSubmissions().length], [undefined, 1]);
  assert.equal(access.releaseAttempt(task.id), false);
  assert.deepEqual(f.sends().map(row => row.accountId), ['alpha']);
});

test('a released attempt leaves no receipt, so the next send is not a duplicate', async t => {
  const f = fixture(t, {}, ['alpha']);
  const { access } = f.boot();
  const receipt = createReceipt(f.home, 'task-1');
  receipt.begin(undefined, 'Auto');
  assert.throws(() => createReceipt(f.home, 'task-1').begin(undefined, 'Auto'));
  assert.equal(access.releaseAttempt('task-1'), true);
  createReceipt(f.home, 'task-1').begin(undefined, 'Auto');
  assert.equal(createReceipt(f.home, 'task-1').read().model, 'Auto');
});

// Which reason moves a request and which does not, over a provider that only reports outcomes.
const chat = 'gemini.chat';
const agent = 'gemini.agent';
const both = ['new', 'continue'];
const shapes = [[chat, both], [agent, ['start']]].map(([name, operations]) => ({
  name, operations, group: 'test', description: 'Test',
  schemaFor: ops => z.strictObject({
    operation: z.enum(ops), requestId: z.string(),
    ...(name === agent ? { goal: z.string() } : { prompt: z.string() }),
    accountId: z.string().optional(), conversationId: z.string().optional(), expectedTurnId: z.string().optional(),
  }),
}));

function outcomes(t, { on = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-failover-codes-'));
  if (on) turnOn(home);
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: ['a', 'b'].map(id => ({
    id, enabled: true, browser: 'private-browser-' + id, identity: 'opaque-' + id,
    verified: { [chat]: both, [agent]: ['start'] },
  })) }));
  const sends = [];
  let answer = () => ({ externalConversationId: 'remote-1', turnId: 'turn-1', text: 'Reply', model: 'test-model' });
  // Set by a test to keep the second account from answering until it says so.
  let held;
  const provider = {
    async probe({ id, identity }) {
      if (id === 'b' && held) await held.promise;
      return { identity, paidFallbackDisabled: true, model: 'test-model',
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 80 }],
        capabilities: { [chat]: both, [agent]: ['start'] } };
    },
    execute(account, name, input, options) {
      sends.push({ id: account.id, name, operation: input.operation });
      options.beforeSend?.();
      return answer(account, name, input);
    },
    close() {},
  };
  const access = createAccess(home, provider, shapes);
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { tasks, sends, reply: value => { answer = value; },
    hold: () => (held = Promise.withResolvers()) };
}

// Google ended the turn with nothing to deliver, for a reason that is not the request itself.
const ended = (code, remoteState = 'completed') => account => {
  if (account.id !== 'a') return { externalConversationId: 'remote-2', turnId: 'turn-9', text: 'Reply', model: 'test-model' };
  throw Object.assign(new Error('nothing'), { code, remoteState, reply: '原话' });
};

test('a turn that delivered nothing for Google own reasons moves to the next account', async t => {
  for (const code of ['NO_DELIVERABLE', 'CAPACITY_BUSY', 'TOOL_LIMIT', 'QUOTA_EXHAUSTED', 'UNUSABLE_REPLY', 'SEARCH_UNANSWERED']) {
    const f = outcomes(t);
    f.reply(ended(code));
    const task = await run(f.tasks, chat, { operation: 'new', prompt: 'x', requestId: 'r' });
    assert.deepEqual([task.status, task.accountId], ['succeeded', 'b'], code);
    assert.deepEqual(task.attempts.map(item => item.accountId), ['a'], code);
    assert.deepEqual(f.sends.map(row => row.id), ['a', 'b'], code);
  }
});

test('the content, half a deliverable, an open outcome and an unsent request all stay put', async t => {
  for (const [code, remoteState] of [['REFUSED', 'completed'], ['INCOMPLETE_DELIVERABLE', 'completed'],
    ['NO_DELIVERABLE', 'unknown'], ['NO_DELIVERABLE', 'notStarted']]) {
    const f = outcomes(t);
    f.reply(ended(code, remoteState));
    const task = await run(f.tasks, chat, { operation: 'new', prompt: 'x', requestId: 'r' });
    assert.notEqual(task.status, 'succeeded');
    assert.deepEqual([task.accountId, task.attempts], ['a', undefined], code + ' ' + remoteState);
    assert.deepEqual(f.sends.map(row => row.id), ['a'], code + ' ' + remoteState);
  }
});

test('a tool whose work stays with its account is never moved', async t => {
  assert.deepEqual([...boundTools].sort(), ['gemini.agent', 'gemini.schedule']);
  const f = outcomes(t);
  f.reply(ended('NO_DELIVERABLE'));
  const task = await run(f.tasks, agent, { operation: 'start', goal: 'x', requestId: 'r' });
  // Starting an agent also needs the owner's own consent, so this one never even reaches Google.
  assert.deepEqual([task.status, task.accountId, task.attempts, f.sends.length], ['failed', 'a', undefined, 0]);
});

test('a turn that continues an existing conversation is not moved', async t => {
  const f = outcomes(t);
  const first = await run(f.tasks, chat, { operation: 'new', prompt: 'x', requestId: 'r1' });
  assert.equal(first.status, 'succeeded');
  f.reply(ended('NO_DELIVERABLE'));
  const task = await run(f.tasks, chat, { operation: 'continue', prompt: 'y', requestId: 'r2',
    conversationId: first.result.conversationId, expectedTurnId: first.result.turnId });
  assert.deepEqual([task.status, task.accountId, task.attempts], ['failed', 'a', undefined]);
  assert.deepEqual(f.sends.map(row => row.operation), ['new', 'continue']);
});

test('an attempt that was sent is never reported as if nothing had been', async t => {
  const f = outcomes(t);
  f.reply(account => {
    throw Object.assign(new Error('nothing'),
      account.id === 'a' ? { code: 'NO_DELIVERABLE', remoteState: 'completed' } : { remoteState: 'notStarted' });
  });
  const task = await run(f.tasks, chat, { operation: 'new', prompt: 'x', requestId: 'r' });
  assert.deepEqual([task.status, task.accountId, task.remoteState], ['failed', 'b', 'completed']);
  assert.deepEqual(task.attempts.map(item => item.accountId), ['a']);
  assert.deepEqual(f.sends.map(row => row.id), ['a', 'b']);
});

test('cancelling while the next account is being chosen ends the task there', async t => {
  const f = outcomes(t);
  f.reply(ended('NO_DELIVERABLE'));
  const submitted = await f.tasks.submit(chat, { operation: 'new', prompt: 'x', requestId: 'r' });
  const gate = f.hold();
  await until(() => f.sends.length === 1, 'The first account was never tried');
  await delay(50);
  f.tasks.cancel(submitted.id);
  gate.resolve();
  await delay(100);
  const task = f.tasks.getTask(submitted.id);
  assert.ok(['cancelled', 'interrupted'].includes(task.status), task.status);
  assert.deepEqual(f.sends.map(row => row.id), ['a']);
  // And it stays that way: nothing writes the task back into the queue afterwards.
  await delay(100);
  assert.equal(f.tasks.getTask(submitted.id).status, task.status);
});

test('with the setting off the very same outcomes stay where they are', async t => {
  const f = outcomes(t, { on: false });
  f.reply(ended('NO_DELIVERABLE'));
  const task = await run(f.tasks, chat, { operation: 'new', prompt: 'x', requestId: 'r' });
  assert.deepEqual([task.status, task.accountId, task.attempts], ['failed', 'a', undefined]);
  assert.deepEqual(f.sends.map(row => row.id), ['a']);
});
});
