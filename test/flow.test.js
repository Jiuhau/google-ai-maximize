import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { flowAccounts, noteBalance, savedBalance, setFlowAccounts } from '../src/flow-accounts.js';
import { createFlowTools, priceOf, settings, ultraSeconds } from '../src/flow.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// Stands for direct/flow_read.py and direct/flow.py with real pipes. The account's balance comes
// from a file the test writes; what a generation does is written into the prompt as "how=...".
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw), home = process.env.GAM_HOME;
    fs.appendFileSync(path.join(home, 'requests.jsonl'), raw);
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message) => end({ ok: false, error: { code, remoteState, message, retryable: false } });
    const spentFile = path.join(home, 'spent.jsonl');
    const spent = id => (fs.existsSync(spentFile) ? fs.readFileSync(spentFile, 'utf8').trim().split('\\n') : [])
      .filter(Boolean).map(JSON.parse).filter(row => row.id === id).reduce((total, row) => total + row.credits, 0);
    if (request.action === 'balance') {
      const file = path.join(home, 'balance-' + request.accountId + '.json');
      if (!fs.existsSync(file)) return error('READ_FAILED', 'notStarted', '没有余额');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      return end({ ok: true, result: { credits: saved.credits - spent(request.accountId), tier: saved.tier,
        refreshAt: 1800090537, models: { omni: true, veoLite: true } } });
    }
    const how = /\\bhow=(\\w+)/.exec(request.prompt)?.[1] ?? 'OK';
    if (how === 'EARLY') return error('FLOW_CONFIRM_OFF', 'notStarted', '关着');
    if (how === 'MISMATCH') return error('FLOW_PARAMS_MISMATCH', 'notStarted', '它说 10 秒');
    if (how === 'CAP') return error('FLOW_COST_TOO_HIGH', 'notStarted', '要 30 点');
    if (how === 'NOCREDIT') return error('FLOW_CREDITS_EXHAUSTED', 'notStarted', '点数不足');
    if (how === 'NOPICTURE') return error('FLOW_IMAGE_QUOTA_EXHAUSTED', 'completed', '今日图片额度已用完');
    if (how === 'CRASH') process.exit(1);
    process.stdout.write('{"event":"submitted"}\\n');
    const price = request.action === 'image' ? 0 : (request.resolution === '720p' ? 3 : 1)
      * Math.min(request.durationSeconds ?? 5, 10) * ((request.durationSeconds ?? 5) > 10 ? 2 : 1) * request.count;
    fs.appendFileSync(spentFile, JSON.stringify({ id: request.accountId, credits: price }) + '\\n');
    if (how === 'REFUSED') return error('FLOW_REFUSED', 'completed', '无法生成');
    if (how === 'TIMEOUT') return error('FLOW_TIMEOUT', 'unknown', '到时限还没有生成完');
    if (how === 'LOST') process.exit(1);
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8),
      Buffer.from([0, 0, 4, 0, 0, 0, 2, 64])]);
    const files = [], pieces = [];
    for (let i = 1; i <= request.count; i++) {
      const name = 'flow-' + request.action + '-' + i + (request.action === 'image' ? '.png' : '.mp4');
      const data = request.action === 'image' ? png : Buffer.from('fake video ' + i);
      fs.writeFileSync(path.join(request.stagingDir, name), data);
      files.push({ name, sizeBytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
      pieces.push({ mediaId: 'm' + i, ...(request.action === 'video' && { resolutionShown: '360P', durationShown: '00:00:03' }) });
    }
    end({ ok: true, result: { projectId: 'p1', count: request.count, generationSeconds: 12.3,
      ...(request.action === 'video' && { creditsQuoted: price, creditsReceipt: price,
        agentSummary: '我将生成…', confirmText: '要消耗 ' + price + ' 个点数，开始生成这 ' + request.count + ' 个视频吗？' }),
      files, pieces } });
  });
`;

function fixture(t, ids = ['a'], balances = { a: { credits: 1000, tier: 'pro' } }) {
  const home = mkdtempSync(join(tmpdir(), 'gam-flow-'));
  const account = (id, enabled = true) => ({ id, transport: 'gemini-webapi', identity: id.charCodeAt(0).toString(16).repeat(32),
    enabled, verified: {}, acceptance: {} });
  const chatting = account('a');
  chatting.verified = { 'gemini.chat': ['new'] };
  chatting.acceptance['gemini.chat.new'] = { binding: acceptanceBinding(chatting, 'gemini.chat', 'new'), record: 'offline',
    confirmedAt: new Date().toISOString() };
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [chatting, account('b'), account('off', false)] }));
  setFlowAccounts(home, ids);
  for (const [id, balance] of Object.entries(balances)) {
    writeFileSync(join(home, `balance-${id}.json`), JSON.stringify(balance));
  }
  const direct = {
    async probe() {
      const now = Date.now();
      return { identity: chatting.identity, authenticated: true, model: 'Auto', capabilities: { 'gemini.chat': ['new'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 14000 };
    },
    async execute() { return { text: '好', externalConversationId: 'c_1', turnId: 'rc_1', model: 'Auto' }; },
    async close() {},
  };
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions, { loadDirect: async () => direct });
  const scripts = [];
  const flow = createFlowTools(home, access, { spawnProcess: (python, args, options) => {
    scripts.push(args[1]);
    return spawn(process.execPath, ['-e', script], options);
  } });
  const store = createStore(join(home, 'tasks.sqlite'), [...access.tools, ...flow]);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const requests = () => (existsSync(join(home, 'requests.jsonl'))
    ? readFileSync(join(home, 'requests.jsonl'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : []);
  async function until(check) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out');
  }
  let count = 0;
  return {
    home, tasks, store, scripts, requests, until, tools: flow,
    balance: (id, value) => noteBalance(home, id, value),
    sent: () => requests().filter(request => request.action !== 'balance'),
    make: (prompt, fields = {}, tool = 'flow.video') => tasks.submit(tool, { prompt, requestId: 'r' + ++count, ...fields }),
    done: ({ id }) => until(() => !['queued', 'running'].includes(tasks.getTask(id).status) && tasks.getTask(id)),
    row: async name => (await tasks.describe()).tools.find(tool => tool.id === name),
    pool: async () => (await tasks.describe()).pools.find(pool => pool.id === 'flow'),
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
  for (const name of ['flow.video', 'flow.image']) {
    const closed = await f.row(name);
    assert.equal(closed.effective, false);
    assert.match(closed.reason, /未开通.*flow-on/);
    assert.ok(!(await f.listed()).includes(name));
  }
  await assert.rejects(f.make('一只猫'), { statusCode: 404, message: /未开通/ });
  for (const args of [['off'], ['missing'], ['a', 'a'], []]) assert.equal(await f.cli('flow-on', ...args), 1);
  assert.deepEqual(flowAccounts(f.home), []);
  assert.deepEqual(await f.cli('flow-on', 'b', 'a'), { flow: ['b', 'a'] });
  assert.deepEqual(await f.cli('flow-status'), { flow: [{ id: 'b', enabled: true }, { id: 'a', enabled: true }] });
  assert.ok((await f.listed()).includes('flow.video'));
  // Both switches work, and neither touches the other pool's tools.
  f.tasks.setEnabled('tool', 'flow.image', false);
  assert.ok(!(await f.listed()).includes('flow.image'));
  assert.ok((await f.listed()).includes('flow.video'));
  f.tasks.setEnabled('tool', 'flow.image', true);
  f.tasks.setEnabled('pool', 'flow', false);
  assert.ok(!(await f.listed()).some(name => name.startsWith('flow.')));
  f.tasks.setEnabled('pool', 'flow', true);
  assert.deepEqual(await f.cli('flow-off'), { flow: null });
  assert.deepEqual(flowAccounts(f.home), []);
});

test('the published settings are checked before anything is queued', async t => {
  const f = fixture(t);
  const bad = [
    [{ prompt: ' ' }, /prompt/],
    [{ prompt: '猫', durationSeconds: 2 }, /durationSeconds/],
    [{ prompt: '猫', durationSeconds: 16 }, /durationSeconds/],
    [{ prompt: '猫', durationSeconds: 3.5 }, /durationSeconds/],
    [{ prompt: '猫', resolution: '1080p' }, /resolution/],
    [{ prompt: '猫', aspectRatio: '4:3' }, /aspectRatio/],
    [{ prompt: '猫', count: 5 }, /count/],
    [{ prompt: '猫', maxCredits: 0 }, /maxCredits/],
    [{ prompt: '猫', model: 'veo-3' }, /model/],
    // Veo Lite's page has no length or resolution of its own, so neither is accepted.
    [{ prompt: '猫', model: 'veo-3.1-lite', durationSeconds: 5 }, /durationSeconds/],
    [{ prompt: '猫', model: 'veo-3.1-lite', resolution: '360p' }, /resolution/],
    [{ prompt: '猫', nonsense: 1 }, /nonsense/],
  ];
  for (const [input, words] of bad) {
    await assert.rejects(f.tasks.submit('flow.video', { requestId: 'bad-' + Math.random(), ...input }),
      error => words.test(error.message), JSON.stringify(input));
  }
  for (const input of [{ prompt: '猫', aspectRatio: '16:9' }, { prompt: '猫', resolution: '2K', thinking: 'high' }]) {
    await assert.rejects(f.tasks.submit('flow.image', { requestId: 'bad-i-' + Math.random(), ...input, count: 2 }), /count/);
  }
  assert.deepEqual(f.sent(), []);
});

test('the price table decides what a request would cost before it is sent', () => {
  const video = (fields) => ({ model: 'omni-1.2-flash', count: 1, ...fields });
  assert.equal(priceOf(video({ durationSeconds: 3, resolution: '360p' })), 3);
  assert.equal(priceOf(video({ durationSeconds: 10, resolution: '720p' })), 30);
  assert.equal(priceOf(video({ durationSeconds: 15, resolution: '360p' })), 20);
  assert.equal(priceOf(video({ durationSeconds: 15, resolution: '720p' })), 60);
  assert.equal(priceOf(video({ durationSeconds: 3, resolution: '360p', count: 4 })), 12);
  assert.equal(priceOf(video({ model: 'veo-3.1-lite' }), 'ultra'), 5);
  assert.equal(priceOf(video({ model: 'veo-3.1-lite' }), 'pro'), 10);
  // What is not given takes the published default, and Veo Lite takes neither.
  assert.deepEqual(settings({ model: 'omni-1.2-flash', count: 1 }), { model: 'omni-1.2-flash', count: 1, durationSeconds: 5, resolution: '360p' });
  assert.deepEqual(settings({ model: 'veo-3.1-lite', count: 2 }), { model: 'veo-3.1-lite', count: 2 });
});

test('a video is made, the credits are counted from both sides and the files come back', async t => {
  const f = fixture(t);
  const task = await f.done(await f.make('一只纸船', { durationSeconds: 3, resolution: '360p', maxCredits: 5 }));
  assert.equal(task.status, 'succeeded');
  const { result } = task;
  assert.equal(result.accountId, 'a');
  assert.equal(result.projectId, 'p1');
  assert.equal(result.creditsQuoted, 3);
  assert.equal(result.creditsReceipt, 3);
  assert.equal(result.creditsBefore, 1000);
  assert.equal(result.creditsAfter, 997);
  assert.equal(result.creditsCharged, 3);
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0].mediaId, 'm1');
  assert.equal(result.artifacts[0].resolutionShown, '360P');
  assert.equal(result.artifacts[0].mimeType, 'video/mp4');
  assert.ok(existsSync(result.artifacts[0].path));
  // The length and resolution asked for go to the worker, with the cap it must respect.
  const [sent] = f.sent();
  assert.equal(sent.durationSeconds, 3);
  assert.equal(sent.resolution, '360p');
  assert.equal(sent.maxCredits, 5);
  assert.equal(sent.aspectRatio, '16:9');
  // The balance was read before and after, and the last reading is kept for the listing.
  assert.equal(f.requests().filter(request => request.action === 'balance').length, 2);
  assert.equal(savedBalance(f.home, 'a').credits, 997);
  assert.equal(savedBalance(f.home, 'a').tier, 'pro');
});

test('a picture costs no credits and goes through its own tool', async t => {
  const f = fixture(t);
  const task = await f.done(await f.make('一只橘猫', { resolution: '2K', thinking: 'low' }, 'flow.image'));
  assert.equal(task.status, 'succeeded');
  assert.equal(task.result.creditsCharged, 0);
  assert.equal(task.result.creditsQuoted, undefined);
  assert.equal(task.result.artifacts[0].width, 1024);
  assert.equal(task.result.artifacts[0].height, 576);
  assert.equal(task.result.artifacts[0].mimeType, 'image/png');
  const [sent] = f.sent();
  assert.equal(sent.action, 'image');
  assert.equal(sent.count, 1);
  assert.equal(sent.resolution, '2K');
  assert.equal(sent.thinking, 'low');
});

test('not enough credits, too dear and the wrong plan are all refused before sending', async t => {
  const f = fixture(t, ['a'], { a: { credits: 4, tier: 'pro' } });
  // 10 seconds at 720p would be 30 credits, and there are 4.
  const poor = await f.done(await f.make('贵的', { durationSeconds: 10, resolution: '720p', maxCredits: 100 }));
  assert.equal(poor.status, 'failed');
  assert.equal(poor.remoteState, 'notStarted');
  assert.match(poor.error, /FLOW_CREDITS_EXHAUSTED/);
  assert.match(poor.error, /还剩 4 点/);
  // Within the balance, but over the cap the caller set.
  const capped = await f.done(await f.make('超上限', { durationSeconds: 3, resolution: '360p', maxCredits: 2 }));
  assert.equal(capped.status, 'failed');
  assert.match(capped.error, /FLOW_COST_TOO_HIGH/);
  assert.equal(capped.remoteState, 'notStarted');
  // Lengths of 11 seconds and up are an Ultra setting. With one account the page would have the
  // last word, so the reading of its plan is what stops this, before anything is sent.
  const short = await f.done(await f.make('长的', { durationSeconds: ultraSeconds, maxCredits: 100 }));
  assert.equal(short.status, 'failed');
  assert.equal(short.remoteState, 'notStarted');
  assert.match(short.error, /FLOW_TIER_REQUIRED/);
  assert.match(short.error, /pro 档/);
  assert.deepEqual(f.sent(), []);
});

test('an Ultra account takes the longer lengths, and a Pro one is left out of that choice', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 1000, tier: 'pro' }, b: { credits: 9000, tier: 'ultra' } });
  // The plan is only known once a balance has been read.
  const first = await f.done(await f.make('短的', { durationSeconds: 3, maxCredits: 5, accountId: 'a' }));
  assert.equal(first.status, 'succeeded');
  await f.done(await f.make('短的', { durationSeconds: 3, maxCredits: 5, accountId: 'b' }));
  const long = await f.done(await f.make('长的', { durationSeconds: 12, maxCredits: 60 }));
  assert.equal(long.status, 'succeeded');
  assert.equal(long.accountId, 'b');
  // Over ten seconds the table charges twice the ten-second price: 10 × 1 × 2 at 360p.
  assert.equal(long.result.creditsCharged, 20);
});

test('each ending is reported apart, and nothing is ever sent twice', async t => {
  const f = fixture(t);
  const endings = [
    ['how=REFUSED', 'FLOW_REFUSED', 'completed'],
    ['how=TIMEOUT', 'FLOW_TIMEOUT', 'unknown'],
    ['how=NOCREDIT', 'FLOW_CREDITS_EXHAUSTED', 'notStarted'],
    ['how=MISMATCH', 'FLOW_PARAMS_MISMATCH', 'notStarted'],
    ['how=EARLY', 'FLOW_CONFIRM_OFF', 'notStarted'],
    // The process died after the spend was approved: that may have cost credits.
    ['how=LOST', 'WORKER_ERROR', 'unknown'],
  ];
  for (const [prompt, code, state] of endings) {
    const task = await f.done(await f.make(prompt, { durationSeconds: 3, maxCredits: 5 }));
    assert.equal(task.status, 'failed', prompt);
    assert.equal(task.remoteState, state, prompt);
    assert.match(task.error, new RegExp(code), prompt);
  }
  // One attempt each: a failure is never repeated by the service.
  assert.equal(f.sent().length, endings.length);
  // The same request number gives back the same task rather than a second attempt.
  const again = await f.tasks.submit('flow.video', { prompt: 'how=REFUSED', requestId: 'r1', durationSeconds: 3, maxCredits: 5 });
  assert.equal(again.status, 'failed');
  assert.equal(f.sent().length, endings.length);
});

test('a picture allowance that ran out keeps that account out until the next day', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 1000, tier: 'pro' }, b: { credits: 9000, tier: 'ultra' } });
  const gone = await f.done(await f.make('how=NOPICTURE', {}, 'flow.image'));
  assert.equal(gone.status, 'failed');
  assert.match(gone.error, /FLOW_IMAGE_QUOTA_EXHAUSTED/);
  const next = await f.done(await f.make('一只猫', {}, 'flow.image'));
  assert.equal(next.status, 'succeeded');
  assert.equal(next.accountId, 'b');
  const status = await f.cli('flow-status');
  assert.match(status.flow[0].picturesExhausted.until, /^\d{4}-\d{2}-\d{2} /);
  // Videos are a different allowance: the account out of pictures still takes them, and the
  // order among them is the credits each has left.
  const video = await f.done(await f.make('一只船', { durationSeconds: 3, maxCredits: 5 }));
  assert.equal(video.accountId, 'b');
  assert.deepEqual(f.tools[0].accounts({ model: 'omni-1.2-flash', count: 1 }), ['b', 'a']);
});

test('the account with the most credits left goes first', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 9000, tier: 'ultra' }, b: { credits: 12, tier: 'pro' } });
  assert.equal((await f.done(await f.make('一只船', { durationSeconds: 3, maxCredits: 5 }))).accountId, 'a');
  // The reading moves, and so does the order: an old number in front would keep sending every
  // request to an account that has run out.
  f.balance('a', { credits: 3, tier: 'ultra' });
  f.balance('b', { credits: 900, tier: 'pro' });
  assert.deepEqual(f.tools[0].accounts({ model: 'omni-1.2-flash', count: 1 }), ['b', 'a']);
});

test('without a reading of the balance nothing is sent', async t => {
  const f = fixture(t, ['a'], {});
  const task = await f.done(await f.make('没余额', { durationSeconds: 3, maxCredits: 5 }));
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /READ_FAILED/);
  assert.deepEqual(f.sent(), []);
});
