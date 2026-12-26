// Offline checks of the Flow Music pool: what it accepts, which account it picks, when it refuses
// before sending, what it makes of each ending, and that it never sends twice. The worker is a
// stand-in process with real pipes; no request leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { balanceOf, byCredits, flowMusicAccounts, noteBalance, setFlowMusicAccounts } from '../src/flowmusic-accounts.js';
import { createFlowMusicTools, songPrompt, songCredits } from '../src/flowmusic.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A stand-in for direct/flowmusic.py. The prompt says per account how it ends, as in "a=OK b=BROKE".
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), home = process.env.GAM_HOME;
    fs.appendFileSync(path.join(home, 'requests.jsonl'), raw);
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message) => end({ ok: false, error: { code, remoteState, message, retryable: false } });
    if (request.action === 'quota') {
      const credits = Number(fs.readFileSync(path.join(home, 'credits-' + request.accountId), 'utf8'));
      return end({ ok: true, result: { credits, tokens: credits * 12, tier: 'plus',
        lastRefills: { 'daily-free': { at: '2026-12-26T04:19:19Z', credits: 30 } } } });
    }
    const how = request.action === 'get' ? (request.clipId ?? request.conversationId).split('-')[1]
      : new RegExp('\\\\b' + request.accountId + '=(\\\\w+)').exec(request.prompt)?.[1];
    const save = (name, body) => {
      fs.writeFileSync(path.join(request.stagingDir, name), body);
      return { name, sizeBytes: Buffer.byteLength(body), sha256: crypto.createHash('sha256').update(body).digest('hex') };
    };
    if (how === 'BROKE') return error('CREDITS_EXHAUSTED', 'notStarted', '只剩 1 个积分');
    if (how === 'EARLY') return error('LOGIN_REQUIRED', 'notStarted', 'x');
    if (how === 'CRASH') process.exit(1);
    // Stops with the balance read and the prompt not yet sent: the stretch held one at a time.
    if (how === 'HOLDSEND') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    // Spaced out on purpose: the reader must not depend on how the worker spells the line.
    if (request.action === 'create') process.stdout.write('{"event": "submitted", "conversationId": "conv-1"}' + '\\n');
    if (how === 'HOLD') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    if (how === 'LOST') process.exit(1);
    if (how === 'SLOW') return error('REPLY_TIMEOUT', 'unknown', '歌曲编号 clip-late');
    if (how === 'NOSONG') return error('NO_SONG', 'completed', '想先问你几个问题');
    if (how === 'BROKEN') return error('GENERATION_FAILED', 'completed', '生成失败');
    if (how === 'NEW') return error('SOMETHING_NEW', 'completed', 'words of its own');
    if (how === 'LIAR') return error('PAGE_CHANGED', 'notStarted', 'x');
    if (how === 'NOFILE') return end({ ok: true, result: { clipId: 'clip-1', format: 'wav',
      file: { name: 'song.wav', sizeBytes: 9, sha256: 'nope' } } });
    end({ ok: true, result: { clipId: 'clip-1', conversationId: 'conv-1', title: '小曲',
      durationSeconds: 19.36, format: request.format, lyrics: '[Instrumental]',
      creditsBefore: 100, creditsAfter: 95, creditsSpent: 5, creditsLeft: 95,
      lastRefills: { 'daily-free': { at: '2026-12-26T04:19:19Z', credits: 30 } },
      file: save('song.' + request.format, 'RIFF' + 'x'.repeat(60)), extra: 1 } });
  });
`;

function fixture(t, ids = ['a'], { spawnProcess } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-flowmusic-'));
  const account = (id, enabled = true) => ({ id, transport: 'gemini-webapi', identity: id.charCodeAt(0).toString(16).repeat(32),
    enabled, verified: {}, acceptance: {} });
  const chatting = account('a');
  chatting.verified = { 'gemini.chat': ['new'] };
  chatting.acceptance['gemini.chat.new'] = { binding: acceptanceBinding(chatting, 'gemini.chat', 'new'), record: 'offline',
    confirmedAt: new Date().toISOString() };
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [chatting, account('b'), account('off', false)] }));
  setFlowMusicAccounts(home, ids);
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
  const tools = createFlowMusicTools(home, access, { spawnProcess: spawnProcess
    ?? ((python, args, options) => spawn(process.execPath, ['-e', script], options)) });
  const store = createStore(join(home, 'tasks.sqlite'), [...access.tools, ...tools]);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const requests = () => existsSync(join(home, 'requests.jsonl'))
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
    home, tasks, store, access, tools, requests, until,
    credits: (id, value) => writeFileSync(join(home, 'credits-' + id), String(value)),
    go: id => writeFileSync(join(home, 'go-' + id), ''),
    sing: (prompt, fields = {}) => tasks.submit('flowmusic.song', { prompt, requestId: 'r' + ++count, ...fields }),
    done: ({ id }) => until(() => !['queued', 'running'].includes(tasks.getTask(id).status) && tasks.getTask(id)),
    row: async () => (await tasks.describe()).tools.find(tool => tool.id === 'flowmusic.song'),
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
  assert.match(closed.reason, /未开通.*flowmusic-on/);
  assert.ok(!(await f.listed()).includes('flowmusic.song'));
  await assert.rejects(f.sing('一首歌'), /未开通/);

  assert.deepEqual(await f.cli('flowmusic-on', 'a'), { flowmusic: 'a' });
  assert.deepEqual(flowMusicAccounts(f.home), ['a']);
  assert.equal((await f.row()).effective, true);
  assert.ok((await f.listed()).includes('flowmusic.song'));

  // An account that is not a dedicated direct account cannot carry the pool.
  assert.equal(await f.cli('flowmusic-on', 'off'), 1);
  assert.deepEqual(flowMusicAccounts(f.home), ['a']);

  f.tasks.setEnabled('tool', 'flowmusic.song', false);
  assert.ok(!(await f.listed()).includes('flowmusic.song'));
  f.tasks.setEnabled('tool', 'flowmusic.song', true);
  f.tasks.setEnabled('pool', 'flowmusic', false);
  assert.ok(!(await f.listed()).includes('flowmusic.song'));
  f.tasks.setEnabled('pool', 'flowmusic', true);

  assert.deepEqual(await f.cli('flowmusic-off'), { flowmusic: null });
  assert.deepEqual(flowMusicAccounts(f.home), []);
  assert.equal((await f.row()).effective, false);
});

test('what the caller may ask for is checked before anything is sent', async t => {
  const f = fixture(t);
  const bad = [
    [{ requestId: 'x' }, /prompt/],
    [{ prompt: '  ', requestId: 'x' }, /不能为空白/],
    [{ prompt: '歌', requestId: 'x', model: 'lyria-9' }, /model/],
    [{ prompt: '歌', requestId: 'x', format: 'flac' }, /format/],
    [{ prompt: '歌', requestId: 'x', waitSeconds: 10 }, /waitSeconds/],
    [{ prompt: '歌', requestId: 'x', lyrics: '啦啦', instrumental: true }, /纯音乐不能同时给歌词/],
    [{ operation: 'get', requestId: 'x' }, /必须且只能填一个/],
    [{ operation: 'get', requestId: 'x', clipId: 'c', conversationId: 'v' }, /必须且只能填一个/],
    [{ operation: 'get', requestId: 'x', clipId: 'c', prompt: '歌' }, /prompt/],
    [{ prompt: '歌', requestId: 'x', accountId: 'nope' }, /只开通了账号 a/],
  ];
  for (const [input, message] of bad) {
    await assert.rejects(f.tasks.submit('flowmusic.song', input), message, JSON.stringify(input));
  }
  assert.deepEqual(f.requests(), []);
  assert.equal(f.store.list().length, 0);
});

test('the prompt carries the caller words first, then what Flow Music has no form for', () => {
  assert.equal(songPrompt({ prompt: ' 安静的钢琴 ' }),
    '安静的钢琴\n\nGenerate one song now. Do not ask clarifying questions and do not offer options.');
  const full = songPrompt({ prompt: '城市流行', title: '夜色', lyrics: '第一句\n第二句' });
  assert.match(full, /^城市流行\n\nTitle: 夜色\n\nUse these lyrics:\n第一句\n第二句\n\nGenerate one song now\./);
  assert.match(songPrompt({ prompt: '钢琴', instrumental: true }), /Instrumental only: no vocals and no lyrics\./);
});

test('a song comes back with its file, what it cost and how much is left', async t => {
  const f = fixture(t);
  const task = await f.done(await f.sing('a=OK 安静的钢琴', { instrumental: true }));
  assert.equal(task.status, 'succeeded');
  const { result } = task;
  assert.equal(result.clipId, 'clip-1');
  assert.equal(result.conversationId, 'conv-1');
  assert.equal(result.durationSeconds, 19.36);
  assert.equal(result.creditsSpent, 5);
  assert.equal(result.creditsLeft, 95);
  assert.equal(result.accountId, 'a');
  assert.equal(result.extra, undefined, '只回已公布的字段');
  assert.deepEqual(result.artifacts.map(item => item.filename), ['song.wav']);
  assert.equal(result.artifacts[0].mimeType, 'audio/wav');
  assert.ok(existsSync(result.artifacts[0].path));
  // The balance it read is kept, so the next choice of account is not a guess.
  assert.equal(balanceOf(f.home, 'a').credits, 95);
  // What actually went to the worker: the caller's words, the page's model name, one send.
  const [sent] = f.requests();
  assert.equal(sent.action, 'create');
  assert.equal(sent.model, 'Lyria 4');
  assert.equal(sent.format, 'wav');
  assert.match(sent.prompt, /^a=OK 安静的钢琴/);
  assert.match(sent.prompt, /Instrumental only/);
  assert.equal(f.requests().length, 1);
});

test('the other model and format reach the worker as the site names them', async t => {
  const f = fixture(t);
  await f.done(await f.sing('a=OK 爵士', { model: 'lyria-3.5', format: 'm4a' }));
  const [sent] = f.requests();
  assert.equal(sent.model, 'Lyria 3.5');
  assert.equal(sent.format, 'm4a');
});

test('each ending is reported for what it is, and nothing is ever sent twice', async t => {
  const f = fixture(t);
  const endings = [
    ['a=BROKE', 'failed', 'CREDITS_EXHAUSTED', 'notStarted'],
    ['a=EARLY', 'failed', 'LOGIN_REQUIRED', 'notStarted'],
    ['a=NOSONG', 'failed', 'NO_SONG', 'completed'],
    ['a=BROKEN', 'failed', 'GENERATION_FAILED', 'completed'],
    ['a=SLOW', 'failed', 'REPLY_TIMEOUT', 'unknown'],
    ['a=NOFILE', 'failed', 'DOWNLOAD_FAILED', 'completed'],
    ['a=CRASH', 'failed', 'WORKER_ERROR', 'notStarted'],
    // Gone after it said it had sent: that can only be unknown.
    ['a=LOST', 'failed', 'WORKER_ERROR', 'unknown'],
    // A worker that says "not sent" after the sending mark is not believed.
    ['a=LIAR', 'failed', 'PAGE_CHANGED', 'unknown'],
    // A code nobody listed is passed on as it is.
    ['a=NEW', 'failed', 'SOMETHING_NEW', 'completed'],
  ];
  for (const [prompt, status, code, remoteState] of endings) {
    const task = await f.done(await f.sing(prompt));
    assert.equal(task.status, status, prompt);
    assert.match(task.error, new RegExp('^' + code), prompt);
    assert.equal(task.remoteState, remoteState, prompt);
  }
  // One request each, no second try for any of them.
  assert.equal(f.requests().length, endings.length);
  // The one left unknown says how to read it back, and never that it was not sent.
  const unknown = f.store.list().filter(task => task.remoteState === 'unknown');
  assert.equal(unknown.length, 3);
  for (const task of unknown) assert.match(task.error, /operation=get|取回/);
});

test('a request that was sent keeps the conversation it belongs to', async t => {
  const f = fixture(t);
  const task = await f.sing('a=HOLD 慢歌');
  await f.until(() => f.tasks.getTask(task.id).progress?.conversationId);
  assert.deepEqual({ ...f.tasks.getTask(task.id).progress, submittedAt: undefined },
    { conversationId: 'conv-1', sentTo: 'a', submittedAt: undefined });
  f.go('a');
  assert.equal((await f.done(task)).status, 'succeeded');
});

test('get only reads: no prompt goes out, and it takes either kind of number', async t => {
  const f = fixture(t);
  const byClip = await f.done(await f.tasks.submit('flowmusic.song',
    { operation: 'get', clipId: 'clip-OK', requestId: 'g1' }));
  assert.equal(byClip.status, 'succeeded');
  assert.equal(byClip.result.clipId, 'clip-1');
  const byConversation = await f.done(await f.tasks.submit('flowmusic.song',
    { operation: 'get', conversationId: 'conv-OK', requestId: 'g2', format: 'm4a' }));
  assert.equal(byConversation.status, 'succeeded');
  const asked = f.requests();
  assert.deepEqual(asked.map(item => item.action), ['get', 'get']);
  assert.deepEqual(asked.map(item => item.prompt), [undefined, undefined]);
  assert.deepEqual(asked.map(item => item.clipId ?? item.conversationId), ['clip-OK', 'conv-OK']);
});

test('the account with the most credits goes first, and none with enough refuses before sending', async t => {
  const f = fixture(t, ['a', 'b']);
  // Never read: it is tried, so that it gets read.
  assert.deepEqual(byCredits(f.home, ['a', 'b']), ['a', 'b']);
  noteBalance(f.home, 'a', { credits: 40 });
  noteBalance(f.home, 'b', { credits: 900 });
  assert.deepEqual(byCredits(f.home, ['a', 'b']), ['b', 'a']);
  assert.equal((await f.done(await f.sing('b=OK 歌'))).result.accountId, 'b');

  // Only one of them has enough left: that is the one it goes to.
  noteBalance(f.home, 'b', { credits: songCredits - 1 });
  noteBalance(f.home, 'a', { credits: 40 });
  assert.equal((await f.done(await f.sing('a=OK 歌'))).result.accountId, 'a');

  // Neither has: refused before anything is sent, and the numbers are in the message.
  const before = f.requests().length;
  noteBalance(f.home, 'a', { credits: 1 });
  noteBalance(f.home, 'b', { credits: 0 });
  await assert.rejects(f.sing('歌'), /CREDITS_EXHAUSTED[\s\S]*a 还剩 1 个积分[\s\S]*b 还剩 0 个积分/);
  assert.equal(f.requests().length, before, '没有发送');
  // A caller who names the account is still tried: Flow Music has the last word.
  assert.equal((await f.done(await f.sing('a=OK 歌', { accountId: 'a' }))).result.accountId, 'a');
  // So is a read, which costs nothing.
  assert.equal((await f.done(await f.tasks.submit('flowmusic.song',
    { operation: 'get', clipId: 'clip-OK', requestId: 'g9' }))).status, 'succeeded');
});

test('an old reading does not refuse on its own, and switching accounts forgets what was read', async t => {
  const f = fixture(t, ['a']);
  noteBalance(f.home, 'a', { credits: 0 });
  // Older than ten minutes: the worker reads the balance itself before it sends.
  const notes = join(f.home, 'flowmusic-notes.json');
  const saved = JSON.parse(readFileSync(notes, 'utf8'));
  saved.accounts.a.at = new Date(Date.now() - 60 * 60_000).toISOString();
  writeFileSync(notes, JSON.stringify(saved));
  assert.equal((await f.done(await f.sing('a=OK 歌'))).status, 'succeeded');

  noteBalance(f.home, 'a', { credits: 7 });
  await f.cli('flowmusic-on', 'a');
  assert.equal(balanceOf(f.home, 'a'), undefined, '换过账号清单后，旧的余额不再作数');
});

test('the allowance listing gives real numbers, read from Flow Music', async t => {
  const f = fixture(t, ['a', 'b']);
  const [tool] = f.tools;
  f.credits('a', 10520);
  f.credits('b', 30525);
  await tool.poolQuota();
  assert.deepEqual(tool.poolAccounts().map(row => [row.id, row.credits, row.tier]),
    [['a', 10520, 'plus'], ['b', 30525, 'plus']]);
  assert.deepEqual(tool.poolAccounts()[0].lastRefills, { 'daily-free': { at: '2026-12-26T04:19:19Z', credits: 30 } });
  assert.match(tool.poolAccounts()[0].observedAt, /^\d{4}-\d{2}-\d{2} /);
  // Read again at once: the figure is still current, so the worker is not run a second time.
  const asked = f.requests().length;
  await tool.poolQuota();
  assert.equal(f.requests().length, asked);
  // An account never read says so rather than showing a made-up number.
  const other = fixture(t, ['a']);
  assert.deepEqual(other.tools[0].poolAccounts(), [{ id: 'a', enabled: true, note: '还没有读过这个账号的积分' }]);
});

test('Flow Music never waits for the Google account, and never holds it up', async t => {
  const f = fixture(t, ['a']);
  const [tool] = f.tools;
  assert.equal(tool.concurrent({}), true);
  const held = await f.sing('a=HOLD 慢歌');
  await f.until(() => f.tasks.getTask(held.id).status === 'running');
  // A second one on the same account starts while the first is still going.
  const beside = await f.sing('a=OK 快歌');
  assert.equal((await f.done(beside)).status, 'succeeded');
  assert.equal(f.tasks.getTask(held.id).status, 'running');
  f.go('a');
  assert.equal((await f.done(held)).status, 'succeeded');
});

test('two songs on one account do not read the same credits and both send', async t => {
  const f = fixture(t, ['a']);
  // The worker reads the balance and sends in one breath. This one stops before it says it has
  // sent, so a second request on the same account must wait rather than read the same number.
  const held = await f.sing('a=HOLDSEND 慢歌');
  await f.until(() => f.tasks.getTask(held.id).status === 'running');
  const beside = await f.sing('a=OK 快歌');
  await delay(80);
  assert.equal(f.requests().filter(one => one.action === 'create').length, 1,
    '第一首还没说出已发送，第二首不该同时在读余额');
  f.go('a');
  assert.equal((await f.done(held)).status, 'succeeded');
  assert.equal((await f.done(beside)).status, 'succeeded');
});
