import { planCleanup } from '../src/gemini/cleanup.js';
import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding, assess } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { importAsset } from '../src/gemini/assets.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { imageInfo } from '../src/gemini/direct/image.js';
import { featureOperations } from '../src/gemini/direct/registry.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// Quota evidence lives for seconds and a loaded machine can spend longer than that
// between the probe and the send. Freeze the wall clock (this file has its own
// process) so evidence never expires here; expiry is covered in direct-transport.
const frozen = Date.now();
mock.method(Date, 'now', () => frozen);

const identity = 'b'.repeat(64);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// A worker with real pipes that writes artifacts into the staging directory it is given.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME, logFile = path.join(home, 'log.jsonl');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    if (request.action === 'probe') {
      const now = remote.now;
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.image': ['generate', 'edit', 'blend', 'get'],
          'gemini.canvas': ['create', 'get'], 'gemini.slides': ['create', 'get'] },
        windows: [{ kind: '5h', remainingPercent: remote.quota }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    const input = request.input, op = input.operation;
    const inputs = (input.files || []).map(name => fs.readFileSync(path.join(request.stagingDir, name)).toString('base64'));
    fs.appendFileSync(logFile, JSON.stringify({ action: request.action, input, inputs }) + '\\n');
    const reads = fs.readFileSync(logFile, 'utf8').split('\\n').filter(l => l.includes('"operation":"read"')).length;
    const cid = op === 'read' ? input.externalConversationId : 'c_' + request.action + '_' + input.requestId;
    const base = { externalConversationId: cid };
    if (op !== 'read' && remote.mode === 'pending') return emit({ ...base, state: 'pending' });
    if (op === 'read' && remote.mode === 'pending' && reads < remote.after) return emit({ ...base, state: 'pending' });
    if (remote.mode === 'undownloadable') return emit({ ...base, state: 'downloadFailed', turnId: 'rc_1', notice: '成品已生成，下载连接失败' });
    if (remote.mode === 'refuse') return emit({ ...base, state: 'failed', notice: remote.notice ?? '无法生成' });
    // The stored conversation no longer carries what the stream said.
    if (remote.mode === 'forgetful') return emit({ ...base, state: 'failed', ...(op !== 'read' && { notice: remote.notice }) });
    if (remote.mode === 'limit') return emit({ ...base, state: 'failed', notice: '已达到工具调用次数上限。' });
    if (remote.mode === 'incomplete' && !(op === 'read' && reads >= remote.after)) return emit({ ...base, state: 'incomplete', turnId: 'rc_1' });
    const save = (name, bytes) => {
      fs.writeFileSync(path.join(request.stagingDir, name), bytes);
      return { name, sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    };
    const done = { ...base, state: 'done', turnId: 'rc_1' };
    if (request.action === 'image') return emit({ ...done, files: [save('image-1.png', Buffer.from('${png}', 'base64'))] });
    if (request.action === 'canvas') return emit({ ...done, kind: 'code', requestedKind: 'app', language: 'html',
      files: [save('canvas.html', Buffer.from('<button>0</button>'))] });
    emit({ ...done, form: 'html', files: [save('slides.html', Buffer.from('<section><h1>起源</h1></section>'))],
      slides: [{ slideId: 's1', index: 1, title: '起源' }, { slideId: 's2', index: 2, title: '冲煮' }] });
  });
`;

function fixture(t, remote = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-media-'));
  const file = join(home, 'remote.json');
  const control = { quota: 50, now: frozen, ...remote };
  const update = fields => {
    writeFileSync(file + '.new', JSON.stringify(Object.assign(control, fields)));
    renameSync(file + '.new', file);
  };
  update({});
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  for (const [name, ops] of Object.entries(featureOperations)) {
    account.verified[name] = [...ops];
    for (const op of ops) account.acceptance[name + '.' + op] = {
      binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date(frozen).toISOString() };
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const direct = createDirectProvider(home, { settleDelayMs: 5,
    spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function run(name, input) {
    const { id } = await tasks.submit(name, input);
    for (const deadline = performance.now() + 60000; performance.now() < deadline; await delay(10)) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) return task;
    }
    assert.fail('Task did not finish');
  }
  const sends = () => log().filter(row => row.input.operation !== 'read');
  const staged = () => existsSync(join(home, 'direct', 'staging')) ? readdirSync(join(home, 'direct', 'staging')) : [];
  return { home, account, run, log, sends, staged, update, listTools: () => access.availableTools() };
}

describe('direct media features', { concurrency: 3 }, () => {
test('image generation delivers a measured file and cleans the staging directory', async t => {
  const f = fixture(t);
  const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'one' });
  assert.equal(task.status, 'succeeded', task.error);
  const [artifact] = task.result.artifacts;
  assert.equal(artifact.mimeType, 'image/png');
  assert.equal(readFileSync(artifact.path).toString('base64'), png);
  assert.deepEqual([task.result.width, task.result.height, task.result.count], [1, 1, 1]);
  assert.deepEqual(f.staged(), []);
  assert.equal(f.sends().length, 1);
  // The result carries the ID that fetches it again, without another generation.
  const again = await f.run('gemini.image', { operation: 'get', imageId: task.result.imageId });
  assert.equal(again.status, 'succeeded', again.error);
  assert.equal(again.result.imageId, task.result.imageId);
  assert.equal(readFileSync(again.result.artifacts[0].path).toString('base64'), png);
  assert.equal(f.sends().length, 1);
});

for (const [name, input, key] of [
  ['gemini.image', { operation: 'generate', prompt: '橘猫' }, 'imageId'],
  ['gemini.canvas', { operation: 'create', kind: 'app', prompt: '计数器' }, 'canvasId'],
  ['gemini.slides', { operation: 'create', prompt: '咖啡' }, 'presentationId'],
]) {
  test(`${name}: generated but not downloaded is completed, and get fetches it without resending`, async t => {
    // An account accepted before image reads existed: nothing is accepted beyond creating.
    const f = fixture(t, { mode: 'undownloadable' });
    if (name === 'gemini.image') {
      const file = join(f.home, 'accounts.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      delete config.accounts[0].acceptance[name + '.get'];
      config.accounts[0].verified[name] = config.accounts[0].verified[name].filter(op => op !== 'get');
      writeFileSync(file, JSON.stringify(config));
    }
    const task = await f.run(name, { ...input, requestId: 'one' });
    assert.equal(task.status, 'failed');
    assert.equal(task.remoteState, 'completed');
    assert.match(task.error, /额度已用掉.*不要重发/);
    assert.doesNotMatch(task.error, /did not start/);
    const id = task.progress[key];
    assert.ok(id && task.error.includes(key + '=' + id));
    assert.equal(f.sends().length, 1);
    assert.equal(f.log().length, 3); // one send, two free looks

    const still = await f.run(name, { operation: 'get', [key]: id });
    assert.equal(still.status, 'failed');
    assert.match(still.error, /DOWNLOAD_FAILED/);
    const kept = planCleanup(f.home).conversations.find(item => item.id === task.progress.externalConversationId);
    assert.equal(kept.status, 'skipped');

    f.update({ mode: 'done' });
    const got = await f.run(name, { operation: 'get', [key]: id });
    assert.equal(got.status, 'succeeded', got.error);
    assert.equal(got.result[key], id);
    assert.ok(readFileSync(got.result.artifacts[0].path).length);
    assert.equal(f.sends().length, 1);
    assert.equal(planCleanup(f.home).conversations.find(item => item.id === task.progress.externalConversationId).status, 'deletable');
  });
}

async function imported(t, f) {
  const source = mkdtempSync(join(tmpdir(), 'gam-media-source-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  writeFileSync(join(source, 'cat.png'), Buffer.from(png, 'base64'));
  return (await importAsset(f.home, 'alpha', join(source, 'cat.png'))).ref;
}

test('edit stages the imported asset for upload', async t => {
  const f = fixture(t);
  const ref = await imported(t, f);
  const task = await f.run('gemini.image', { operation: 'edit', imageRef: ref, prompt: '加帽子', requestId: 'one' });
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(f.sends()[0].input.files, ['input-1.png']);
  assert.deepEqual(f.sends()[0].inputs, [png]);
  assert.deepEqual(f.staged(), []);
  // Nothing about the picture is passed on unless the caller chose it.
  assert.ok(!('aspectRatio' in f.sends()[0].input) && !('size' in f.sends()[0].input));
});

test('the chosen aspect ratio and size reach the worker', async t => {
  const f = fixture(t);
  for (const [index, chosen] of [{ aspectRatio: '3:4', size: '2K' }, { aspectRatio: '1:1' }, { size: '1K' }, {}].entries()) {
    const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'r' + index, ...chosen });
    assert.equal(task.status, 'succeeded', task.error);
    const { aspectRatio, size } = f.sends()[index].input;
    assert.deepEqual({ ...(aspectRatio && { aspectRatio }), ...(size && { size }) }, chosen);
  }
  assert.deepEqual(Object.keys(f.sends()[3].input).sort(), ['model', 'operation', 'prompt', 'requestId']);
  const g = fixture(t);
  const edited = await g.run('gemini.image', { operation: 'edit', imageRef: await imported(t, g), prompt: '加帽子',
    requestId: 'edit', aspectRatio: '16:9', size: '1K' });
  assert.equal(edited.status, 'succeeded', edited.error);
  assert.deepEqual([g.sends()[0].input.aspectRatio, g.sends()[0].input.size], ['16:9', '1K']);
});

test('unsupported options never reach the worker', async t => {
  const f = fixture(t);
  const extras = [{ count: 2 }, { size: '1024x1024' }, { size: '4K' }, { aspectRatio: '21:9' }];
  for (const [index, extra] of extras.entries()) {
    // Not in the published schema, so admission refuses it; with a probe pending the adapter does.
    await f.run('gemini.image', { operation: 'generate', prompt: 'x', requestId: 'r' + index, ...extra })
      .then(task => assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted']), () => {});
  }
  assert.equal(f.sends().length, 0);
});

test('the listed schema offers only what the subscription account takes', async t => {
  const f = fixture(t);
  await f.run('gemini.image', { operation: 'generate', prompt: 'x', requestId: 'list' });
  const image = (await f.listTools()).find(tool => tool.name === 'gemini.image');
  const { properties } = z.toJSONSchema(image.inputSchema, { io: 'input' });
  assert.equal(properties.maskRef, undefined);
  assert.deepEqual(properties.size.enum, ['1K', '2K']);
  assert.equal(properties.model.const, 'Auto');
});

test('canvas and slides take the advertised language as part of the request', async t => {
  const f = fixture(t);
  for (const [name, extra] of [['gemini.canvas', { kind: 'app' }], ['gemini.slides', {}]]) {
    const task = await f.run(name, { operation: 'create', prompt: '计数器', language: 'ja-JP',
      requestId: name.split('.')[1], ...extra });
    assert.equal(task.status, 'succeeded', task.error);
  }
  assert.equal(f.sends().length, 2);
  for (const { input } of f.sends()) {
    assert.equal(input.prompt, '计数器\n使用语言：ja-JP。');
    assert.equal(input.language, undefined);
  }
});

test('canvas create keeps the requested kind and can be read back without quota', async t => {
  const f = fixture(t);
  const created = await f.run('gemini.canvas', { operation: 'create', kind: 'app', prompt: '计数器', requestId: 'one' });
  assert.equal(created.status, 'succeeded', created.error);
  const { canvasId, versionId, kind, content, artifacts } = created.result;
  assert.deepEqual([kind, versionId, content], ['app', 'rc_1', '<button>0</button>']);
  assert.equal(artifacts[0].mimeType, 'text/html');
  f.update({ quota: 0 });
  const read = await f.run('gemini.canvas', { operation: 'get', canvasId });
  assert.equal(read.status, 'succeeded', read.error);
  assert.equal(read.result.content, content);
  assert.equal(read.result.canvasId, canvasId);
  assert.equal(f.sends().length, 1);
  await assert.rejects(f.run('gemini.canvas', { operation: 'create', kind: 'app', prompt: 'y', requestId: 'two' }));
  assert.equal(f.sends().length, 1);
});

test('slides deliver the canvas source, even when the page count differs', async t => {
  const f = fixture(t);
  const created = await f.run('gemini.slides',
    { operation: 'create', prompt: '咖啡入门', slideCount: 3, requestId: 'one' });
  assert.equal(created.status, 'succeeded', created.error);
  assert.deepEqual(created.result.slides.map(s => s.title), ['起源', '冲煮']);
  assert.equal(created.result.artifacts[0].filename, 'slides.html');
  assert.equal(f.sends()[0].input.slideCount, 3);
  const read = await f.run('gemini.slides', { operation: 'get', presentationId: created.result.presentationId });
  assert.equal(read.status, 'succeeded', read.error);
  assert.equal(read.result.presentationId, created.result.presentationId);
});

test('an interrupted generation is settled by reading, not resending', async t => {
  const f = fixture(t, { mode: 'pending', after: 3 });
  const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'one' });
  assert.equal(task.status, 'succeeded', task.error);
  assert.equal(f.sends().length, 1);
  assert.equal(f.log().length, 4);
});

test('a generation that never settles stays unknown and blocks the account', async t => {
  const f = fixture(t, { mode: 'pending', after: 100 });
  const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'one' });
  assert.deepEqual([task.status, task.remoteState], ['interrupted', 'unknown']);
  await assert.rejects(f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'two' }));
  assert.equal(f.sends().length, 1);
});

test('a reply without a file fails that task without blocking the next one', async t => {
  const f = fixture(t, { mode: 'refuse' });
  const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'one' });
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed']);
  assert.equal(f.log().length, 2); // the send and one free second look
  f.update({ mode: 'ok' });
  const next = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'two' });
  assert.equal(next.status, 'succeeded', next.error);
});

// Gemini's words as seen on 2026-12-22, except the capacity sentence, which came from video.
for (const [code, notice, blocks] of [
  ['NO_DELIVERABLE', '通常我可以提供这类帮助，但我似乎无权访问该内容。您可以重试或提出其他需求。', false],
  ['REFUSED', '我只是一个语言模型，无法提供这方面的帮助。', false],
  ['TOOL_LIMIT', '抱歉，当前对话已达到工具调用上限，暂时无法直接调用图片生成功能。', true],
  ['CAPACITY_BUSY', '抱歉，当前视频生成需求激增，系统已达到容量上限，请稍后再试。', false],
]) {
  test(`a reply without a file is reported as ${code}, with Gemini's words and a next step`, async t => {
    const f = fixture(t, { mode: 'refuse', notice });
    const image = requestId => f.run('gemini.image', { operation: 'generate', prompt: '红色方块', requestId });
    const task = await image('one');
    assert.deepEqual([task.status, task.remoteState], ['failed', 'completed']);
    assert.ok(task.error.startsWith(code + ': '), task.error);
    assert.ok(task.error.includes('（Gemini 回复：' + notice + '）'), task.error);
    assert.match(task.error, code === 'TOOL_LIMIT' ? /改用其他账号/ : /下一步/);
    f.update({ mode: 'ok' });
    // Only a daily limit keeps the account off this tool.
    if (blocks) await assert.rejects(image('two'), /TOOL_LIMIT/);
    else assert.equal((await image('two')).status, 'succeeded');
  });
}

test('a second look without words keeps what the reply said', async t => {
  const f = fixture(t, { mode: 'forgetful', notice: '我只是一个文本 AI，在这方面没法帮到你。' });
  const task = await f.run('gemini.slides', { operation: 'create', prompt: '绿萝', requestId: 'one' });
  assert.match(task.error, /^REFUSED: .*（Gemini 回复：我只是一个文本 AI，在这方面没法帮到你。）/);
  assert.equal(f.log().length, 2);
});

test('reading a conversation that delivered nothing says why and records no limit', async t => {
  const f = fixture(t);
  const create = requestId => f.run('gemini.canvas', { operation: 'create', kind: 'app', prompt: '计数器', requestId });
  const made = await create('one');
  f.update({ mode: 'refuse', notice: '已达到工具调用次数上限。详见 https://example.com/limits?u=fake' });
  const read = await f.run('gemini.canvas', { operation: 'get', canvasId: made.result.canvasId });
  assert.equal(read.status, 'failed');
  assert.match(read.error, /^TOOL_LIMIT: .*（Gemini 回复：已达到工具调用次数上限。详见 \[链接\]）/);
  f.update({ mode: 'ok' });
  assert.equal((await create('two')).status, 'succeeded');
});

test('an incomplete canvas fails with its own code after one free second look', async t => {
  const f = fixture(t, { mode: 'incomplete' });
  const create = requestId => f.run('gemini.canvas', { operation: 'create', kind: 'app', prompt: '番茄钟', requestId });
  const task = await create('one');
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed']);
  assert.match(task.error, /INCOMPLETE_DELIVERABLE.*额度已经用掉/);
  assert.equal(f.sends().length, 1);
  assert.equal(f.log().length, 2);
  f.update({ after: 2 }); // the stored conversation turns out to be whole
  const next = await create('two');
  assert.equal(next.status, 'succeeded', next.error);
  assert.equal(f.sends().length, 2);
  f.update({ after: 100 });
  const read = await f.run('gemini.canvas', { operation: 'get', canvasId: next.result.canvasId });
  assert.equal(read.status, 'failed');
  assert.match(read.error, /INCOMPLETE_DELIVERABLE/);
});

test('a daily tool limit reply stops new work for that tool only', async t => {
  const f = fixture(t, { mode: 'limit' });
  const task = await f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'one' });
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed']);
  assert.match(task.error, /TOOL_LIMIT/);
  assert.equal(f.log().filter(row => row.input.operation === 'read').length, 0); // final: no second look
  f.update({ mode: 'ok' });
  await assert.rejects(f.run('gemini.image', { operation: 'generate', prompt: '橘猫', requestId: 'two' }), /TOOL_LIMIT/);
  const other = await f.run('gemini.canvas', { operation: 'create', kind: 'app', prompt: '计数器', requestId: 'three' });
  assert.equal(other.status, 'succeeded', other.error);
});

test('exhausted quota hides creation but keeps reading', () => {
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true,
    verified: Object.fromEntries(Object.entries(featureOperations).map(([name, ops]) => [name, [...ops]])) };
  const now = Date.now();
  const status = assess(account, { identity, authenticated: true, model: 'Auto', paidFallbackDisabled: true,
    capabilities: account.verified, checkedAt: now, expiresAt: now + 10000,
    windows: [{ kind: '5h', remainingPercent: 0 }, { kind: 'week', remainingPercent: 5 }] });
  assert.deepEqual(status.supportedOperations, { 'gemini.image': ['get'], 'gemini.canvas': ['get'],
    'gemini.slides': ['get'], 'gemini.music': ['get'], 'gemini.video': ['get'], 'gemini.learning': ['get'] });
});

test('image dimensions come from the bytes', () => {
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0000b080002000301011100ffd9', 'hex');
  assert.deepEqual(imageInfo(jpeg), { mimeType: 'image/jpeg', width: 3, height: 2 });
  assert.equal(imageInfo(Buffer.from('not an image')), undefined);
});
});
