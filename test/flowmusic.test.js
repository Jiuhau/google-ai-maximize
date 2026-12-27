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
    const how = request.action === 'create'
      ? new RegExp('\\\\b' + request.accountId + '=(\\\\w+)').exec(request.prompt)?.[1]
      : (request.clipId ?? request.conversationId).split('-')[1];
    const save = (name, body) => {
      fs.writeFileSync(path.join(request.stagingDir, name), body);
      return { name, sizeBytes: Buffer.byteLength(body), sha256: crypto.createHash('sha256').update(body).digest('hex') };
    };
    if (request.action === 'stems') {
      if (how === 'MISSING') return error('CLIP_NOT_FOUND', 'notStarted', '没有找到这首歌');
      // Only the splitting form sends; reading one back by conversation never does.
      if (request.clipId) process.stdout.write('{"event": "submitted", "conversationId": "conv-2"}' + '\\n');
      if (how === 'SLOW') return error('SPLIT_TIMEOUT', 'unknown', '对话编号 conv-2');
      if (how === 'LOST') process.exit(1);
      if (how === 'NONE') return error('NO_STEMS', 'completed', '这次拆出来的是 vocals');
      const kinds = request.tracks ?? ['vocals', 'drums', 'bass', 'other'];
      return end({ ok: true, result: { conversationId: 'conv-2', sourceClipId: 'clip-src',
        ...(request.clipId && { sourceTitle: '小曲', sourceDurationSeconds: 19.28 }),
        stems: kinds.map(kind => ({ stemType: kind, clipId: 'stem-' + kind, title: '小曲 - ' + kind,
          durationSeconds: 19.28, file: save('stem-' + kind + '.m4a', 'ftypM4A ' + 'x'.repeat(40)) })),
        ...(request.clipId && { creditsBefore: 100, creditsAfter: 100, creditsSpent: 0 }),
        creditsLeft: 100, lastRefills: { 'daily-free': { at: '2026-12-26T04:19:19Z', credits: 30 } },
        extra: 1 } });
    }
    if (how === 'BROKE') return error('CREDITS_EXHAUSTED', 'notStarted', '只剩 1 个积分');
    if (how === 'EARLY') return error('LOGIN_REQUIRED', 'notStarted', 'x');
    if (how === 'CRASH') process.exit(1);
    // Stops with the balance read and the prompt not yet sent: the stretch held one at a time.
    if (how === 'HOLDSEND') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    // Spaced out on purpose: the reader must not depend on how the worker spells the line.
    if (['create', 'remix', 'extend', 'replace'].includes(request.action)) process.stdout.write('{"event": "submitted", "conversationId": "conv-1"}' + '\\n');
    if (how === 'HOLD') while (!fs.existsSync(path.join(home, 'go-' + request.accountId))) await new Promise(r => setTimeout(r, 15));
    if (how === 'LOST') process.exit(1);
    if (how === 'SLOW') return error('REPLY_TIMEOUT', 'unknown', '歌曲编号 clip-late');
    if (how === 'BUSY') return error('ACCOUNT_BUSY', 'submitted', 'operation=get conversationId conv-1');
    if (how === 'NOSONG') return error('NO_SONG', 'completed', '想先问你几个问题');
    if (how === 'BROKEN') return error('GENERATION_FAILED', 'completed', '生成失败');
    if (how === 'NEW') return error('SOMETHING_NEW', 'completed', 'words of its own');
    if (how === 'LIAR') return error('PAGE_CHANGED', 'notStarted', 'x');
    if (how === 'NOFILE') return end({ ok: true, result: { clipId: 'clip-1', format: 'wav',
      file: { name: 'song.wav', sizeBytes: 9, sha256: 'nope' } } });
    end({ ok: true, result: { clipId: 'clip-1', conversationId: 'conv-1', title: '小曲',
      durationSeconds: 19.36, format: request.format, lyrics: '[Instrumental]',
      ...(request.action === 'remix' && { sourceClipId: request.clipId, tokensBefore: 1200, tokensLeft: 1140, tokensSpent: 60 }),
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
    split: (fields = {}) => tasks.submit('flowmusic.song', { operation: 'stems', requestId: 'r' + ++count, ...fields }),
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
    [{ operation: 'remix', requestId: 'x', clipId: 'c', prompt: '换乐器' }, /accountId/],
    [{ operation: 'remix', requestId: 'x', accountId: 'a', clipId: 'c' }, /prompt/],
    [{ operation: 'remix', requestId: 'x', accountId: 'a', prompt: '换乐器' }, /clipId/],
    [{ operation: 'remix', requestId: 'x', accountId: 'a', clipId: 'c', prompt: '换乐器', model: 'lyria-3.5' }, /lyria-4/],
    [{ operation: 'get', requestId: 'x' }, /必须且只能填一个/],
    [{ operation: 'get', requestId: 'x', clipId: 'c', conversationId: 'v' }, /必须且只能填一个/],
    [{ operation: 'get', requestId: 'x', clipId: 'c', prompt: '歌' }, /prompt/],
    [{ operation: 'get', requestId: 'x', clipId: 'c', tracks: ['vocals'] }, /tracks/],
    [{ operation: 'stems', requestId: 'x' }, /必须且只能填一个/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', conversationId: 'v' }, /必须且只能填一个/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', tracks: [] }, /tracks/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', tracks: ['guitar'] }, /tracks/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', tracks: ['bass', 'bass'] }, /不能重复/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', prompt: '歌' }, /prompt/],
    [{ operation: 'stems', requestId: 'x', clipId: 'c', format: 'wav' }, /format/],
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

test('leaving the format out is the same request as writing the one it defaults to', async t => {
  const f = fixture(t);
  const first = await f.tasks.submit('flowmusic.song', { prompt: 'a=OK 钢琴', requestId: 'same' });
  const again = await f.tasks.submit('flowmusic.song', { prompt: 'a=OK 钢琴', requestId: 'same', format: 'wav' });
  assert.equal(again.id, first.id, '同一个 requestId 不该因为补写默认值就算另一个请求');
  await f.done(first);
  assert.equal(f.requests().length, 1);
});

test('a split gives four tracks, costs nothing, and keeps the song it came from', async t => {
  const f = fixture(t);
  const task = await f.done(await f.split({ clipId: 'clip-OK' }));
  assert.equal(task.status, 'succeeded');
  const { result } = task;
  assert.equal(result.conversationId, 'conv-2');
  assert.equal(result.sourceClipId, 'clip-src');
  assert.equal(result.sourceTitle, '小曲');
  assert.equal(result.sourceDurationSeconds, 19.28);
  assert.equal(result.format, 'm4a');
  assert.equal(result.creditsSpent, 0);
  assert.equal(result.creditsLeft, 100);
  assert.equal(result.extra, undefined, '只回已公布的字段');
  assert.deepEqual(result.stems.map(stem => stem.stemType), ['vocals', 'drums', 'bass', 'other']);
  assert.ok(result.stems.every(stem => stem.durationSeconds === 19.28));
  assert.deepEqual(result.artifacts.map(item => item.filename),
    ['stem-vocals.m4a', 'stem-drums.m4a', 'stem-bass.m4a', 'stem-other.m4a']);
  assert.ok(result.artifacts.every(item => item.mimeType === 'audio/mp4' && existsSync(item.path)));
  const [sent] = f.requests();
  assert.equal(sent.action, 'stems');
  assert.equal(sent.clipId, 'clip-OK');
  assert.equal(sent.tracks, undefined, '不挑就不往下传');
  assert.equal(sent.format, undefined, '音轨只有一种格式，不带 format');
  assert.equal(f.requests().length, 1);
});

test('only the asked-for tracks come back, and reading one back sends nothing', async t => {
  const f = fixture(t);
  const picked = await f.done(await f.split({ clipId: 'clip-OK', tracks: ['bass', 'vocals'] }));
  assert.deepEqual(picked.result.stems.map(stem => stem.stemType), ['bass', 'vocals']);
  assert.deepEqual(picked.result.artifacts.map(item => item.filename), ['stem-bass.m4a', 'stem-vocals.m4a']);

  const back = await f.done(await f.split({ conversationId: 'conv-OK' }));
  assert.equal(back.status, 'succeeded');
  assert.equal(back.result.creditsSpent, undefined, '只读，没有发送前后两次读数');
  assert.equal(back.result.creditsLeft, 100);
  const [, read] = f.requests();
  assert.equal(read.conversationId, 'conv-OK');
  assert.equal(read.clipId, undefined);
  assert.equal(read.model, undefined, '只读的那一路不带模型');
  assert.equal(read.waitSeconds, undefined);
});

test('a split that is left unknown says how to read it back, and never goes out twice', async t => {
  const f = fixture(t);
  const endings = [
    ['clip-MISSING', 'CLIP_NOT_FOUND', 'notStarted'],
    ['clip-NONE', 'NO_STEMS', 'completed'],
    ['clip-SLOW', 'SPLIT_TIMEOUT', 'unknown'],
    ['clip-LOST', 'WORKER_ERROR', 'unknown'],
  ];
  for (const [clipId, code, remoteState] of endings) {
    const task = await f.done(await f.split({ clipId }));
    assert.equal(task.status, 'failed', clipId);
    assert.match(task.error, new RegExp('^' + code), clipId);
    assert.equal(task.remoteState, remoteState, clipId);
  }
  assert.equal(f.requests().length, endings.length, '每条只发一次');
  const timedOut = f.store.list().find(one => one.remoteState === 'unknown' && /SPLIT_TIMEOUT/.test(one.error));
  assert.match(timedOut.error, /对话编号 conv-2/);
  assert.match(timedOut.error, /operation=stems/);
  assert.match(timedOut.error, /不会自动重发/);
});

test('an empty account can still split, because splitting costs nothing', async t => {
  const f = fixture(t, ['a']);
  noteBalance(f.home, 'a', { credits: 1 });
  await assert.rejects(f.sing('a=OK 歌'), /CREDITS_EXHAUSTED/);
  const task = await f.done(await f.split({ clipId: 'clip-OK' }));
  assert.equal(task.status, 'succeeded');
});

test('each ending is reported for what it is, and nothing is ever sent twice', async t => {
  const f = fixture(t);
  const endings = [
    ['a=BROKE', 'failed', 'CREDITS_EXHAUSTED', 'notStarted'],
    ['a=EARLY', 'failed', 'LOGIN_REQUIRED', 'notStarted'],
    ['a=BUSY', 'interrupted', 'ACCOUNT_BUSY', 'submitted'],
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
    if (remoteState === 'submitted') {
      assert.equal(task.progress.conversationId, 'conv-1');
      assert.match(task.error, /operation=get.*请勿重发/);
    }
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
  const sends = () => f.requests().filter(one => one.action === 'create').length;
  await f.until(() => sends() === 1);
  const beside = await f.sing('a=OK 快歌');
  await delay(200);
  assert.equal(sends(), 1, '第一首还没说出已发送，第二首不该同时在读余额');
  f.go('a');
  assert.equal((await f.done(held)).status, 'succeeded');
  assert.equal((await f.done(beside)).status, 'succeeded');
});

test('music edits validate seconds and preserve account, interval and recovery information', async t => {
  const f = fixture(t);
  const base = { accountId: 'a', clipId: 'fake-source', prompt: '器乐', operation: 'replace', requestId: 'fake-edit' };
  const send = changes => f.tasks.submit('flowmusic.song', { ...base, ...changes });
  await assert.rejects(send({ startSeconds: 3, endSeconds: 4 }), /2 秒/);
  await assert.rejects(send({ operation: 'extend', addSeconds: 1.5 }));
  await assert.rejects(send({ operation: 'extend', addSeconds: 8, endSeconds: 8 }));
  await assert.rejects(send({ startSeconds: 3, endSeconds: 7, accountId: undefined }));
  await assert.rejects(send({ startSeconds: 3, endSeconds: 7, model: 'lyria-3.5' }));
  assert.equal(f.requests().length, 0);
  const first = await f.done(await send({ startSeconds: 3, endSeconds: 7 }));
  assert.equal(first.status, 'succeeded');
  const input = { operation: 'extend', addSeconds: 10, requestId: 'fake-extend', clipId: 'fake-SLOW' };
  const second = await f.done(await send(input));
  assert.equal(second.progress.conversationId, 'conv-1');
  assert.equal(second.remoteState, 'unknown');
  assert.equal((await send(input)).id, second.id);
  assert.match(f.requests()[0].prompt, /seconds 3 to 7/);
  assert.match(f.requests()[1].prompt, /10 seconds/);
  assert.deepEqual(f.requests().map(r => [r.action, r.accountId, r.startSeconds, r.endSeconds, r.addSeconds]), [
    ['replace', 'a', 3, 7, undefined], ['extend', 'a', undefined, undefined, 10],
  ]);
});

test('remix uses the chosen account, forwards the source and prompt, and delivers the new song', async t => {
  const f = fixture(t, ['a', 'b']);
  const input = { operation: 'remix', requestId: 'r-remix', accountId: 'b', clipId: 'clip-source',
    prompt: '换成木琴', format: 'm4a', waitSeconds: 90 };
  const task = await f.done(await f.tasks.submit('flowmusic.song', input));
  const [request] = f.requests();
  assert.equal(request.action, 'remix');
  assert.equal(request.accountId, 'b');
  assert.equal(request.clipId, input.clipId);
  // The caller's own words, and then the same closing line a new song gets: without it a loose
  // request can be answered with a question instead of music.
  assert.equal(request.prompt, input.prompt
    + '\n\nGenerate one song now. Do not ask clarifying questions and do not offer options.');
  assert.equal(request.model, 'Lyria 4');
  assert.equal(request.waitSeconds, 90);
  assert.equal(task.result.sourceClipId, input.clipId);
  assert.equal(task.result.tokensSpent, 60);
  assert.equal(task.result.creditsSpent, 5);
  assert.equal(task.result.artifacts[0].filename, 'song.m4a');
});
