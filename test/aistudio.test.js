import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { createStudioTools, setStudioAccount, speechBlocks, studioAccount, studioModels } from '../src/aistudio.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// A worker with real pipes. The prompt says how it ends; HOLD waits for the file `go`.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', async () => {
    const request = JSON.parse(raw), has = word => (request.prompt ?? request.file ?? request.blocks[0].text).includes(word);
    fs.appendFileSync(path.join(process.env.GAM_HOME, 'requests.jsonl'), raw);
    const end = reply => process.stdout.write(JSON.stringify(reply) + '\\n');
    const error = (code, remoteState, message) => end({ ok: false, error: { code, remoteState, message, retryable: false } });
    if (has('EARLY')) return error('MODEL_UNAVAILABLE', 'notStarted', 'x');
    if (has('CRASH')) process.exit(1);
    if (has('TERMS')) return error('CONSENT_REQUIRED', 'notStarted', 'x');
    process.stdout.write('{"event":"submitted"}\\n');
    if (has('HOLD')) while (!fs.existsSync(path.join(process.env.GAM_HOME, 'go'))) await new Promise(r => setTimeout(r, 15));
    if (has('LOST')) process.exit(1);
    if (has('QUOTA')) return error('STUDIO_QUOTA_EXHAUSTED', 'completed', '已达到每日限额，8 小时后重置');
    if (request.action === 'speech') {
      const wav = Buffer.alloc(44 + 48000);
      wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(96000, 28);
      wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(48000, 40);
      fs.writeFileSync(path.join(request.stagingDir, 'speech.wav'), wav);
      return end({ ok: true, result: { model: request.model, generationSeconds: 1, voices: request.voices.map(v => v ?? 'Fola'),
        file: { name: 'speech.wav', sizeBytes: wav.length, sha256: has('DAMAGED') ? 'x' : crypto.createHash('sha256').update(wav).digest('hex') } } });
    }
    if (request.action === 'music') {
      // 192 kbit/s at 48 kHz: 576 bytes for 24 ms.
      const frame = Buffer.alloc(576);
      frame.writeUInt32BE(0xfffbb400);
      const mp3 = has('BROKEN') ? Buffer.alloc(9000, 1) : Buffer.concat(Array(125).fill(frame));
      fs.writeFileSync(path.join(request.stagingDir, 'song.mp3'), mp3);
      return end({ ok: true, result: { model: request.model, generationSeconds: 1, title: 'Quiet',
        file: { name: 'song.mp3', sizeBytes: mp3.length, sha256: has('DAMAGED') ? 'x' : crypto.createHash('sha256').update(mp3).digest('hex') } } });
    }
    if (request.action === 'transcribe') {
      const segments = [{ start: 0.1, end: 4, text: '你好。', speaker: 'Speaker 0' }, { start: 3725, end: 3730.5, text: '再见。', speaker: 'Speaker 1' }];
      const words = request.wordTimestamps !== false ? [{ start: 0.1, end: 4, text: '你好。', speaker: 'Speaker 0' }] : [];
      const data = Buffer.from(JSON.stringify({ text: '你好。\\n再见。', segments: has('EMPTY') ? [] : segments, words }));
      fs.writeFileSync(path.join(request.stagingDir, 'transcript.json'), data);
      return end({ ok: true, result: { model: request.model, generationSeconds: 1, audioSeconds: 3731,
        file: { name: 'transcript.json', sizeBytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') } } });
    }
    const text = has('JSON') ? '\`\`\`json\\n{"a": 1}\\n\`\`\`' : '# 好';
    end({ ok: true, result: { model: request.model, text, format: 'markdown', sources: [], generationSeconds: 1 } });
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
  const studio = createStudioTools(home, access, { spawnProcess: (python, args, options) => {
    spawned.push(args);
    return spawn(process.execPath, ['-e', script], options);
  } });
  const store = createStore(join(home, 'tasks.sqlite'), [...access.tools, ...studio]);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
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
    home, tasks, access, chats, spawned, requests, until,
    say: fields => tasks.submit('aistudio.speech', { requestId: 'r' + ++count, ...fields }),
    compose: fields => tasks.submit('aistudio.music', { requestId: 'r' + ++count, ...fields }),
    hear: fields => tasks.submit('aistudio.transcribe', { requestId: 'r' + ++count, ...fields }),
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
  assert.deepEqual(f.requests(), [{ accountId: 'a', action: 'generate', prompt: '写一句', model: 'gemini-4-hydrogen', thinking: 'low', webSearch: false }]);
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
  assert.match(row.reason, /aistudio-setup/);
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

test('the guided opening names the account only once it works', async t => {
  const f = fixture(t, { configured: false });
  const ran = [];
  const cli = async (works, ...args) => {
    const lines = [];
    const code = await runAccountsCli(args, { home: f.home, stdout: line => lines.push(line), stderr: line => lines.push(line),
      setupStudio: async (home, id) => { ran.push([home, id]); return works; } });
    return [code, lines.join('\n')];
  };
  for (const id of ['off', 'missing']) assert.equal((await cli(true, 'aistudio-setup', id))[0], 1);
  assert.equal((await cli(true, 'aistudio-setup'))[0], 1);
  assert.deepEqual(ran, []);
  assert.equal((await cli(false, 'aistudio-setup', 'a'))[0], 1);
  assert.equal(studioAccount(f.home), undefined);
  assert.equal((await cli(true, 'aistudio-setup', 'a'))[0], 0);
  assert.equal(studioAccount(f.home), 'a');
  assert.deepEqual(ran, [[f.home, 'a'], [f.home, 'a']]);
});

test('failures say what happened and whether it was sent, and are not retried', async t => {
  const f = fixture(t);
  for (const [prompt, state, message] of [
    ['EARLY', 'notStarted', /^MODEL_UNAVAILABLE: .*没有发送/], ['CRASH', 'notStarted', /^WORKER_ERROR: /],
    ['TERMS', 'notStarted', /^CONSENT_REQUIRED: .*accounts-cli\.js aistudio-setup a .*没有发送/],
    ['LOST', 'unknown', /^WORKER_ERROR: .*不会自动重发/], ['QUOTA', 'completed', /^STUDIO_QUOTA_EXHAUSTED: .*8 小时后重置/]]) {
    const task = await f.done(await f.ask(prompt));
    assert.equal(task.status, 'failed', prompt);
    assert.equal(task.remoteState, state, prompt);
    assert.match(task.error, message);
  }
  assert.equal(f.spawned.length, 5);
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
  for (const fields of [{ model: 'gemini-4-argon' }, { thinking: 'max' }, { operation: 'new' }, { requestId: '' }]) {
    await assert.rejects(f.ask('写一句', fields), { statusCode: 400 });
  }
  await assert.rejects(f.ask(' '), { statusCode: 400 });
  assert.equal(f.spawned.length, 0);
});

test('a system instruction and a temperature go to the page only when given', async t => {
  const f = fixture(t);
  await f.done(await f.ask('写一句', { systemInstruction: 'Answer in English.', temperature: 0 }));
  await f.done(await f.ask('写一句', { temperature: 0.35 }));
  await f.done(await f.ask('写一句'));
  const [both, one, none] = f.requests();
  assert.deepEqual([both.systemInstruction, both.temperature], ['Answer in English.', 0]);
  assert.deepEqual([one.systemInstruction, one.temperature], [undefined, 0.35]);
  assert.ok(!('systemInstruction' in none) && !('temperature' in none));
  for (const fields of [{ temperature: -0.05 }, { temperature: 2.05 }, { temperature: 0.33 }, { temperature: '1' },
    { systemInstruction: ' ' }, { systemInstruction: 'x'.repeat(100_001) }]) {
    await assert.rejects(f.ask('写一句', fields), { statusCode: 400 });
  }
  assert.equal(f.spawned.length, 3);
});

test('files and a schema go to the page, and the answer comes back parsed', async t => {
  const f = fixture(t);
  const file = join(f.home, '材料.txt');
  writeFileSync(file, 'x');
  const outputSchema = { type: 'object', properties: { a: { type: 'integer' } } };
  const task = await f.done(await f.ask('JSON', { files: [file], outputSchema }));
  assert.deepEqual(task.result.data, { a: 1 });
  assert.deepEqual(f.requests()[0].files, [file]);
  assert.equal(f.requests()[0].schema, JSON.stringify(outputSchema));
  // Not JSON after all: the words are kept.
  const plain = await f.done(await f.ask('写一句', { outputSchema }));
  assert.equal(plain.result.data, null);
  assert.equal(plain.result.text, '# 好');
  const empty = join(f.home, 'empty.txt');
  writeFileSync(empty, '');
  for (const files of [[join(f.home, 'missing.txt')], [f.home], [empty], ['a.txt'], ['\\\\host\\share\\a.txt'], []]) {
    await assert.rejects(f.ask('写一句', { files }), { statusCode: 400 });
  }
  await assert.rejects(f.ask('写一句', { outputSchema: { type: 'array' } }), { statusCode: 400, message: /object/ });
  assert.equal(f.spawned.length, 2);
});

test('speech is saved as an artifact with its length', async t => {
  const f = fixture(t);
  const task = await f.done(await f.say({ text: '你好', voice: 'Kore', style: 'friendly' }));
  assert.equal(task.status, 'succeeded', task.error);
  const { artifacts: [file], ...result } = task.result;
  assert.deepEqual(result, { model: 'gemini-3.8-flash-tts', generationSeconds: 1, voices: [{ voice: 'Kore' }], format: 'wav', durationMs: 1000 });
  const saved = readFileSync(file.path);
  assert.equal(saved.length, file.sizeBytes);
  assert.equal(saved.readUInt32LE(28), 48000);
  assert.equal(file.mimeType, 'audio/wav');
  const { stagingDir, ...request } = f.requests()[0];
  assert.deepEqual(request, { accountId: 'a', action: 'speech', model: 'gemini-3.8-flash-tts',
    blocks: [{ text: '你好', style: 'friendly' }], voices: ['Kore'] });
  assert.ok(!existsSync(stagingDir));
  const damaged = await f.done(await f.say({ text: 'DAMAGED' }));
  assert.equal(damaged.remoteState, 'completed');
  assert.match(damaged.error, /^DOWNLOAD_FAILED: /);
  assert.deepEqual(readdirSync(join(f.home, 'artifacts')), [task.id]);
});

test('a dialogue is turned into the alternating blocks of the page', async t => {
  const f = fixture(t);
  const speakers = [{ name: '甲', voice: 'Kore', style: 'podcast' }, { name: '乙', voice: 'Puck' }];
  const turns = [{ speaker: '乙', text: '一' }, { speaker: '乙', text: '二' }, { speaker: '甲', text: '三' }, { speaker: '乙', text: '四', style: 'whisper' }];
  assert.deepEqual(speechBlocks({ speakers, turns }), {
    blocks: [{ text: '一\n二' }, { text: '三', style: 'podcast' }, { text: '四', style: 'whisper' }],
    voices: ['Puck', 'Kore'], names: ['乙', '甲'] });
  const task = await f.done(await f.say({ speakers, turns }));
  assert.deepEqual(task.result.voices, [{ speaker: '乙', voice: 'Puck' }, { speaker: '甲', voice: 'Kore' }]);
  for (const [fields, message] of [
    [{}, /只能填一个/], [{ text: '好', turns, speakers }, /只能填一个/], [{ text: '好', speakers }, /只用于对话/],
    [{ turns }, /两个说话人/], [{ turns, speakers, voice: 'Kore' }, /speakers 或 turns/],
    [{ turns, speakers: [speakers[0], speakers[0]] }, /同名/],
    [{ speakers, turns: [turns[0], turns[1]] }, /没有 甲 的台词/],
    [{ speakers, turns: [...turns, { speaker: '丙', text: '五' }] }, /第 5 句/],
    [{ speakers, turns: [turns[2], turns[0], { ...turns[1], style: 'whisper' }] }, /风格必须一样/],
    [{ speakers, turns: [{ speaker: '甲', text: '长'.repeat(8000) }, turns[0]] }, /8000/],
    [{ text: '好', voice: 'a b' }, /voice/], [{ text: '好', style: 'angry' }, /whisper/]]) {
    await assert.rejects(f.say(fields), error => error.statusCode === 400 && message.test(error.message), JSON.stringify(fields).slice(0, 80));
  }
  assert.equal(f.spawned.length, 1);
});

test('music is saved as an artifact with its length', async t => {
  const f = fixture(t);
  const task = await f.done(await f.compose({ prompt: '钢琴独奏，纯音乐' }));
  assert.equal(task.status, 'succeeded', task.error);
  const { artifacts: [file], ...result } = task.result;
  assert.deepEqual(result, { model: 'lyria-4', generationSeconds: 1, title: 'Quiet', format: 'mp3', durationMs: 3000 });
  assert.equal(readFileSync(file.path).length, file.sizeBytes);
  assert.deepEqual([file.filename, file.mimeType], ['song.mp3', 'audio/mpeg']);
  const { stagingDir, ...request } = f.requests()[0];
  assert.deepEqual(request, { accountId: 'a', action: 'music', model: 'lyria-4', prompt: '钢琴独奏，纯音乐' });
  assert.ok(!existsSync(stagingDir));
  const damaged = await f.done(await f.compose({ prompt: 'DAMAGED' }));
  assert.equal(damaged.remoteState, 'completed');
  assert.match(damaged.error, /^DOWNLOAD_FAILED: /);
  // Paid for: a file that cannot be read through is still handed over.
  assert.equal((await f.done(await f.compose({ prompt: 'BROKEN' }))).result.durationMs, null);
});

test('sections become the text of the page\'s Composer', async t => {
  const f = fixture(t);
  const intro = { type: 'intro', startSeconds: 0, endSeconds: 10, description: '吉他' };
  const chorus = { type: 'chorus', startSeconds: 10, endSeconds: 75, intensity: 8, description: '鼓加入' };
  await f.done(await f.compose({ model: 'lyria-3.5', sections: [intro, chorus] }));
  const { prompt, sections } = f.requests()[0];
  assert.equal(prompt, '[0:00 - 0:10] Intro: Intensity: 5/10. 吉他\n\n[0:10 - 1:15] Chorus: Intensity: 8/10. 鼓加入');
  assert.equal(sections, true);
  for (const [fields, message] of [
    [{}, /只能填一个/], [{ prompt: '好', sections: [intro] }, /只能填一个/], [{ prompt: ' ' }, /prompt/],
    [{ sections: [chorus, intro] }, /重叠/], [{ sections: [{ ...intro, endSeconds: 0 }] }, /第 1 段/],
    [{ sections: [{ ...intro, type: 'solo' }] }, /sections/], [{ sections: Array(11).fill(intro) }, /sections/],
    [{ prompt: '好', durationSeconds: 45 }, /durationSeconds/], [{ prompt: '好', model: 'lyria-2' }, /model/]]) {
    await assert.rejects(f.compose(fields), error => error.statusCode === 400 && message.test(error.message), JSON.stringify(fields));
  }
  assert.equal(f.spawned.length, 1);
});

test('a transcript comes back as text, segments and two files', async t => {
  const f = fixture(t);
  const file = join(f.home, '会议.mp3');
  writeFileSync(file, 'x');
  const task = await f.done(await f.hear({ file, speakers: true, languages: ['English'] }));
  assert.equal(task.status, 'succeeded', task.error);
  const { artifacts: [lines, words], ...result } = task.result;
  assert.deepEqual(result, { model: 'gemini-3.5-transcribe', generationSeconds: 1, audioSeconds: 3731, text: '你好。\n再见。', segments: [
    { start: 0.1, end: 4, text: '你好。', speaker: 'Speaker 0' }, { start: 3725, end: 3730.5, text: '再见。', speaker: 'Speaker 1' }] });
  assert.equal(readFileSync(lines.path, 'utf8'), '[00:00:00 - 00:00:04] Speaker 0: 你好。\n[01:02:05 - 01:02:10] Speaker 1: 再见。\n');
  assert.deepEqual(JSON.parse(readFileSync(words.path, 'utf8')), [{ start: 0.1, end: 4, text: '你好。', speaker: 'Speaker 0' }]);
  const { stagingDir, ...request } = f.requests()[0];
  assert.deepEqual(request, { accountId: 'a', action: 'transcribe', model: 'gemini-3.5-transcribe', file, speakers: true,
    languages: ['English'] });
  assert.ok(!existsSync(stagingDir));
  assert.match(f.spawned[0][1], /direct[\\/]aistudio_transcribe\.py$/);
  const plain = await f.done(await f.hear({ file, wordTimestamps: false }));
  assert.equal(plain.result.artifacts.length, 1);
});

test('files that cannot be transcribed are refused, and an unusable transcript is not sent again', async t => {
  const f = fixture(t);
  const make = (name, content = 'x') => { writeFileSync(join(f.home, name), content); return join(f.home, name); };
  for (const [file, message] of [[make('a.mp4'), /抽出音轨/], [make('a.webm'), /抽出音轨/], [make('a.wav', ''), /空文件/],
    [join(f.home, 'missing.wav'), /找不到/], ['a.wav', /file/]]) {
    await assert.rejects(f.hear({ file }), error => error.statusCode === 400 && message.test(error.message), file);
  }
  await assert.rejects(f.hear({ file: make('a.wav'), languages: [] }), { statusCode: 400 });
  assert.equal(f.spawned.length, 0);
  const task = await f.done(await f.hear({ file: make('EMPTY.wav') }));
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'completed');
  assert.equal(f.spawned.length, 1);
});
