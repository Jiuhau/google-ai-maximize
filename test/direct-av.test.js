import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding, accountReader, assess } from '../src/gemini/access/accounts.js';
import { importAsset } from '../src/gemini/assets.js';
import { nativeResult } from '../src/gemini/access/native.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { followMedia } from '../src/gemini/access/media-follow.js';
import { conversations } from '../src/gemini/access/conversations.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { inspectMp3 } from '../src/gemini/features/media-bytes.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const video = 'gemini.video';
const music = 'gemini.music';
const identity = 'b'.repeat(64);
const second = 'c'.repeat(64);
const cid = 'c_media';

const integer = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([integer(body.length + 8), Buffer.from(type), body]);
};
function mp4() {
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(1280 * 65536, 76); tkhd.writeUInt32BE(720 * 65536, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(1000, 12); mdhd.writeUInt32BE(8000, 16);
  const table = box('stbl', ...['stsd', 'stts', 'stsc', 'stco'].map(type => box(type, integer(0), integer(1))),
    box('stsz', integer(0), integer(0), integer(1)));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.from([1])),
    box('moov', box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd),
      box('hdlr', Buffer.alloc(8), Buffer.from('vide')), box('minf', table))))]);
}
// PNGs that differ in one byte, enough for the import check.
const picture = shade => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108020000', 'hex'),
  Buffer.from([shade]), Buffer.from('0000000049454e44ae426082', 'hex')]);
// 128 kbit/s, 44.1 kHz frames of 417 bytes, behind a small ID3v2 tag.
function mp3(frames = 100) {
  const one = Buffer.alloc(417);
  one.set([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10]), Buffer.alloc(10),
    ...Array(frames).fill(one)]);
}

// A worker with real pipes. The test owns `remote.json`; the worker only appends to its log.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME, logFile = path.join(home, 'log.jsonl');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\\n').map(JSON.parse) : [];
    const op = request.action === 'probe' ? 'probe' : request.input.operation === 'read' ? 'read' : 'submit';
    const files = (request.input?.files ?? []).map(name => fs.readFileSync(path.join(request.stagingDir, name), 'base64'));
    fs.appendFileSync(logFile, JSON.stringify({ op, accountId: request.accountId, input: request.input, files }) + '\\n');
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    if (op === 'probe') {
      const now = Date.now();
      return emit({ identity: request.accountId === 'beta' ? '${second}' : '${identity}', authenticated: true, model: 'Auto',
        ...(remote.models && { models: remote.models[request.accountId] }),
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.music': ['song', 'instrumental', 'get'],
          'gemini.video': ['generate', 'get'] },
        windows: [{ kind: '5h', remainingPercent: remote.quota }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: remote.billing ?? true, checkedAt: now, expiresAt: now + 10000 });
    }
    if (op === 'submit') {
      if (remote.crash) process.exit(1);
      const count = log.filter(row => row.op === 'submit').length;
      const id = count ? '${cid}_' + count : '${cid}';
      fs.writeFileSync(path.join(home, id), request.input.operation);
      return emit({ externalConversationId: id, state: 'submitted' });
    }
    const id = request.input.externalConversationId;
    const base = { externalConversationId: id, turnId: 'rc_1', kind: fs.readFileSync(path.join(home, id), 'utf8') };
    const reads = log.filter(row => row.op === 'read').length;
    if (reads < (remote.busy ?? 0)) {
      return process.stdout.write(JSON.stringify({ ok: false,
        error: { code: 'ACCOUNT_BUSY', remoteState: 'notStarted', retryable: false } }) + '\\n');
    }
    // A reply that is over before its file shows up.
    if (reads < (remote.early ?? 0)) return emit({ ...base, state: 'failed', notice: '说明 early' });
    if (remote.state !== 'completed' || reads < (remote.after ?? 0)) {
      const state = remote.state === 'completed' ? 'generating' : remote.state;
      return emit({ ...base, state, notice: '说明 ' + state });
    }
    const bytes = Buffer.from(remote.bytes, 'base64');
    const name = request.action === 'video' ? 'media.mp4' : 'media.mp3';
    fs.writeFileSync(path.join(request.stagingDir, name), bytes);
    emit({ ...base, state: 'completed',
      files: [{ name, sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] });
  });
`;

function fixture(t, remote = {}, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-av-'));
  const file = join(home, 'remote.json');
  const control = { quota: 50, state: 'completed', bytes: mp4().toString('base64'), ...remote };
  const update = fields => {
    writeFileSync(file + '.new', JSON.stringify(Object.assign(control, fields)));
    renameSync(file + '.new', file);
  };
  update({});
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const accounts = [['alpha', identity], ...(remote.models?.beta ? [['beta', second]] : [])].map(([id, of]) =>
    ({ id, transport: 'gemini-webapi', identity: of, enabled: true, verified: {}, acceptance: {} }));
  const [account] = accounts;
  for (const account of accounts) {
    account.verified = { [video]: ['generate', 'get'], [music]: ['song', 'instrumental', 'get'] };
    for (const [name, ops] of Object.entries(account.verified)) {
      for (const op of ops) account.acceptance[name + '.' + op] = {
        binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
    }
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const open = [];
  function boot() {
    const direct = createDirectProvider(home, {
      spawnProcess: (python, args, spawnOptions) => spawn(process.execPath, ['-e', script], spawnOptions) });
    const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
      { loadDirect: async () => direct, mediaPollMs: 20, ...options });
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
  const leftovers = () => existsSync(join(home, 'direct', 'staging')) ? readdirSync(join(home, 'direct', 'staging')) : [];
  return { home, account, boot, log, update, leftovers, sends: () => log().filter(r => r.op === 'submit') };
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

describe('direct music and video', { concurrency: 3 }, () => {
test('video is submitted once, waited for, saved and read back by ID', async t => {
  const f = fixture(t, { after: 2 });
  const { tasks } = f.boot();
  const input = { operation: 'generate', prompt: '海浪拍打礁石', requestId: 'v-1' };
  const submitted = await tasks.submit(video, input);
  const { status, result, progress } = await settled(tasks, submitted.id);
  assert.equal(status, 'succeeded');
  assert.equal(progress, undefined);
  assert.equal(result.mediaState, 'completed');
  assert.equal(result.externalConversationId, cid);
  assert.ok(result.videoId);
  assert.deepEqual([result.width, result.height, result.durationMs, result.hasAudio], [1280, 720, 8000, false]);
  const [artifact] = result.artifacts;
  assert.equal(artifact.mimeType, 'video/mp4');
  assert.deepEqual(readFileSync(artifact.path), mp4());
  assert.deepEqual(f.leftovers(), []);
  assert.equal(f.sends().length, 1);
  assert.equal(f.sends()[0].input.aspectRatio, '16:9');
  assert.equal(f.sends()[0].input.prompt, '海浪拍打礁石');
  assert.equal((await tasks.submit(video, input)).id, submitted.id);

  const read = await run(tasks, video, { operation: 'get', videoId: result.videoId });
  assert.equal(read.result.videoId, result.videoId);
  assert.deepEqual(readFileSync(read.result.artifacts[0].path), mp4());
  assert.equal(f.sends().length, 1);
  await assert.rejects(tasks.submit(music, { operation: 'get', musicId: result.videoId }));
});

test('music delivers MP3 with its kind, and refuses options it cannot express', async t => {
  const f = fixture(t, { bytes: mp3().toString('base64') });
  const { tasks } = f.boot();
  for (const operation of ['instrumental', 'song']) {
    const { result, error } = await run(tasks, music, { operation, prompt: '轻松钢琴', requestId: operation });
    assert.equal(error, undefined);
    assert.equal(result.mediaState, 'completed');
    assert.equal(result.musicType, operation);
    assert.equal(result.durationMs, 2612);
    assert.equal(result.artifacts[0].mimeType, 'audio/mpeg');
    assert.ok(result.musicId);
  }
  const wished = await run(tasks, music, { operation: 'song', prompt: 'x', genre: 'jazz', language: 'ja', requestId: 'wish' });
  assert.equal(wished.error, undefined);
  assert.equal(f.sends()[2].input.prompt, 'x\n音乐风格：jazz。\n歌词使用语言：ja。');
  // Not in the published schema, so admission refuses these; with a probe pending the adapter does.
  for (const [name, input] of [[music, { operation: 'song', prompt: 'x', lyrics: 'la' }],
    [music, { operation: 'instrumental', prompt: 'x', durationSeconds: 30 }],
    [music, { operation: 'instrumental', prompt: 'x', length: 'long' }],
    [video, { operation: 'generate', prompt: 'x', durationSeconds: 12 }],
    [video, { operation: 'generate', prompt: 'x', imageRefs: ['never-imported'] }],
    [video, { operation: 'generate', prompt: 'x', aspectRatio: '1:1' }],
    [video, { operation: 'generate', prompt: 'x', resolution: '1080p' }]]) {
    await run(tasks, name, { ...input, requestId: JSON.stringify(input) })
      .then(task => assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted']), () => {});
  }
  assert.equal(f.sends().length, 3);
  // Operations without a direct implementation are not offered at all.
  const offered = (await f.boot().access.describe()).tools.find(tool => tool.id === video);
  assert.ok(!offered.operations.includes('edit') && !offered.operations.includes('gif'));
});

test('fifteen seconds only go to an account that is offered them, and are refused unsent without one', async t => {
  const pro = ['gemini-helium', 'gemini-neon'], ultra = [...pro, 'gemini-carbon'];
  const film = { operation: 'generate', prompt: 'x' };
  // Alpha comes first and has as much quota.
  const f = fixture(t, { models: { alpha: pro, beta: ultra } });
  const { tasks } = f.boot();
  assert.equal((await run(tasks, video, { ...film, requestId: 'long', durationSeconds: 15 })).accountId, 'beta');
  assert.equal(f.sends()[0].accountId, 'beta');
  await assert.rejects(run(tasks, video, { ...film, requestId: 'named', durationSeconds: 15, accountId: 'alpha' }),
    /UNSUPPORTED_SETTING: 15 秒视频只有 Ultra 账号能做[\s\S]*没有发送/);
  assert.equal(f.sends().length, 1);
  assert.equal((await run(tasks, video, { ...film, requestId: 'ten', durationSeconds: 10, accountId: 'alpha' })).status, 'succeeded');

  f.update({ models: { alpha: pro, beta: pro } });
  await assert.rejects(run(f.boot().tasks, video, { ...film, requestId: 'none', durationSeconds: 15 }), /UNSUPPORTED_SETTING/);
  assert.equal(f.sends().length, 2);
});

test('video length, reference pictures and music length reach the worker', async t => {
  const f = fixture(t, { models: { alpha: ['gemini-carbon'] } });
  const { tasks } = f.boot();
  const source = mkdtempSync(join(tmpdir(), 'gam-av-source-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const pictures = [picture(1), picture(2)];
  const refs = [];
  for (const [index, bytes] of pictures.entries()) {
    writeFileSync(join(source, index + '.png'), bytes);
    refs.push((await importAsset(f.home, 'alpha', join(source, index + '.png'))).ref);
  }
  writeFileSync(join(source, 'notes.txt'), '参考');
  const notes = (await importAsset(f.home, 'alpha', join(source, 'notes.txt'))).ref;

  const film = await run(tasks, video, { operation: 'generate', prompt: '推近', requestId: 'film', durationSeconds: 15, imageRefs: refs });
  // The film that came back is 8 seconds long. It is delivered with its own length.
  assert.deepEqual([film.status, film.result?.durationMs], ['succeeded', 8000], film.error);
  assert.deepEqual(f.sends()[0].input, { operation: 'generate', requestId: 'film', prompt: '推近', model: 'Auto',
    aspectRatio: '16:9', durationSeconds: 15, files: ['input-1.png', 'input-2.png'] });
  assert.deepEqual(f.sends()[0].files, pictures.map(bytes => bytes.toString('base64')));
  assert.deepEqual(f.leftovers(), []);

  await run(tasks, video, { operation: 'generate', prompt: '推近', requestId: 'text', imageRefs: [notes] })
    .then(task => assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted']), () => {});
  assert.equal(f.sends().length, 1);

  f.update({ bytes: mp3().toString('base64') });
  const song = await run(tasks, music, { operation: 'song', prompt: '秋天', genre: 'jazz', length: 'short', requestId: 'song' });
  assert.equal(song.status, 'succeeded', song.error);
  assert.deepEqual(f.sends()[1].input, { operation: 'song', requestId: 'song', prompt: '秋天\n音乐风格：jazz。', model: 'Auto', length: 'short' });
  await run(tasks, music, { operation: 'song', prompt: '秋天', requestId: 'plain' });
  assert.deepEqual(f.sends()[2].input, { operation: 'song', requestId: 'plain', prompt: '秋天', model: 'Auto' });
});

test('a film found again by its request is delivered whatever its length', () => {
  const result = { mediaState: 'completed', externalConversationId: cid, durationMs: 14960, width: 1280, height: 720, hasAudio: true };
  const input = { operation: 'generate', prompt: 'x', durationSeconds: 15 };
  assert.equal(nativeResult(video, input, result, [{ mimeType: 'video/mp4' }], []).durationMs, 14960);
});

test('a restarted service reads the video back instead of resending it', async t => {
  const f = fixture(t, { state: 'generating' });
  const first = f.boot();
  const input = { operation: 'generate', prompt: 'x', aspectRatio: '9:16', requestId: 'v-2' };
  const { id } = await first.tasks.submit(video, input);
  const waiting = await until(() => first.tasks.getTask(id).progress && first.tasks.getTask(id), 'No progress');
  assert.equal(waiting.status, 'running');
  assert.ok(waiting.progress.videoId);
  assert.equal(waiting.progress.externalConversationId, cid);
  await first.close();
  f.update({ state: 'completed' });
  const second = f.boot();
  assert.equal(second.tasks.getTask(id).status, 'interrupted');
  assert.equal((await second.tasks.submit(video, input)).id, id);
  const read = await run(second.tasks, video, { operation: 'get', videoId: waiting.progress.videoId });
  assert.equal(read.result.mediaState, 'completed');
  assert.equal(f.sends().length, 1);
});

test('a restarted service goes on reading the unfinished video by itself, until the original deadline', async t => {
  const f = fixture(t, { state: 'generating' });
  const first = f.boot();
  const input = { operation: 'generate', prompt: 'x', aspectRatio: '9:16', requestId: 'v-3' };
  const { id } = await first.tasks.submit(video, input);
  const { progress } = await until(() => first.tasks.getTask(id).progress?.videoId && first.tasks.getTask(id), 'No progress');
  await first.close();

  // Past the wait and the window after it, nothing is taken up again.
  const late = f.boot();
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 3 * 60 * 60_000);
  late.tasks.watchPending({ everyMs: 1e9 });
  assert.deepEqual(late.tasks.lostReplies(), []);
  assert.equal(late.tasks.getTask(id).recovery, undefined);
  t.mock.restoreAll();
  await late.close();

  const second = f.boot();
  second.tasks.watchPending({ everyMs: 1e9 });
  const waiting = second.tasks.getTask(id);
  assert.deepEqual([waiting.status, waiting.remoteState, waiting.recovery.state], ['interrupted', 'unknown', 'fetching']);
  // The deadline is the end of the wait it was cut off from, not counted anew from the restart.
  const [row] = second.tasks.lostReplies();
  const end = Date.parse(progress.checkedAt) - progress.elapsedSeconds * 1000 + 10 * 60_000;
  assert.equal(Date.parse(row.openedAt), end);
  assert.equal((await second.tasks.checkPending(id)).outcome, 'pending');

  f.update({ state: 'completed' });
  assert.equal((await second.tasks.checkPending(id)).outcome, 'done');
  const done = second.tasks.getTask(id);
  assert.deepEqual([done.status, done.result.mediaState, done.result.videoId, done.recovery],
    ['succeeded', 'completed', progress.videoId, undefined]);
  assert.equal(done.result.artifacts.length, 1);
  assert.deepEqual(second.tasks.lostReplies(), []);
  assert.equal(f.sends().length, 1);
});

test('a wait that ends without a file goes on being read in the background, without a restart', async t => {
  for (const [name, operation, key] of [[music, 'song', 'musicId'], [video, 'generate', 'videoId']]) {
    for (const end of ['completed', 'failed']) {
      const f = fixture(t, { state: 'generating' }, { mediaWaitMs: 100 });
      const { tasks } = f.boot();
      const task = await run(tasks, name, { operation, prompt: 'x', requestId: 'r' });
      assert.deepEqual([task.status, task.remoteState, task.recovery?.state], ['interrupted', 'unknown', 'fetching']);
      // The window after the wait is counted from where the wait ended.
      const [row] = tasks.lostReplies();
      assert.ok(Math.abs(Date.parse(row.openedAt) - Date.parse(task.updatedAt)) < 5000);
      assert.equal((await tasks.checkPending(task.id)).outcome, 'pending');

      f.update({ state: end, bytes: (name === video ? mp4() : mp3()).toString('base64') });
      // A failure is believed the second time it is read.
      if (end === 'failed') assert.equal((await tasks.checkPending(task.id)).outcome, 'pending');
      assert.equal((await tasks.checkPending(task.id)).outcome, end === 'completed' ? 'done' : 'failed');
      const done = tasks.getTask(task.id);
      assert.deepEqual([done.status, done.recovery], [end === 'completed' ? 'succeeded' : 'failed', undefined]);
      if (end === 'completed') {
        assert.deepEqual([done.result[key], done.result.artifacts.length], [task.progress[key], 1]);
      } else assert.match(done.error, /^Gemini 没能生成这/);
      assert.deepEqual(tasks.lostReplies(), []);
      assert.equal(f.sends().length, 1);
    }
  }
});

test('a task the caller cancelled is never fetched again, not even after a restart', async t => {
  const f = fixture(t, { state: 'generating' });
  const first = f.boot();
  const input = { operation: 'generate', prompt: 'x', requestId: 'c-1' };
  const { id } = await first.tasks.submit(video, input);
  await until(() => first.tasks.getTask(id).progress?.videoId, 'No progress');
  const cancelled = first.tasks.cancel(id);
  assert.ok(cancelled.cancelledAt && cancelled.progress.videoId);
  await first.close();

  f.update({ state: 'completed' });
  const second = f.boot();
  second.tasks.watchPending({ everyMs: 1e9 });
  assert.deepEqual(second.tasks.lostReplies(), []);
  assert.equal((await second.tasks.checkPending(id)).outcome, 'gone');
  assert.deepEqual(second.tasks.getTask(id), cancelled);
  // A cancel while the reply was still arriving leaves a record of it: dropped, never read.
  const history = conversations(f.home);
  history.awaitReply('alpha', id, cid);
  assert.equal(second.tasks.getTask(id).recovery, undefined);
  const reads = f.log().filter(r => r.op === 'read').length;
  assert.equal((await second.tasks.checkPending(id)).outcome, 'gone');
  assert.deepEqual([second.tasks.lostReplies(), second.tasks.getTask(id)], [[], cancelled]);
  assert.equal(f.log().filter(r => r.op === 'read').length, reads);
  history.close();
  await second.close();

  // The same for a record cancelled before the time of the cancel was stored.
  const { cancelledAt, ...old } = cancelled;
  const store = createStore(join(f.home, 'tasks.sqlite'), []);
  store.save(old);
  store.close();
  const third = f.boot();
  third.tasks.watchPending({ everyMs: 1e9 });
  assert.deepEqual(third.tasks.lostReplies(), []);
  assert.deepEqual(third.tasks.getTask(id), old);
  assert.equal(f.sends().length, 1);
});

test('other tasks holding the account do not end the wait', async t => {
  const f = fixture(t, { busy: 14 });
  const { tasks } = f.boot();
  const { result } = await run(tasks, video, { operation: 'generate', prompt: 'x', requestId: 'busy' });
  assert.equal(result.mediaState, 'completed');
  assert.equal(f.sends().length, 1);
});

test('a wait that ends without an answer is interrupted, never a success, and can be read back', async t => {
  for (const [name, operation, key] of [[music, 'song', 'musicId'], [video, 'generate', 'videoId']]) {
    for (const [remote, options, state, notice] of [
      [{ state: 'generating' }, { mediaWaitMs: 400 }, 'generating',
        '仍在生成。（Gemini 回复：说明 generating） 稍后用 ' + key + ' 执行 get 回读，不要重发。'],
      [{ state: 'downloadFailed' }, {}, 'downloadFailed', '说明 downloadFailed 稍后用 ' + key + ' 执行 get 回读，不要重发。'],
    ]) {
      const f = fixture(t, remote, options);
      const { tasks } = f.boot();
      const input = { operation, prompt: 'x', requestId: 'r' };
      const task = await run(tasks, name, input);
      assert.deepEqual([task.status, task.remoteState, task.retryable, task.result],
        ['interrupted', 'unknown', false, undefined]);
      assert.equal(task.progress.mediaState, state);
      const id = task.progress[key];
      const paid = state === 'downloadFailed' ? '成片已生成（额度已用掉），只是下载失败。' : '';
      assert.equal(task.error, paid + '结果未定，还没有拿到文件：' + notice + key + '=' + id);
      // The same request returns the same task. A read is free and the account takes new work.
      assert.equal((await tasks.submit(name, input)).id, task.id);
      f.update({ state: 'completed', bytes: (name === video ? mp4() : mp3()).toString('base64') });
      const read = await run(tasks, name, { operation: 'get', [key]: id });
      assert.deepEqual([read.status, read.result.mediaState, read.result.artifacts.length], ['succeeded', 'completed', 1]);
      assert.equal(f.sends().length, 1);
      assert.equal((await run(tasks, name, { ...input, requestId: 'r2' })).status, 'succeeded');
    }
  }
});

test('a failure seen just before the wait ends is still reported as a failure', async () => {
  const failed = { videoId: 'v', mediaState: 'failed', notice: '原话' };
  const result = await followMedia({ videoId: 'v', mediaState: 'generating' }, 'videoId',
    { pollMs: 1, waitMs: 200, read: async () => { await delay(250); return failed; } });
  assert.deepEqual(result, failed);
});

test('a failure seen only once is looked at again, in case the file is just late', async t => {
  const f = fixture(t, { early: 1 });
  const { tasks } = f.boot();
  const { status, result } = await run(tasks, video, { operation: 'generate', prompt: 'x', requestId: 'r' });
  assert.deepEqual([status, result.mediaState], ['succeeded', 'completed']);
});

test('a generation Gemini gave up on fails the task and any later read, without resending', async t => {
  for (const [name, operation, key, label] of [[music, 'song', 'musicId', '这首音乐'], [video, 'generate', 'videoId', '这段视频']]) {
    const f = fixture(t, { state: 'failed' });
    const { tasks } = f.boot();
    const input = { operation, prompt: 'x', requestId: 'r' };
    const task = await run(tasks, name, input);
    const check = failed => {
      assert.deepEqual([failed.status, failed.remoteState, failed.result], ['failed', 'completed', undefined]);
      assert.match(failed.error, new RegExp(label + '（Gemini 回复：说明 failed）。没有文件，额度可能已用掉；服务不会自动重发'));
      assert.equal(failed.progress.mediaState, 'failed');
      assert.equal(failed.progress.externalConversationId, cid);
    };
    check(task);
    const id = task.progress[key];
    assert.ok(id);
    const read = await run(tasks, name, { operation: 'get', [key]: id });
    check(read);
    assert.equal(read.progress[key], id);
    // The same request returns the same task, and the account is free for the next one.
    assert.equal((await tasks.submit(name, input)).id, task.id);
    assert.equal(f.sends().length, 1);
    f.update({ state: 'completed', bytes: (name === video ? mp4() : mp3()).toString('base64') });
    assert.equal((await run(tasks, name, { operation: 'get', [key]: id })).result.mediaState, 'completed');
    assert.equal((await run(tasks, name, { ...input, requestId: 'r2' })).status, 'succeeded');
    assert.equal(f.sends().length, 2);
  }
});

test('a file that is not the expected media is not delivered', async t => {
  const f = fixture(t, { state: 'generating', bytes: Buffer.from('<html>').toString('base64') }, { mediaWaitMs: 40 });
  const { tasks } = f.boot();
  const { progress } = await run(tasks, video, { operation: 'generate', prompt: 'x', requestId: 'r' });
  f.update({ state: 'completed' });
  const read = await run(tasks, video, { operation: 'get', videoId: progress.videoId });
  assert.equal(read.status, 'failed');
  assert.deepEqual(f.leftovers(), []);
});

test('a lost submission blocks the account and is never resent', async t => {
  const f = fixture(t, { crash: true });
  const { tasks } = f.boot();
  const task = await run(tasks, video, { operation: 'generate', prompt: 'x', requestId: 'r' });
  assert.deepEqual([task.status, task.remoteState], ['interrupted', 'unknown']);
  await assert.rejects(tasks.submit(video, { operation: 'generate', prompt: 'x', requestId: 'r2' }));
  assert.equal(f.sends().length, 1);
});

test('reading an earlier result does not release a lost submission', async t => {
  const f = fixture(t, { state: 'generating' });
  const { direct } = f.boot();
  const generate = requestId => direct.execute(f.account, video, { operation: 'generate', prompt: 'x', requestId },
    { taskId: requestId, beforeSend: () => true, writeArtifact() {} });
  const first = await generate('a');
  f.update({ crash: true });
  await assert.rejects(generate('b'), { remoteState: 'unknown' });
  f.update({ crash: false });
  const read = await direct.execute(f.account, video,
    { operation: 'get', externalConversationId: first.externalConversationId }, { writeArtifact() {} });
  assert.equal(read.mediaState, 'generating');
  await assert.rejects(generate('c'), { code: 'DUPLICATE_SUBMISSION' });
  assert.equal(f.sends().length, 2);
});

test('no message is sent without quota or disabled billing, and reading needs neither quota', async t => {
  for (const remote of [{ quota: 0 }, { billing: false }]) {
    const f = fixture(t, remote);
    await assert.rejects(f.boot().tasks.submit(video, { operation: 'generate', prompt: 'x', requestId: 'r' }));
    assert.equal(f.sends().length, 0);
  }
  const f = fixture(t);
  const account = accountReader(f.home, definitions)().accounts[0];
  const report = { identity, authenticated: true, model: 'Auto', paidFallbackDisabled: true,
    capabilities: f.account.verified, checkedAt: Date.now(), expiresAt: Date.now() + 9000,
    windows: [{ kind: '5h', remainingPercent: 0 }, { kind: 'week', remainingPercent: 5 }] };
  assert.deepEqual(assess(account, report).supportedOperations, { [video]: ['get'], [music]: ['get'] });
  const options = { taskId: 'task', beforeSend: () => false, writeArtifact() {} };
  const { direct } = f.boot();
  const input = { operation: 'generate', prompt: 'x', requestId: 'r' };
  await assert.rejects(direct.execute({ ...f.account, verified: {} }, video, input, options), { code: 'INVALID_REQUEST' });
  await assert.rejects(direct.execute(f.account, video, input, options), { code: 'NOT_AUTHORIZED' });
  assert.equal(f.sends().length, 0);
});

test('MP3 check rejects truncated and non-audio bytes', () => {
  assert.equal(inspectMp3(mp3()).durationMs, 2612);
  assert.equal(inspectMp3(Buffer.concat([mp3(), Buffer.from('TAG'), Buffer.alloc(125)])).durationMs, 2612);
  assert.throws(() => inspectMp3(mp3().subarray(0, -5)));
  assert.throws(() => inspectMp3(mp3(3)));
  assert.throws(() => inspectMp3(mp4()));
  assert.throws(() => inspectMp3(Buffer.concat([mp3(), Buffer.alloc(8000, 1)])));
});
});
