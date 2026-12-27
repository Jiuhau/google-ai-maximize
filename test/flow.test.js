import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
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
    if (request.action === 'upscale') {
      const size = request.resolution ?? '720p';
      const price = size === '4K' ? 50 : 0;
      if (price > request.maxCredits) return error('FLOW_COST_TOO_HIGH', 'notStarted', '菜单里写着 ' + price + ' 点');
      if (request.mediaId === 'd0000000-0000-4000-8000-000000000000') {
        return error('UNSUPPORTED_SETTING', 'notStarted', 'Flow 给这件作品的高清重塑档位里没有 ' + size);
      }
      if (price) process.stdout.write('{"event":"submitted"}\\n');
      fs.appendFileSync(spentFile, JSON.stringify({ id: request.accountId, credits: price }) + '\\n');
      const name = 'flow-upscale-' + size.toLowerCase() + '.mp4';
      const data = Buffer.from('fake upscaled video');
      fs.writeFileSync(path.join(request.stagingDir, name), data);
      return end({ ok: true, result: { projectId: request.projectId, count: 1, resolution: size,
        creditsQuoted: price, confirmText: size + ' 已高清重塑', generationSeconds: 5.5,
        files: [{ name, sizeBytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') }],
        pieces: [{ mediaId: request.mediaId, resolutionShown: '360P', durationShown: '00:00:03' }] } });
    }
    if (request.action === 'edit' || request.action === 'extend') {
      const seconds = request.durationSeconds ?? 3;
      const price = 3 * Math.min(seconds, 10) * (seconds > 10 ? 2 : 1);
      if (request.mediaId === 'd0000000-0000-4000-8000-000000000000') {
        return error('FLOW_PARAMS_MISMATCH', 'notStarted', '它说 10 秒');
      }
      if (price > request.maxCredits) return error('FLOW_COST_TOO_HIGH', 'notStarted', '它说要 ' + price + ' 点');
      process.stdout.write('{"event":"submitted"}\\n');
      fs.appendFileSync(spentFile, JSON.stringify({ id: request.accountId, credits: price }) + '\\n');
      const name = 'flow-' + request.action + '-1.mp4';
      const data = Buffer.from('fake changed video');
      fs.writeFileSync(path.join(request.stagingDir, name), data);
      return end({ ok: true, result: { projectId: request.projectId, count: 1, creditsQuoted: price,
        creditsReceipt: price, agentSummary: '我将改这段视频…', generationSeconds: 30.5,
        confirmText: '要消耗 ' + price + ' 个点数，开始生成这 1 个视频吗？',
        sourceMediaId: request.mediaId, versions: 2, sourceDurationShown: '00:00:03',
        files: [{ name, sizeBytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') }],
        pieces: [{ mediaId: request.mediaId, durationShown: '00:00:06' }] } });
    }
    if (request.referenceFiles) {
      fs.appendFileSync(path.join(home, 'staged.jsonl'), JSON.stringify(request.referenceFiles
        .map(file => [file, fs.readFileSync(path.join(request.stagingDir, file)).length])) + '\\n');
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
  const staged = () => (existsSync(join(home, 'staged.jsonl'))
    ? readFileSync(join(home, 'staged.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  async function until(check) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(10)) {
      const value = check();
      if (value) return value;
    }
    assert.fail('Timed out');
  }
  let count = 0;
  return {
    home, tasks, store, scripts, requests, staged, until, tools: flow,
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

// A real little PNG: the local-file rules read it through, so a stand-in will not do.
function png(width = 4, height = 4) {
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: height },
    () => Buffer.concat([Buffer.alloc(1), Buffer.alloc(width * 3, 200)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

test('reference pictures are read by the local-file rules and staged for the worker', async t => {
  const f = fixture(t);
  const folder = mkdtempSync(join(tmpdir(), 'gam-flow-refs-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const picture = join(folder, 'ref.png');
  writeFileSync(picture, png(8, 6));
  const task = await f.done(await f.make('一只船', { durationSeconds: 3, maxCredits: 5, referenceImages: [picture] }));
  assert.equal(task.status, 'succeeded');
  // Only a name crosses over, never the caller's own path, and the bytes are really there.
  const [name] = f.sent()[0].referenceFiles;
  assert.match(name, /^ref-[0-9a-f]{10}-1\.png$/, '名字每次都带一串随机的，免得认成上次传的那张');
  assert.equal(JSON.stringify(f.sent()[0]).includes(folder.replaceAll('\\', '\\\\')), false);
  assert.deepEqual(f.staged(), [[[name, png(8, 6).length]]]);
  // A second call with the same picture gets a name of its own.
  await f.done(await f.make('一只船', { durationSeconds: 3, maxCredits: 5, referenceImages: [picture] }));
  assert.notEqual(f.sent()[1].referenceFiles[0], name);
});

test('image references and video frames use staged files and reject ambiguous input', async t => {
  const f = fixture(t);
  const folder = mkdtempSync(join(tmpdir(), 'gam-flow-frames-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const firstFrame = join(folder, 'first.png');
  const lastFrame = join(folder, 'last.png');
  writeFileSync(firstFrame, png(4, 4));
  writeFileSync(lastFrame, png(9, 6));
  const referenceImages = [firstFrame, lastFrame];
  await assert.rejects(f.make('船', { lastFrame }), /首帧/);
  await assert.rejects(f.make('船', { referenceImages, firstFrame }), /不能同时/);
  await assert.rejects(f.make('船', { referenceImages: [...referenceImages, ...referenceImages] }, 'flow.image'), /referenceImages/);
  await assert.rejects(f.make('船', { referenceImages: [join(folder, 'cookies.png')] }, 'flow.image'), /敏感/);
  await assert.rejects(f.make('船', { firstFrame: join(folder, 'cookies.png') }), /敏感/);
  assert.equal(f.sent().length, 0);
  const image = await f.done(await f.make('画船', { referenceImages }, 'flow.image'));
  assert.equal(image.status, 'succeeded');
  const video = await f.done(await f.make('船', { firstFrame, lastFrame }));
  assert.equal(video.result.frameMode, 'agent');
  assert.match(video.result.frameNote, /未锁定/);
  await f.done(await f.make('船', { firstFrame, model: 'veo-3.1-lite' }));
  assert.deepEqual(f.sent().map(r => r.frameMode), [undefined, 'firstLast', 'first']);
  for (const sent of f.sent()) {
    assert.ok(!('firstFrame' in sent || 'lastFrame' in sent || 'referenceImages' in sent));
    assert.ok(sent.referenceFiles.every(name => /^ref-[a-f0-9]{10}-[12]\.png$/.test(name)));
  }
  assert.deepEqual(f.staged()[1].map(([, bytes]) => bytes), [png(4, 4).length, png(9, 6).length]);
});

test('a picture this service may not read is refused before anything is queued', async t => {
  const f = fixture(t);
  const folder = mkdtempSync(join(tmpdir(), 'gam-flow-refs-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const good = join(folder, 'ref.png');
  writeFileSync(good, png());
  writeFileSync(join(folder, 'cookies.png'), png());
  writeFileSync(join(folder, 'notes.txt'), 'hello');
  writeFileSync(join(f.home, 'inside.png'), png());
  const bad = [
    [join(folder, 'cookies.png'), /敏感/],
    [join(folder, 'notes.txt'), /PNG/],
    [join(folder, 'gone.png'), /找不到/],
    [join(f.home, 'inside.png'), /数据目录/],
    [`${folder}\\..\\${folder.split('\\').at(-1)}\\ref.png`, /\.\./],
    ['relative.png', /referenceImages/],
  ];
  for (const [file, words] of bad) {
    await assert.rejects(f.tasks.submit('flow.video', { requestId: 'ref-' + Math.random(), prompt: '一只船',
      durationSeconds: 3, maxCredits: 5, referenceImages: [file] }), error => words.test(error.message), file);
  }
  await assert.rejects(f.tasks.submit('flow.video', { requestId: 'ref-many', prompt: '一只船',
    referenceImages: [good, good, good, good] }), /referenceImages/);
  assert.deepEqual(f.sent(), []);
  // A file that only goes wrong when it is read through fails the task, and still sends nothing.
  writeFileSync(join(folder, 'fake.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const task = await f.done(await f.make('一只船', { durationSeconds: 3, maxCredits: 5,
    referenceImages: [join(folder, 'fake.png')] }));
  assert.equal(task.status, 'failed');
  assert.deepEqual(f.sent(), []);
});

test('an enlargement is one account\'s own piece, at a tier that account has', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 900, tier: 'pro' }, b: { credits: 9000, tier: 'ultra' } });
  const piece = { projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002' };
  const ask = (fields, id = 'up-' + Math.random()) =>
    f.tasks.submit('flow.upscale', { requestId: id, ...piece, accountId: 'a', ...fields });
  for (const [fields, words] of [[{ projectId: 'nope' }, /projectId/], [{ mediaId: '' }, /mediaId/],
    [{ resolution: '8K' }, /resolution/], [{ maxCredits: -1 }, /maxCredits/], [{ prompt: '猫' }, /prompt/]]) {
    await assert.rejects(ask(fields), error => words.test(error.message), JSON.stringify(fields));
  }
  await assert.rejects(f.tasks.submit('flow.upscale', { requestId: 'up-noaccount', ...piece }), /accountId/);
  // 4K is an Ultra setting. Until a balance has been read the plan is not known, so the request
  // is let through and the reading before the send turns it down; afterwards it never queues.
  const unread = await f.done(await ask({ resolution: '4K' }, 'up-4k-unread'));
  assert.equal(unread.status, 'failed');
  assert.match(unread.error, /FLOW_TIER_REQUIRED/);
  assert.deepEqual(f.sent(), []);
  await assert.rejects(ask({ resolution: '4K' }), /FLOW_TIER_REQUIRED/);
  assert.deepEqual(f.sent(), []);
  // The cheapest tier the piece has, taken on the account that made it.
  const free = await f.done(await ask({}));
  assert.equal(free.status, 'succeeded');
  assert.equal(free.accountId, 'a');
  assert.equal(free.result.resolution, '720p');
  assert.equal(free.result.creditsCharged, 0);
  assert.equal(free.result.artifacts[0].mediaId, piece.mediaId);
  assert.equal(f.sent().at(-1).action, 'upscale');
  assert.equal(f.sent().at(-1).projectId, piece.projectId);
  // 4K on the Ultra account: read before and after, and what it really cost is in the result.
  const paid = await f.done(await f.tasks.submit('flow.upscale', { requestId: 'up-4k', ...piece,
    accountId: 'b', resolution: '4K' }));
  assert.equal(paid.status, 'succeeded');
  assert.equal(paid.result.creditsQuoted, 50);
  assert.equal(paid.result.creditsCharged, 50);
  assert.equal(paid.result.creditsBefore - paid.result.creditsAfter, 50);
});

test('an enlargement that costs too much, or that the piece is not offered, spends nothing', async t => {
  const f = fixture(t, ['b'], { b: { credits: 9000, tier: 'ultra' } });
  const piece = { projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002' };
  // The price table turns 4K down before the browser is even opened.
  const dear = await f.done(await f.tasks.submit('flow.upscale', { requestId: 'up-cap', ...piece,
    accountId: 'b', resolution: '4K', maxCredits: 10 }));
  assert.equal(dear.status, 'failed');
  assert.match(dear.error, /FLOW_COST_TOO_HIGH/);
  assert.equal(dear.remoteState, 'notStarted');
  assert.deepEqual(f.sent(), []);
  // What the page offers depends on the piece, and that is only known once it is open.
  const missing = await f.done(await f.tasks.submit('flow.upscale', { requestId: 'up-none', ...piece,
    accountId: 'b', mediaId: 'd0000000-0000-4000-8000-000000000000', resolution: '2K' }));
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /UNSUPPORTED_SETTING/);
  assert.equal(missing.remoteState, 'notStarted');
  assert.equal(f.sent().length, 1);
  // Not enough left for a 4K enlargement, and nothing is sent.
  f.balance('b', { credits: 9, tier: 'ultra' });
  writeFileSync(join(f.home, 'balance-b.json'), JSON.stringify({ credits: 9, tier: 'ultra' }));
  const broke = await f.done(await f.tasks.submit('flow.upscale', { requestId: 'up-poor', ...piece,
    accountId: 'b', resolution: '4K' }));
  assert.equal(broke.status, 'failed');
  assert.match(broke.error, /FLOW_CREDITS_EXHAUSTED/);
  assert.equal(f.sent().length, 1);
});

test('the enlargement tool opens and closes with the rest of the pool', async t => {
  const f = fixture(t, []);
  const closed = await f.row('flow.upscale');
  assert.equal(closed.effective, false);
  assert.match(closed.reason, /未开通.*flow-on/);
  assert.deepEqual(await f.cli('flow-on', 'a'), { flow: 'a' });
  assert.ok((await f.listed()).includes('flow.upscale'));
  f.tasks.setEnabled('tool', 'flow.upscale', false);
  assert.ok(!(await f.listed()).includes('flow.upscale'));
  assert.ok((await f.listed()).includes('flow.video'));
});

test('changing a piece is checked before anything is queued', async t => {
  const f = fixture(t);
  const piece = { projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002' };
  const bad = [
    [{ projectId: 'nope' }, /projectId/],
    [{ mediaId: '' }, /mediaId/],
    [{ prompt: '  ' }, /prompt/],
    // The picture size is Flow's to pick when a piece is changed, so neither is accepted.
    [{ resolution: '360p' }, /resolution/],
    [{ aspectRatio: '16:9' }, /aspectRatio/],
    [{ count: 2 }, /count/],
    [{ maxCredits: 0 }, /maxCredits/],
    [{ model: 'veo-3' }, /model/],
    // Veo is priced by the clip, not by the second, so the per-second reckoning a change is
    // turned down by would be wrong for it; and no one has seen it change a piece at all.
    [{ model: 'veo-3.1-lite' }, /model/],
    [{ nonsense: 1 }, /nonsense/],
  ];
  for (const name of ['flow.edit', 'flow.extend']) {
    for (const [fields, words] of bad) {
      await assert.rejects(f.tasks.submit(name, { requestId: 'c-' + Math.random(), ...piece,
        accountId: 'a', prompt: '把杯子改成蓝色', durationSeconds: 3, ...fields }),
      error => words.test(error.message), name + ' ' + JSON.stringify(fields));
    }
    await assert.rejects(f.tasks.submit(name, { requestId: 'c-noaccount-' + name, ...piece, prompt: '猫' }), /accountId/);
  }
  // Only Flow's own lengths: an edit may run to the length of a video, an extension to what the
  // page's own 「延续镜头」 offers.
  for (const [seconds, words] of [[2, /durationSeconds/], [16, /durationSeconds/], [3.5, /durationSeconds/]]) {
    await assert.rejects(f.tasks.submit('flow.edit', { requestId: 'c-edit-' + seconds, ...piece,
      accountId: 'a', prompt: '猫', durationSeconds: seconds }), error => words.test(error.message));
  }
  for (const seconds of [2, 11, 3.5]) {
    await assert.rejects(f.tasks.submit('flow.extend', { requestId: 'c-ext-' + seconds, ...piece,
      accountId: 'a', prompt: '猫', durationSeconds: seconds }), /durationSeconds/);
  }
  assert.deepEqual(f.sent(), []);
});

test('a piece changed or carried on keeps its own number, and the result says what it cost', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 900, tier: 'pro' }, b: { credits: 9000, tier: 'ultra' } });
  const piece = { projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002' };
  const longer = await f.done(await f.tasks.submit('flow.extend', { requestId: 'ext-1', ...piece,
    accountId: 'a', prompt: '纸船继续向右漂走', durationSeconds: 3 }));
  assert.equal(longer.status, 'succeeded');
  assert.equal(longer.accountId, 'a');
  assert.equal(longer.result.creditsQuoted, 9);
  assert.equal(longer.result.creditsCharged, 9);
  assert.equal(longer.result.creditsBefore - longer.result.creditsAfter, 9);
  // Flow gives the piece another version rather than a second piece, so the number is the same.
  assert.equal(longer.result.artifacts[0].mediaId, piece.mediaId);
  assert.equal(longer.result.sourceMediaId, piece.mediaId);
  assert.equal(longer.result.versions, 2);
  assert.equal(f.sent().at(-1).action, 'extend');
  assert.equal(f.sent().at(-1).count, 1);
  assert.equal(f.sent().at(-1).durationSeconds, 3);
  // An extension's length has a default of its own; an edit's is left to the piece.
  const dflt = await f.done(await f.tasks.submit('flow.extend', { requestId: 'ext-2', ...piece,
    accountId: 'b', prompt: '继续' }));
  assert.equal(dflt.status, 'succeeded');
  assert.equal(f.sent().at(-1).durationSeconds, 4);
  const edited = await f.done(await f.tasks.submit('flow.edit', { requestId: 'edit-1', ...piece,
    accountId: 'b', prompt: '把杯子换成深蓝色的' }));
  assert.equal(edited.status, 'succeeded');
  assert.equal(edited.result.artifacts[0].mediaId, piece.mediaId);
  assert.equal(f.sent().at(-1).durationSeconds, undefined);
  assert.equal(f.sent().at(-1).action, 'edit');
});

test('a change that costs too much, needs a tier the account has not got, or outruns the balance, spends nothing', async t => {
  const f = fixture(t, ['a', 'b'], { a: { credits: 900, tier: 'pro' }, b: { credits: 9000, tier: 'ultra' } });
  const piece = { projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002' };
  // Three seconds of a changed piece are reckoned at 9 credits, so a lower cap never sends.
  const dear = await f.done(await f.tasks.submit('flow.extend', { requestId: 'ext-cap', ...piece,
    accountId: 'a', prompt: '继续', durationSeconds: 3, maxCredits: 5 }));
  assert.equal(dear.status, 'failed');
  assert.match(dear.error, /FLOW_COST_TOO_HIGH/);
  assert.equal(dear.remoteState, 'notStarted');
  assert.deepEqual(f.sent(), []);
  // A new piece over ten seconds is an Ultra setting, whoever holds the one it came from. The
  // reading above has already said which plan this account is on, so it never even queues.
  await assert.rejects(f.tasks.submit('flow.edit', { requestId: 'edit-tier', ...piece,
    accountId: 'a', prompt: '改长一点', durationSeconds: 12, maxCredits: 100 }), /FLOW_TIER_REQUIRED/);
  assert.deepEqual(f.sent(), []);
  // Not enough left for even the shortest change.
  writeFileSync(join(f.home, 'balance-b.json'), JSON.stringify({ credits: 4, tier: 'ultra' }));
  f.balance('b', { credits: 4, tier: 'ultra' });
  const broke = await f.done(await f.tasks.submit('flow.extend', { requestId: 'ext-poor', ...piece,
    accountId: 'b', prompt: '继续', durationSeconds: 3 }));
  assert.equal(broke.status, 'failed');
  assert.match(broke.error, /FLOW_CREDITS_EXHAUSTED/);
  assert.deepEqual(f.sent(), []);
});

test('a change the agent read back wrong fails once and is never sent again', async t => {
  const f = fixture(t, ['b'], { b: { credits: 9000, tier: 'ultra' } });
  const piece = { projectId: '00000000-0000-4000-8000-000000000001',
    mediaId: 'd0000000-0000-4000-8000-000000000000' };
  const wrong = await f.done(await f.tasks.submit('flow.edit', { requestId: 'edit-mismatch', ...piece,
    accountId: 'b', prompt: '把杯子换成深蓝色的' }));
  assert.equal(wrong.status, 'failed');
  assert.match(wrong.error, /FLOW_PARAMS_MISMATCH/);
  assert.equal(wrong.remoteState, 'notStarted');
  assert.equal(wrong.result, undefined);
  assert.equal(f.sent().length, 1);
  // Same request number again: the task is the one already there, and nothing is sent twice.
  const again = await f.tasks.submit('flow.edit', { requestId: 'edit-mismatch', ...piece,
    accountId: 'b', prompt: '把杯子换成深蓝色的' });
  assert.equal(again.id, wrong.id);
  assert.equal(f.sent().length, 1);
});

test('the change tools say that the piece keeps its number rather than being copied', async t => {
  // Flow has no "save as": the old version lives only in the editor's history, so a caller who
  // wants to keep the original has to be told to download it first.
  const f = fixture(t);
  const tools = await f.tasks.listTools();
  for (const name of ['flow.edit', 'flow.extend']) {
    const { description } = tools.find(tool => tool.name === name);
    assert.match(description, /在原作品上加一个版本/, name);
    assert.match(description, /要保留原片请先下载/, name);
    assert.doesNotMatch(description, /成品另存一份|不改原作品/, name);
  }
});

test('the two change tools open and close with the rest of the pool', async t => {
  const f = fixture(t, []);
  for (const name of ['flow.edit', 'flow.extend']) {
    const closed = await f.row(name);
    assert.equal(closed.effective, false);
    assert.match(closed.reason, /未开通.*flow-on/);
  }
  assert.deepEqual(await f.cli('flow-on', 'a'), { flow: 'a' });
  assert.ok((await f.listed()).includes('flow.edit'));
  assert.ok((await f.listed()).includes('flow.extend'));
  f.tasks.setEnabled('tool', 'flow.extend', false);
  assert.ok(!(await f.listed()).includes('flow.extend'));
  assert.ok((await f.listed()).includes('flow.edit'));
});
