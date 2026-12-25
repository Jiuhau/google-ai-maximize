// Choosing a model, attaching several files, and the files that are never uploaded.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { importAsset, readLocalFile } from '../src/gemini/assets.js';
import { published } from '../src/gemini/attachment-types.js';
import { published as modelNames } from '../src/gemini/model-names.js';
import { bundle, combined, material, readAttachment, verifyBundle } from '../src/gemini/attachments.js';
import { bundleResult } from '../src/gemini/direct-find.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { sensitivePath } from '../src/gemini/sensitive.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

// What is published depends on live tries. These tests set their own lists, in this process only,
// so that they cover the paths whatever has passed so far.
const candidates = ['jpg', 'docx', 'csv', 'py', 'mp3', 'md'];
const passed = { types: published.types, models: modelNames.models };
Object.assign(published, { types: candidates, maxFiles: 10 });
modelNames.models = ['gemini-helium', 'gemini-neon', 'gemini-carbon'];

const identity = { alpha: 'a'.repeat(64), beta: 'b'.repeat(64) };
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 40, 0, 0, 0, 20, 8, 2, 0, 0, 0]), Buffer.from('00000000', 'hex'),
  Buffer.from('0000000049454e44ae426082', 'hex')]);

test('keys, cookies, credentials, browser profiles and service data are never uploaded', () => {
  for (const file of ['C:\\u\\.ssh\\notes.txt', 'C:\\u\\.aws\\config.txt', 'C:\\u\\.gnupg\\a.txt',
    'C:\\u\\.config\\gcloud\\a.json', 'C:\\u\\AppData\\Roaming\\gcloud\\a.json', 'C:\\p\\.env', 'C:\\p\\.env.local',
    'C:\\p\\prod.env', 'C:\\k\\server.pem', 'C:\\k\\id_rsa', 'C:\\k\\id_ed25519.pub', 'C:\\k\\a.pfx',
    'C:\\d\\cookies.txt', 'C:\\d\\www.example.com_cookies.json', 'C:\\d\\Cookies', 'C:\\d\\credentials.json',
    'C:\\d\\.credentials.json', 'C:\\d\\client_secret_123.json', 'C:\\d\\auth.json', 'C:\\d\\.git-credentials',
    'C:\\u\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\notes.txt',
    'C:\\u\\AppData\\Local\\Google AI Maximize Direct\\logs\\a.log',
    'C:\\u\\AppData\\Local\\google ai maximize\\a.txt', 'C:\\x\\browser-profiles\\a\\b.txt']) {
    assert.equal(sensitivePath(file), true, file);
  }
  for (const name of ['cookies (1).json', 'cookies-google.json', 'client-secret.json', 'secrets.prod.yaml',
    'CLIENTSECRETS.JSON', 'my cookie jar.txt', 'cookie-recipes.pdf', 'myToken.yml', 'access_tokens.json',
    'prod-credentials.yaml', 'db_password.txt', 'apiKeys.json', 'api-key.txt', 'secrets.py', 'credentials.ts',
    'session.cookie']) {
    assert.equal(sensitivePath('C:\\d\\' + name), true, name);
  }
  for (const file of ['D:\\work\\google-ai-maximize\\README.md', 'C:\\d\\report.pdf', 'C:\\d\\recipes.pdf',
    'C:\\d\\environment.md', 'C:\\d\\keyboard.csv', 'C:\\d\\tokenizer.py', 'C:\\d\\authors.txt', 'C:\\d\\config.json',
    'C:\\d\\tokenization-notes.md', 'C:\\d\\secretary.docx', 'C:\\d\\cookiecutter.json', 'C:\\d\\cookie.js',
    'C:\\d\\token_bucket.go', 'C:\\d\\password-reset.ts']) {
    assert.equal(sensitivePath(file), false, file);
  }
});

test('a sensitive file is refused by its place and by what it holds', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gam-sensitive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const write = (name, content) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  const key = '-----BEGIN ' + 'PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n';
  for (const file of [write('.ssh/notes.txt', 'plain'), write('.env', 'A=1'), write('innocent.txt', key),
    write('jar.txt', '# Netscape HTTP Cookie File\n'), write('sa.txt', '{"private_key": "-----BEGIN x"}')]) {
    await assert.rejects(readAttachment(home, file), { sensitive: true }, file);
    await assert.rejects(readLocalFile(home, file), file);
  }
  assert.throws(() => material({ filename: 'key.md', bytes: Buffer.from(key) }), /credentials/);
  mkdirSync(home);
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: 'alpha', transport: 'gemini-webapi', identity: identity.alpha, enabled: true, verified: {}, acceptance: {} }] }));
  await assert.rejects(importAsset(home, 'alpha', write('other/.aws/a.txt', 'x')), { sensitive: true });
  await assert.rejects(importAsset(home, 'alpha', write('b.txt', key)), { sensitive: true });
});

test('attachments are judged by name, size and bytes together', () => {
  const asset = (filename, content) => ({ filename, bytes: Buffer.from(content) });
  assert.deepEqual(material(asset('a.py', 'x = 1\r\ny = 2')),
    { kind: 'text', mimeType: 'text/plain', lines: ['x = 1', 'y = 2'] });
  assert.deepEqual(material({ filename: '图 (1).png', bytes: png }),
    { kind: 'image', mimeType: 'image/png', width: 40, height: 20 });
  for (const bad of [asset('a.exe', 'x'), asset('a.zip', 'PK'), asset('a.py', ''), asset('a.py', [0, 1]),
    asset('a.jpg', 'not a picture'), asset('..\\a.txt', 'x'), asset('.hidden.txt', 'x'),
    asset('a.py', 'x'.repeat(1024 * 1024 + 1)), { filename: 'a.jpg', bytes: png }]) {
    assert.throws(() => material(bad), bad.filename);
  }
  const files = bundle([asset('a.csv', '1'), asset('b.csv', '2')]);
  assert.equal(files.digest, bundle([asset('b.csv', '2'), asset('a.csv', '1')]).digest);
  assert.equal(combined(['only']), 'only');
  assert.throws(() => bundle([]));
  assert.throws(() => bundle([asset('a.csv', '1'), asset('A.csv', '2')]), /different names/);
  assert.throws(() => bundle(Array.from({ length: 11 }, (_, i) => asset(i + '.csv', 'x'))));
});

// The same names as in direct/test_model_files.py. Escapes keep the combining marks.
test('names with combining marks are taken, as on the worker side', () => {
  const bytes = Buffer.from('x = 1');
  for (const filename of ['\u0e17\u0e35\u0e48.md', 'e\u0301.md', 'n\u0303o (1).py', '图 1.md', '_a.txt']) {
    assert.equal(material({ filename, bytes }).kind, 'text', filename);
  }
  for (const filename of ['\u0301e.md', '.hidden.txt', 'a;b.md', '《a》.md', 'a'.repeat(152) + '.md']) {
    assert.throws(() => material({ filename, bytes }), filename);
  }
});

test('a byte order mark or blank lines do not hide a cookie file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gam-bom-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const jar = '# Netscape HTTP Cookie File\n.a.example\tTRUE\t/\tFALSE\t0\tn\tfake\n';
  for (const [name, content] of [['a.txt', '\uFEFF' + jar], ['b.txt', '\uFEFF\r\n  ' + jar], ['c.md', '\n\n' + jar]]) {
    writeFileSync(join(root, name), content);
    await assert.rejects(readAttachment(join(root, 'home'), join(root, name)), { sensitive: true }, name);
    assert.throws(() => material({ filename: name, bytes: Buffer.from(content) }), /credentials/, name);
  }
});

test('TXT keeps its old checks; the newer text types only refuse programs and control codes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gam-text-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = async (name, content) => {
    writeFileSync(join(root, name), content);
    return readAttachment(join(root, 'home'), join(root, name));
  };
  const markup = ['#!/bin/sh\nexit', '<html><body>x', '  <!DOCTYPE html>', '<?php x', '<script>x', '@echo off'];
  const binary = ['MZ\x90program', '\x7fELF program', '\xca\xfe\xba\xbe x', 'a\0b', 'colour \x1b[31m', 'a\x0cb', 'a\x7fb']
    .map(value => Buffer.from(value, 'latin1'));
  for (const [index, content] of [...markup, ...binary].entries()) {
    await assert.rejects(read(index + '.txt', content), String(index));
    assert.throws(() => material({ filename: 'a.txt', bytes: Buffer.from(content) }), String(index));
  }
  for (const [index, content] of binary.entries()) {
    await assert.rejects(read(index + '.py', content), String(index));
  }
  for (const [name, content] of [['run.py', '#!/usr/bin/env python\nprint(1)\n'], ['page.html', '<!doctype html>\n<p>x</p>\n'],
    ['run.md', '#!/bin/sh\n'], ['a.txt', '一\t二\r\n']]) {
    assert.equal((await read(name, content)).mimeType, 'text/plain', name);
  }
});

test('evidence must fit the file it names', () => {
  const materials = [{ filename: 'a.csv', kind: 'text', lines: ['h', 'v'] }, { filename: 'b.docx', kind: 'document' },
    { filename: 'c.mp3', kind: 'audio' }, { filename: 'd.png', kind: 'image', width: 40, height: 20 }];
  const check = evidence => verifyBundle(JSON.stringify({ answer: 'ok', evidence }), materials, ['1', '2', '3', '4']);
  assert.deepEqual(check([{ file: 'a.csv', line: 2, quote: 'v' }, { file: 'b.docx', sheet: 'S', quote: 'q' },
    { file: 'c.mp3', timeRange: '00:01-00:02', quote: 'q' }, { file: 'd.png', region: [0, 0, 5, 5], quote: 'q' }]).evidence,
  [{ inputRef: '1', quote: 'v', lineRange: { start: 2, end: 2 }, status: 'verified' },
    { inputRef: '2', quote: 'q', sheet: 'S', status: 'modelReported' },
    { inputRef: '3', quote: 'q', timeRange: '00:01-00:02', status: 'modelReported' },
    { inputRef: '4', quote: 'q', region: { x: 0, y: 0, width: 5, height: 5 }, status: 'modelReported' }]);
  for (const bad of [{ file: 'a.csv', line: 1, quote: 'v' }, { file: 'x.csv', line: 2, quote: 'v' },
    { file: 'b.docx', quote: 'q' }, { file: 'd.png', region: [0, 0, 99, 5], quote: 'q' }]) {
    assert.throws(() => check([bad]), JSON.stringify(bad));
  }
});

test('a region outside its image drops only that piece, among several files too', () => {
  const materials = [{ filename: 'a.csv', kind: 'text', lines: ['h', 'v'] },
    { filename: 'd.png', kind: 'image', width: 40, height: 20 }, { filename: 'e.jpg', kind: 'image', width: 9, height: 9 }];
  const shape = evidence => bundleResult({ text: JSON.stringify({ answer: 'ok', evidence }), model: 'Auto',
    externalConversationId: 'c', turnId: 't' }, materials, ['1', '2', '3']);
  const good = { file: 'd.png', region: [0, 0, 40, 20], quote: 'in' };
  const bad = [{ file: 'd.png', region: [0, 0, 41, 20], quote: 'out' }, { file: 'e.jpg', region: [5, 5, 5, 5], quote: 'out' }];
  const line = { file: 'a.csv', line: 2, quote: 'v' };
  const refs = result => [result.evidence.map(item => item.inputRef), result.evidenceUnavailable,
    result.processedInputs.map(item => item.evidenceStatus)];
  assert.deepEqual(refs(shape([good, line])), [['2', '1'], undefined, ['verified', 'modelReported', 'none']]);
  assert.deepEqual(refs(shape([bad[0], good, bad[1], line])), [['2', '1'], undefined, ['verified', 'modelReported', 'none']]);
  assert.deepEqual(refs(shape(bad)), [[], true, ['none', 'none', 'none']]);
  // Every other kind keeps its rule: one piece that does not fit discredits the reply's evidence.
  assert.deepEqual(refs(shape([good, { file: 'a.csv', line: 1, quote: 'v' }])), [[], true, ['none', 'none', 'none']]);
  assert.deepEqual(refs(shape([good, { file: 'x.png', region: [0, 0, 1, 1], quote: 'q' }])), [[], true, ['none', 'none', 'none']]);
});

// A worker with real pipes: it lists each account's models and logs what it was asked to send.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const input = request.input;
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: remote.identity[request.accountId], authenticated: true, model: 'Auto',
        models: remote.models[request.accountId],
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.search': ['search'],
          'gemini.analyze': ['analyze', 'followUp'] },
        windows: [{ kind: '5h', remainingPercent: remote.quota?.[request.accountId] ?? 50 },
          { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    const staged = (input.files ?? []).map((file, index) =>
      fs.readFileSync(path.join(request.stagingDir, String(index), file.name), 'utf8'));
    fs.appendFileSync(path.join(home, 'log.jsonl'),
      JSON.stringify({ accountId: request.accountId, action: request.action, input, staged }) + '\\n');
    if (remote.error) {
      return process.stdout.write(JSON.stringify({ ok: false, error: { ...remote.error, retryable: false } }) + '\\n');
    }
    emit({ text: remote.text ?? '好', externalConversationId: 'c_' + request.action,
      turnId: input.operation === 'followUp' || input.operation === 'continue' ? 'rc_2' : 'rc_1', model: input.model,
      ...(input.model !== 'Auto' && { actualModel: 'Neon' }),
      ...(request.action === 'search' && { sources: [{ sourceId: '1', title: 't', url: 'https://a.example/1' }],
        citations: [{ sourceId: '1', answerSpan: '好' }] }) });
  });
`;

const catalogs = { alpha: ['gemini-helium', 'gemini-neon'], beta: ['gemini-helium', 'gemini-neon', 'gemini-carbon'] };

function fixture(t, remote = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gam-model-files-'));
  const home = join(root, 'home'), files = join(root, 'files');
  mkdirSync(home);
  mkdirSync(files);
  const update = value => writeFileSync(join(home, 'remote.json'),
    JSON.stringify({ identity, models: catalogs, ...value }));
  update(remote);
  const accounts = ['alpha', 'beta'].map(id => {
    const account = { id, transport: 'gemini-webapi', identity: identity[id], enabled: true, verified: {}, acceptance: {} };
    for (const [tool, operations] of [['gemini.chat', ['new', 'continue']], ['gemini.search', ['search']],
      ['gemini.analyze', ['analyze', 'followUp']]]) {
      account.verified[tool] = operations;
      for (const op of operations) account.acceptance[tool + '.' + op] = {
        binding: acceptanceBinding(account, tool, op), record: 'offline', confirmedAt: new Date().toISOString() };
    }
    return account;
  });
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const spawnProcess = (python, args, options) => spawn(process.execPath, ['-e', script], options);
  const direct = createDirectProvider(home, { spawnProcess });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sends = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  async function run(tool, input) {
    const { id } = await tasks.submit(tool, input);
    const deadline = Date.now() + 60000;
    for (;;) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) return task;
      assert.ok(Date.now() < deadline, 'Task did not finish');
      await delay(10);
    }
  }
  const write = (name, content) => {
    const file = join(files, name);
    writeFileSync(file, content);
    return file;
  };
  return { home, access, update, sends, run, write };
}

describe('model choice and attachments through the gateway', { concurrency: 3 }, () => {
test('a named model picks among the accounts that have it and is reported apart', async t => {
  // Alpha has the most quota, but not the model.
  const f = fixture(t, { quota: { alpha: 90, beta: 10 } });
  const task = await f.run('gemini.chat', { operation: 'new', requestId: 'm-1', prompt: 'p', model: 'gemini-carbon' });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.deepEqual([task.accountId, task.result.model, task.result.requestedModel, task.result.actualModel],
    ['beta', 'gemini-carbon', 'gemini-carbon', 'Neon']);
  assert.equal(f.sends()[0].input.model, 'gemini-carbon');
  const next = await f.run('gemini.chat', { operation: 'continue', requestId: 'm-2', prompt: 'p',
    conversationId: task.result.conversationId, expectedTurnId: task.result.turnId });
  assert.deepEqual([next.status, next.result.model, 'requestedModel' in next.result, 'actualModel' in next.result],
    ['succeeded', 'Auto', false, false], JSON.stringify(next));
});

test('without a model the request and the result are what they always were', async t => {
  const f = fixture(t, { quota: { alpha: 90, beta: 10 } });
  const task = await f.run('gemini.chat', { operation: 'new', requestId: 'a-1', prompt: 'p' });
  assert.deepEqual([task.accountId, task.result.model, 'requestedModel' in task.result],
    ['alpha', 'Auto', false], JSON.stringify(task));
  assert.deepEqual(f.sends()[0].input, { operation: 'new', prompt: 'p', requestId: 'a-1', model: 'Auto' });
});

test('a model no account has, or one the named account lacks, is refused before sending', async t => {
  const f = fixture(t);
  for (const extra of [{ model: 'gemini-none' }, { model: 'Neon' }, { model: 'gemini-carbon', accountId: 'alpha' }]) {
    await assert.rejects(f.run('gemini.chat', { operation: 'new', requestId: JSON.stringify(extra), prompt: 'p', ...extra }),
      // A name nobody lists is stopped by the published fields, the rest by account selection.
      error => (extra.accountId ? /MODEL_UNAVAILABLE[\s\S]*没有发送[\s\S]*alpha: 没有这个模型（可选 Auto、/ : /model 只能是[\s\S]*未提交/).test(error.message),
      JSON.stringify(extra));
  }
  assert.equal(f.sends().length, 0);
});

test('a refused model says why each account cannot take it', async t => {
  const f = fixture(t);
  f.update({ quota: { alpha: 0 }, models: { alpha: ['gemini-helium'], beta: [] } });
  await assert.rejects(f.run('gemini.chat', { operation: 'new', requestId: 'w-1', prompt: 'p', model: 'gemini-helium' }),
    error => /MODEL_UNAVAILABLE[\s\S]*alpha: 额度用完；beta: 没有这个模型（可选 Auto）/.test(error.message)
      && !/alpha: [^；]*没有这个模型/.test(error.message));
  assert.equal(f.sends().length, 0);
});

test('an unresolved submission is named as the reason, not the model', async t => {
  const f = fixture(t, { error: { code: 'REPLY_LOST', remoteState: 'unknown' },
    models: { alpha: ['gemini-helium'], beta: [] } });
  const lost = await f.run('gemini.chat', { operation: 'new', requestId: 'p-1', prompt: 'p', accountId: 'alpha' });
  assert.equal(lost.remoteState, 'unknown', JSON.stringify(lost));
  await assert.rejects(f.run('gemini.chat', { operation: 'new', requestId: 'p-2', prompt: 'p', model: 'gemini-helium' }),
    error => /MODEL_UNAVAILABLE[\s\S]*alpha: 账号 alpha 暂不接新的生成[\s\S]*；beta: 没有这个模型/.test(error.message));
  assert.equal(f.sends().length, 1);
});

test('search and research stay on Auto', async t => {
  const f = fixture(t);
  await assert.rejects(f.run('gemini.search', { operation: 'search', requestId: 's-1', query: 'q', model: 'gemini-neon' }));
  assert.equal(f.sends().length, 0);
});

test('a named model running out does not close the tool for Auto', async t => {
  const f = fixture(t, { error: { code: 'QUOTA_EXHAUSTED', remoteState: 'notStarted' } });
  const failed = await f.run('gemini.chat', { operation: 'new', requestId: 'q-1', prompt: 'p', model: 'gemini-carbon' });
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  f.update({});
  const next = await f.run('gemini.chat', { operation: 'new', requestId: 'q-2', prompt: 'p', accountId: 'beta' });
  assert.equal(next.status, 'succeeded', JSON.stringify(next));
});

test('the published fields offer the catalogs where a model may be chosen', async t => {
  const f = fixture(t);
  const tools = await f.access.availableTools();
  const field = (name, input) => tools.find(tool => tool.name === name).inputSchema.safeParse(input).success;
  const chat = { operation: 'new', requestId: 'r', prompt: 'p' };
  assert.equal(field('gemini.chat', { ...chat, model: 'gemini-carbon' }), true);
  assert.equal(field('gemini.chat', { ...chat, model: 'Auto' }), true);
  assert.equal(field('gemini.chat', { ...chat, model: 'gemini-none' }), false);
  assert.equal(field('gemini.search', { operation: 'search', requestId: 'r', query: 'q', model: 'gemini-neon' }), false);
  const description = tools.find(tool => tool.name === 'gemini.chat').inputSchema.shape.operation.description;
  assert.match(description, /gemini-carbon、gemini-helium、gemini-neon/);
});

test('the types that passed live are the published ones', () => {
  assert.equal(['xlsx', 'csv', 'tsv', 'wav', 'mov'].some(type => passed.types.includes(type)), false);
  assert.equal(['jpg', 'docx', 'pptx', 'md', 'mp3', 'mp4'].every(type => passed.types.includes(type)), true);
});

test('a video the web app renamed is still found when it is the only one', () => {
  const materials = [{ filename: 'clip.mp4', kind: 'video' }, { filename: 'a.csv', kind: 'text', lines: ['h'] }];
  const check = (list, file) => verifyBundle(JSON.stringify({ answer: 'ok',
    evidence: [{ file, timeRange: '00:00-00:03', quote: 'q' }] }), list, ['1', '2']);
  assert.equal(check(materials, 'video_1.mp4').evidence[0].inputRef, '1');
  assert.throws(() => check(materials, 'video_1.mov'));
  assert.throws(() => check(materials, 'audio_1.mp4'));
  assert.throws(() => check([materials[0], { filename: 'b.mp4', kind: 'video' }], 'video_1.mp4'));
});

test('several files go through a staging directory, with evidence per file and a follow-up', async t => {
  const reply = JSON.stringify({ answer: '两个', evidence: [{ file: 'a.csv', line: 1, quote: '甲,1' }] });
  const f = fixture(t, { text: reply });
  const refs = [f.write('a.csv', '甲,1\n'), f.write('b.py', 'x = 2\n')];
  const first = await f.run('gemini.analyze', { operation: 'analyze', requestId: 'f-1', prompt: '读', inputRefs: refs });
  assert.equal(first.status, 'succeeded', JSON.stringify(first));
  assert.deepEqual(first.result.processedInputs, [
    { inputRef: refs[0], filename: 'a.csv', status: 'processed', evidenceStatus: 'verified' },
    { inputRef: refs[1], filename: 'b.py', status: 'processed', evidenceStatus: 'none' }]);
  const [sent] = f.sends();
  assert.deepEqual(sent.staged, ['甲,1\n', 'x = 2\n']);
  assert.deepEqual(sent.input.files.map(file => file.name), ['a.csv', 'b.py']);
  assert.equal(sent.input.file, undefined);
  assert.match(sent.input.prompt, /a\.csv, b\.py/);
  const next = await f.run('gemini.analyze', { operation: 'followUp', requestId: 'f-2', prompt: '再读',
    conversationId: first.result.conversationId, expectedTurnId: first.result.turnId, inputRefs: refs });
  assert.equal(next.status, 'succeeded', JSON.stringify(next));
});

test('a single old-style file goes exactly as before', async t => {
  const f = fixture(t, { text: '{"answer":"x","evidence":[]}' });
  const task = await f.run('gemini.analyze', { operation: 'analyze', requestId: 'o-1', prompt: '读',
    inputRefs: [f.write('shot.png', png)] });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  const [sent] = f.sends();
  assert.deepEqual(Object.keys(sent.input.file), ['name', 'data']);
  assert.equal(sent.input.files, undefined);
  assert.deepEqual(Object.keys(task.result.processedInputs[0]), ['inputRef', 'status', 'evidenceStatus']);
});

test('a sensitive file fails with the reason and nothing is sent', async t => {
  const f = fixture(t);
  await assert.rejects(f.run('gemini.analyze', { operation: 'analyze', requestId: 'x-1', prompt: '读',
    inputRefs: [f.write('.env', 'A=1')] }), /敏感文件/);
  assert.equal(f.sends().length, 0);
});
});

test('only models that passed live are published or taken', async t => {
  const all = modelNames.models;
  modelNames.models = passed.models;
  t.after(() => { modelNames.models = all; });
  const f = fixture(t);
  const chat = (await f.access.availableTools()).find(tool => tool.name === 'gemini.chat').inputSchema;
  const named = model => chat.safeParse({ operation: 'new', requestId: 'r', prompt: 'p', model }).success;
  assert.deepEqual([named('gemini-helium'), named('gemini-neon'), named('gemini-carbon')], [true, false, false]);
  await assert.rejects(f.run('gemini.chat', { operation: 'new', requestId: 'n-1', prompt: 'p', model: 'gemini-neon' }));
  assert.equal(f.sends().length, 0);
});

test('with the switch closed only the old single file is taken', async t => {
  Object.assign(published, { types: [], maxFiles: 1 });
  t.after(() => Object.assign(published, { types: candidates, maxFiles: 10 }));
  const f = fixture(t);
  const two = [f.write('a.png', png), f.write('b.png', png)];
  const refused = [two, [f.write('a.csv', '1\n')], [f.write('big.txt', 'x'.repeat(64 * 1024 + 1))]];
  for (const [index, inputRefs] of refused.entries()) {
    // Refused at admission or failed before sending, as such input always was.
    await f.run('gemini.analyze', { operation: 'analyze', requestId: 'c-' + index, prompt: '读', inputRefs }).then(
      task => assert.deepEqual([task.status, task.remoteState], ['failed', 'notStarted'], String(index)),
      error => assert.ok(error.statusCode < 500, error.message));
  }
  assert.equal(f.sends().length, 0);
  const tools = await f.access.availableTools();
  const analyze = tools.find(tool => tool.name === 'gemini.analyze').inputSchema;
  assert.equal(analyze.safeParse({ operation: 'analyze', requestId: 'r', prompt: 'p', inputRefs: two }).success, false);
  assert.match(analyze.shape.operation.description, /直连账号只收一个 inputRefs[\s\S]*TXT 64 KiB、PDF\/PNG 4 MiB/);
});
