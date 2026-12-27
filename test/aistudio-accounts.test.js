import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { runAccountsCli } from '../src/accounts-cli.js';
import { noteQuota, resetTime, setStudioAccounts, studioAccounts, studioStatus } from '../src/aistudio-accounts.js';
import { createStudioTools } from '../src/aistudio.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A worker with real pipes. The prompt says per account how it ends, as in "a=QUOTA b=HOLD".
const script = `
  const fs = require('node:fs'), path = require('node:path');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), home = process.env.GAM_HOME;
    const how = new RegExp('\\\\b' + request.accountId + '=(\\\\w+)').exec(request.prompt ?? request.file ?? request.blocks[0].text)?.[1];
    fs.appendFileSync(path.join(home, 'requests.jsonl'), JSON.stringify({ account: request.accountId, model: request.model, action: request.action }) + '\\n');
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message, more) => end({ ok: false, error: { code, remoteState, message, retryable: false, ...more } });
    if (how === 'MODEL') return error('MODEL_UNAVAILABLE', 'notStarted', 'x');
    if (how === 'PLAN') return error('MODEL_UNAVAILABLE', 'notStarted', '这个账号的套餐没有这个模型：Only with Ultra');
    if (how === 'BUSY') return error('ACCOUNT_BUSY', 'notStarted', 'x');
    if (how === 'TERMS') return error('CONSENT_REQUIRED', 'notStarted', 'x');
    if (how === 'DRIVE') return error('CONSENT_REQUIRED', 'notStarted', '视频要先开启（页面提示 Temporary Chat is not supported）。');
    process.stdout.write('{"event":"submitted"}\\n');
    if (how === 'HOLD') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    if (how === 'LOST') process.exit(1);
    if (how === 'QUOTA') return error('STUDIO_QUOTA_EXHAUSTED', 'completed', '已达到每日限额，8 小时后重置');
    if (how === 'PARTIAL') return error('STUDIO_QUOTA_EXHAUSTED', 'completed', 'daily limit', { partial: true });
    if (how === 'DENIED') return error('PERMISSION_DENIED', 'completed', 'permission denied');
    if (how === 'SERVICE') return error('STUDIO_ERROR', 'completed', 'The service is unavailable.');
    if (how === 'TIMEOUT') return error('REPLY_TIMEOUT', 'unknown', '');
    end({ ok: true, result: { model: request.model, text: '好', format: 'markdown', sources: [], generationSeconds: 1 } });
  });
`;

// All that the choice of an account for a Gemini request learns from the scheduler is `load`.
// Here it takes the account with less to do, a before b.
function chooser(access) {
  const seen = {};
  const tool = { name: 'gemini.echo', pool: 'gemini', group: 'x', description: 'x', inputSchema: z.strictObject({ requestId: z.string() }), execute: async () => ({}) };
  const gemini = Object.create(access, {
    availableTools: { value: async () => [tool] },
    prepare: { value: async (name, input, { load, claim }) => {
      seen.load = load;
      const accountId = load('b').waiting < load('a').waiting ? 'b' : 'a';
      claim(accountId);
      return { accountId };
    } },
  });
  return { tool, gemini, seen };
}

function fixture(t, ids = ['a', 'b']) {
  const home = mkdtempSync(join(tmpdir(), 'gam-aistudio-accounts-'));
  const account = (id, enabled = true) => ({ id, transport: 'gemini-webapi', identity: id.charCodeAt(0).toString(16).repeat(32), enabled, verified: {}, acceptance: {} });
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account('a'), account('b'), account('c'), account('off', false)] }));
  setStudioAccounts(home, ids);
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions, { loadDirect: async () => { throw new Error('offline'); } });
  const studio = createStudioTools(home, access, { spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const choice = chooser(access);
  const store = createStore(join(home, 'tasks.sqlite'), [...studio, choice.tool]);
  const tasks = createTasks(store, home, choice.gemini);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function until(check) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out');
  }
  let count = 0;
  const f = {
    home, tasks, until,
    chat: async () => (await tasks.submit('gemini.echo', { requestId: 'chat' + ++count })).accountId,
    loads: () => ({ a: choice.seen.load('a'), b: choice.seen.load('b') }),
    idle: () => until(() => !tasks.list().some(({ status }) => ['queued', 'running'].includes(status))).then(() => delay(30)),
    sent: () => existsSync(join(home, 'requests.jsonl'))
      ? readFileSync(join(home, 'requests.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line).account).join('') : '',
    go: id => writeFileSync(join(home, 'go-' + id), ''),
    ask: (prompt, fields = {}) => tasks.submit('aistudio.generate', { prompt, requestId: 'r' + ++count, ...fields }),
    film: (prompt, fields = {}) => tasks.submit('aistudio.video', { prompt, requestId: 'r' + ++count, ...fields }),
    done: ({ id }) => until(() => !['queued', 'running'].includes(tasks.getTask(id).status) && tasks.getTask(id)),
    status: () => studioStatus(home, () => true),
    async cli(...args) {
      const lines = [];
      const code = await runAccountsCli(args, { home, stdout: line => lines.push(line), stderr: line => lines.push(line), setupStudio: async () => true });
      return code ? code : JSON.parse(lines.join('\n')).aistudio;
    },
  };
  return f;
}

test('accounts are named in order, and an opened one is added to them', async t => {
  const f = fixture(t, []);
  assert.equal(await f.cli('aistudio-on', 'a'), 'a');
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'aistudio.json'), 'utf8')), { accountId: 'a' });
  assert.deepEqual(await f.cli('aistudio-setup', 'b'), ['a', 'b']);
  assert.deepEqual(await f.cli('aistudio-setup', 'a'), ['a', 'b']);
  assert.deepEqual(await f.cli('aistudio-on', 'b', 'a'), ['b', 'a']);
  assert.deepEqual(studioAccounts(f.home), ['b', 'a']);
  for (const args of [['a', 'off'], ['a', 'a'], ['missing'], []]) assert.equal(await f.cli('aistudio-on', ...args), 1);
  assert.deepEqual(studioAccounts(f.home), ['b', 'a']);
  assert.equal(await f.cli('aistudio-on', 'a'), 'a');
  assert.equal(await f.cli('aistudio-off'), null);
  assert.deepEqual(studioAccounts(f.home), []);
});

test('two requests run at the same time on two accounts, and the next takes the first that is free', async t => {
  const f = fixture(t);
  const first = await f.ask('a=HOLD b=HOLD');
  const second = await f.ask('a=HOLD b=HOLD');
  await f.until(() => f.sent() === 'ab' || f.sent() === 'ba');
  assert.deepEqual([first, second].map(({ id }) => f.tasks.getTask(id)).map(task => [task.status, task.accountId]), [['running', 'a'], ['running', 'b']]);
  const third = await f.ask('写一句');
  const fourth = await f.ask('写一句', { accountId: 'a' });
  await delay(50);
  const waiting = f.tasks.getTask(third.id);
  assert.equal(waiting.status, 'queued');
  assert.match(waiting.queueReason, new RegExp(`账号 a 正在执行任务 ${first.id}.*账号 b 正在执行任务 ${second.id}.*先空出来`));
  assert.match(f.tasks.getTask(fourth.id).queueReason, /^账号 a 正在执行任务.*还有 1 个任务排在本任务前面。$/);
  f.go('b');
  const done = await f.done(third);
  assert.deepEqual([done.accountId, done.result.accountId, 'switchedFrom' in done.result], ['b', 'b', false]);
  assert.equal(f.tasks.getTask(first.id).status, 'running');
  // Passed over in the other queue, the third no longer stands before the fourth.
  assert.match(f.tasks.getTask(fourth.id).queueReason, new RegExp(`^账号 a 正在执行任务 ${first.id}（aistudio.generate）。$`));
  f.go('a');
  assert.equal((await f.done(fourth)).accountId, 'a');
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'a');
});

test('a used-up allowance sends the same request once with the next account', async t => {
  const f = fixture(t);
  const task = await f.done(await f.ask('a=QUOTA'));
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(task.accountId, 'b');
  assert.deepEqual([task.result.accountId, task.result.switchedFrom], ['b', [{ accountId: 'a', code: 'STUDIO_QUOTA_EXHAUSTED' }]]);
  assert.equal(f.sent(), 'ab');
  const [a, b] = f.status();
  const hours = (new Date(a.quotaExhausted.until) - Date.now()) / 3_600_000;
  assert.ok(hours > 7.9 && hours <= 8, a.quotaExhausted.until);
  assert.deepEqual(b, { id: 'b', enabled: true });
  assert.deepEqual((await f.tasks.describe()).pools[0], { id: 'aistudio', enabled: true, accounts: [a, b] });
  assert.deepEqual(await f.cli('aistudio-status'), [a, b]);
  // Not asked again until then.
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'b');
  assert.equal(f.sent(), 'abb');
  const last = await f.done(await f.ask('b=QUOTA'));
  assert.equal(last.remoteState, 'completed');
  assert.match(last.error, /^STUDIO_QUOTA_EXHAUSTED: /);
  await assert.rejects(f.ask('写一句'), { statusCode: 503, remoteState: 'notStarted', message: /^STUDIO_QUOTA_EXHAUSTED: .*a 额度用完，预计 .*；b 额度用完.*没有发送/ });
  assert.equal(f.sent(), 'abbb');
  // The caller may still insist on one, and a success takes the note back.
  assert.equal((await f.done(await f.ask('写一句', { accountId: 'a' }))).status, 'succeeded');
  assert.equal(f.status()[0].quotaExhausted, undefined);
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'a');
});

test('both used up in one request: each is asked once and the error names both', async t => {
  const f = fixture(t);
  const task = await f.done(await f.ask('a=QUOTA b=QUOTA'));
  assert.deepEqual([task.status, task.remoteState, task.accountId, f.sent()], ['failed', 'completed', 'b', 'ab']);
  assert.match(task.error, /^STUDIO_QUOTA_EXHAUSTED: .*账号 b 的结果，之前因 a STUDIO_QUOTA_EXHAUSTED 换过号/);
});

test('permission denied pauses new requests across accounts', async t => {
  const f = fixture(t);
  const task = await f.done(await f.ask('a=DENIED', { accountId: 'a' }));
  assert.match(task.error, /PERMISSION_DENIED.*暂停/);
  assert.equal(task.remoteState, 'completed');
  await assert.rejects(f.ask('写一句', { accountId: 'b' }), /暂停/);
  assert.equal(f.sent(), 'a');
});

test('no other failure is sent again with another account', async t => {
  const f = fixture(t);
  const expected = [['SERVICE', 'STUDIO_ERROR', 'completed'], ['TIMEOUT', 'REPLY_TIMEOUT', 'unknown'],
    ['LOST', 'WORKER_ERROR', 'unknown'], ['BUSY', 'ACCOUNT_BUSY', 'notStarted'], ['TERMS', 'CONSENT_REQUIRED', 'notStarted'],
    ['PARTIAL', 'STUDIO_QUOTA_EXHAUSTED', 'completed']];
  for (const [index, [how, code, state]] of expected.entries()) {
    const task = await f.done(await f.ask('a=' + how));
    assert.deepEqual([task.status, task.remoteState, task.accountId], ['failed', state, 'a'], how);
    assert.ok(task.error.startsWith(code + ': '), task.error);
    assert.equal(f.sent(), 'a'.repeat(index + 1));
  }
  // An account the caller chose is never left, whatever it says.
  await f.cli('aistudio-on', 'a', 'b');
  for (const how of ['QUOTA', 'MODEL']) assert.equal((await f.done(await f.ask('a=' + how, { accountId: 'a' }))).accountId, 'a');
  assert.ok(!f.sent().includes('b'));
});

test('a model goes to the account that has it, and is refused when none does', async t => {
  const f = fixture(t);
  const carbon = { model: 'gemini-4-carbon' };
  const task = await f.done(await f.ask('a=PLAN', carbon));
  assert.deepEqual([task.accountId, task.result.switchedFrom], ['b', [{ accountId: 'a', code: 'MODEL_UNAVAILABLE' }]]);
  assert.deepEqual(f.status()[0].cannot.map(({ what }) => what), ['gemini-4-carbon']);
  assert.equal((await f.done(await f.ask('写一句', carbon))).accountId, 'b');
  assert.equal(f.sent(), 'abb');
  // Only that model: the account goes on with the others.
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'a');
  const none = await f.done(await f.ask('b=MODEL', carbon));
  assert.deepEqual([none.status, none.remoteState], ['failed', 'notStarted']);
  const days = f.status().map(({ cannot: [{ since, retryAfter }] }) => Math.round((new Date(retryAfter) - new Date(since)) / 86_400_000));
  assert.deepEqual(days, [7, 1]);
  await assert.rejects(f.ask('写一句', carbon), { message: /^MODEL_UNAVAILABLE: .*a 用不了 gemini-4-carbon；b 用不了/ });
  // Named again, they are tried again.
  await f.cli('aistudio-on', 'a', 'b');
  assert.equal((await f.done(await f.ask('写一句', carbon))).accountId, 'a');
});

test('a video goes to the account that saves to Drive', async t => {
  const f = fixture(t);
  // The worker has no video to give: what counts is who was asked.
  await f.done(await f.film('a=DRIVE'));
  assert.equal(f.sent(), 'ab');
  assert.deepEqual(f.status()[0].cannot.map(({ what }) => what), ['aistudio.video']);
  await f.done(await f.film('一只纸船'));
  assert.equal(f.sent(), 'abb');
  await f.done(await f.film('b=DRIVE'));
  await assert.rejects(f.film('一只纸船'), { message: /^CONSENT_REQUIRED: .*Google Drive/ });
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'a');
});

test('every tool of the pool moves on from a used-up account', async t => {
  const f = fixture(t);
  const file = join(f.home, 'a=QUOTA.wav');
  writeFileSync(file, 'x');
  const inputs = { speech: { text: 'a=QUOTA' }, music: { prompt: 'a=QUOTA' }, image: { prompt: 'a=QUOTA' }, video: { prompt: 'a=QUOTA' }, transcribe: { file } };
  const names = (await f.tasks.describe()).tools.map(({ id }) => id).filter(id => id.startsWith('aistudio.')).map(id => id.split('.')[1]).filter(name => name !== 'generate');
  assert.deepEqual(names.sort(), Object.keys(inputs).sort());
  for (const [index, name] of names.entries()) {
    await f.cli('aistudio-on', 'a', 'b');
    // Again no product to give: what counts is who was asked.
    assert.equal((await f.done(await f.tasks.submit('aistudio.' + name, { ...inputs[name], requestId: name }))).accountId, 'b', name);
    assert.equal(f.sent(), 'ab'.repeat(index + 1), name);
  }
});

test('waiting for the other account can be cancelled, and nothing is sent', async t => {
  const f = fixture(t);
  const held = await f.ask('b=HOLD', { accountId: 'b' });
  await f.until(() => f.sent() === 'b');
  const moving = await f.ask('a=QUOTA', {});
  await f.until(() => f.sent() === 'ba' && f.tasks.getTask(moving.id).status === 'queued');
  assert.match(f.tasks.getTask(moving.id).queueReason, new RegExp(`^账号 b 正在执行任务 ${held.id}`));
  assert.deepEqual([f.tasks.cancel(moving.id)].map(task => [task.status, task.remoteState]), [['cancelled', 'notStarted']]);
  f.go('b');
  assert.equal((await f.done(held)).status, 'succeeded');
  assert.equal((await f.done(await f.ask('写一句'))).accountId, 'b');
  assert.equal(f.sent(), 'bab');
});

const free = { waiting: 0, background: 0 };
const busy = { waiting: 1, background: 0 };

test('a request that moved to another account counts for that one while it runs there', async t => {
  const f = fixture(t);
  await f.chat();
  await f.idle();
  const held = await f.ask('b=HOLD', { accountId: 'b' });
  await f.until(() => f.sent() === 'b');
  // It stands in both queues, gets a, and comes back to b while its first place there is still in line.
  const moving = await f.ask('a=QUOTA b=HOLD');
  await f.until(() => f.sent() === 'ba' && f.tasks.getTask(moving.id).status === 'queued');
  f.tasks.cancel(held.id);
  await f.until(() => f.sent() === 'bab');
  assert.deepEqual([f.tasks.getTask(moving.id).status, f.tasks.getTask(moving.id).accountId], ['running', 'b']);
  await f.until(() => f.loads().b.waiting === 1);
  assert.deepEqual(f.loads(), { a: free, b: busy });
  const behind = await f.ask('写一句', { accountId: 'b' });
  const last = await f.ask('写一句', { accountId: 'b' });
  assert.match(f.tasks.getTask(last.id).queueReason, new RegExp(`^账号 b 正在执行任务 ${moving.id}.*还有 1 个任务`));
  f.go('b');
  await Promise.all([moving, behind, last].map(f.done));
  await f.idle();
  assert.deepEqual(f.loads(), { a: free, b: free });
});

test('a second account for AI Studio changes nothing for the choice of a Gemini account', async t => {
  const seen = [];
  for (const ids of [['a'], ['a', 'b']]) {
    const f = fixture(t, ids);
    await f.chat();
    await f.idle();
    // Both accounts are busy, and two more wait: for a, or for whichever is free first.
    await f.ask('a=HOLD');
    if (ids.length > 1) await f.ask('b=HOLD', { accountId: 'b' });
    await f.until(() => f.sent().length === ids.length);
    const waiting = [await f.ask('写一句'), await f.ask('写一句')];
    await delay(30);
    const { a, b } = f.loads();
    // The request sent to b here is there on purpose, so it is left out.
    seen.push({ a, b: { ...b, waiting: b.waiting - (ids.length - 1) }, chosen: await f.chat() });
    // Cancelled, they leave nothing behind.
    for (const { id } of waiting) f.tasks.cancel(id);
    f.go('a');
    f.go('b');
    await f.idle();
    assert.deepEqual(f.loads(), { a: free, b: free });
  }
  assert.deepEqual(seen, [{ a: { waiting: 3, background: 0 }, b: free, chosen: 'b' }, { a: { waiting: 3, background: 0 }, b: free, chosen: 'b' }]);
});

test('a queued request passes over an account that ran out meanwhile', async t => {
  const f = fixture(t);
  const first = await f.ask('a=HOLD', { accountId: 'a' });
  const other = await f.ask('b=HOLD', { accountId: 'b' });
  await f.until(() => f.sent().length === 2);
  const waiting = await f.ask('写一句');
  noteQuota(f.home, 'a');
  f.tasks.cancel(first.id);
  await f.until(() => /^账号 b [^。]*。$/.test(f.tasks.getTask(waiting.id).queueReason));
  f.go('b');
  const task = await f.done(waiting);
  assert.deepEqual([task.accountId, task.result.switchedFrom], ['b', undefined]);
  assert.equal(f.tasks.getTask(other.id).status, 'succeeded');
});

test('a single account is always asked, whatever was noted, and its results stay as they were', async t => {
  const f = fixture(t, ['a']);
  for (const count of [1, 2]) {
    const task = await f.done(await f.ask('a=QUOTA'));
    assert.deepEqual([task.status, task.remoteState, f.sent().length], ['failed', 'completed', count]);
    assert.ok(!task.error.includes('换过号'));
  }
  assert.ok(f.status()[0].quotaExhausted);
  const task = await f.done(await f.ask('写一句'));
  assert.deepEqual(Object.keys(task.result).sort(), ['format', 'generationSeconds', 'model', 'sources', 'text']);
  await assert.rejects(f.ask('写一句', { accountId: 'b' }), { statusCode: 404, message: /只开通了账号 a/ });
});

test('the allowance is back when the page says so, or at midnight Pacific time', () => {
  const at = Date.parse('2026-12-23T10:00:00Z');
  const midnight = '2026-12-24T08:00:00.000Z';
  for (const [words, expected] of [['已达到 Google AI Pro 每日限额，8 小时后重置', '2026-12-23T18:00:00.000Z'],
    ['Daily limit reached. Resets in 5 hours and 30 minutes', '2026-12-23T15:30:00.000Z'], ['Try again in 2h 5m', '2026-12-23T12:05:00.000Z'],
    ['1 天 2 小时后重置', '2026-12-24T12:00:00.000Z'], ['Resets at 12:00 AM PT', midnight],
    ["You've reached your daily limit of 5 in this model", midnight], ['', midnight]]) {
    assert.equal(new Date(resetTime(words, at)).toISOString(), expected, words);
  }
  // Around the change of the clocks.
  assert.equal(new Date(resetTime('', Date.parse('2027-03-14T09:00:00Z'))).toISOString(), '2027-03-15T07:00:00.000Z');
  assert.equal(new Date(resetTime('', Date.parse('2026-11-01T07:30:00Z'))).toISOString(), '2026-11-02T08:00:00.000Z');
});

test('damaged notes are no obstacle', async t => {
  const f = fixture(t);
  writeFileSync(join(f.home, 'aistudio-notes.json'), '[broken');
  assert.equal((await f.done(await f.ask('a=QUOTA'))).accountId, 'b');
  assert.ok(f.status()[0].quotaExhausted);
});
