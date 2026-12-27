import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNotebookTools } from '../src/notebook.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { createQueries } from '../src/queries.js';
import { onboarding } from '../src/login-tool.js';
import { watchLogins } from '../src/login-watch.js';

const book = { accountId: '示例', notebookId: 'fake-book' };
const sourceId = 'fake-source';
const artifactId = 'fake-product';
const product = { notebookId: book.notebookId, artifactId, kind: 'slides', status: 'ready' };
const get = { ...book, operation: 'get', artifactId };
const slides = { ...book, operation: 'slides', requestId: 'make' };
const ask = { ...book, question: '例题', requestId: 'ask-1' };
const pdf = Buffer.from('%PDF-1.4\nexample\n%%EOF');
const ok = result => ({ ok: true, result });
const sent = { event: 'submitted', notebookId: book.notebookId };
const pending = { ok: false, error: { code: 'NOT_READY', remoteState: 'unknown', artifactId } };
const quota = { observedAt: '2026-01-01T08:00:00+08:00',
  windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 90.125, resetAt: '2026-01-02T08:00:00+08:00' })) };
const until = async fn => {
  for (let i = 0; i < 500; i++) {
    const value = fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail('timeout');
};

function fixture(t, reply, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gam-nb-'));
  const home = join(root, 'data');
  mkdirSync(home);
  const accounts = ['fake-a', 'fake-b', 'fake-off'].map((id, i) => ({
    id, identity: 'abc'[i].repeat(64), enabled: i < 2, transport: 'gemini-webapi', ...(!i && { displayName: '示例' }),
  }));
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const requests = [];
  const launches = [];
  const gemini = { dedicated: id => accounts.some(row => row.id === id && row.enabled), occupy: (_, run) => run() };
  function spawnProcess(python, args, opts) {
    launches.push({ args, opts });
    const child = new EventEmitter();
    const send = message => {
      const data = Buffer.from(JSON.stringify(message) + '\n');
      child.stdout.write(data.subarray(0, 7));
      child.stdout.write(data.subarray(7));
    };
    child.stdout = new PassThrough();
    child.kill = () => { child.stdout.end(); setImmediate(() => child.emit('close')); };
    child.stdin = new Writable({ write(chunk, encoding, done) {
      const request = JSON.parse(chunk);
      requests.push(request);
      const result = reply(request, send, child.kill);
      if (result) { send(result); child.kill(); }
      done();
    } });
    return child;
  }
  const tools = createNotebookTools(home, gemini, { spawnProcess, resolveHost: async () => [{ address: '8.8.8.8' }], ...options });
  const store = createStore(join(home, 'tasks.sqlite'), tools);
  const access = onboarding(home, store);
  const tasks = createTasks(store, home, gemini, access);
  const queries = createQueries({ home, getTask: tasks.getTask, store, gemini });
  const query = async (name, input) => JSON.parse((await queries.tools.find(q => q.name === name).call(input)).content[0].text);
  t.after(async () => {
    queries.close();
    tasks.close();
    store.close();
    await delay(30);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const submit = (tool, input) => tasks.submit('notebook.' + tool, input);
  const run = async (tool, input) => {
    const task = await submit(tool, input);
    return until(() => {
      const row = tasks.getTask(task.id);
      if (!['queued', 'running'].includes(row.status)) return row;
    });
  };
  return { root, home, tasks, access, store, requests, launches, submit, run, query, gemini };
}

test('local discovery, direct aliases, strict shapes, conflict and history even after disabling', async t => {
  const f = fixture(t, () => ok({ notebookId: book.notebookId, answer: '例答', conversationId: 'fake-chat',
    citations: [{ sourceId, number: 3, text: '摘录', url: 'omit' }], accountId: 'wrong', url: 'omit' }));
  assert.equal(f.access.catalog().length, 4);
  assert.equal((await f.tasks.listTools()).length, 4);
  for (const input of [{ requestId: undefined }, { accountId: undefined }, { accountId: 'fake-off' },
    { notebookId: '../bad' }, { sourceIds: [] }, { sourceIds: ['bad/id'] }, { conversationId: '../bad' }]) {
    await assert.rejects(f.submit('ask', { ...ask, ...input }));
  }
  await assert.rejects(f.submit('manage', { operation: 'get', ...book, title: 'extra' }));
  await assert.rejects(f.submit('studio', { ...slides, waitSeconds: 901 }));
  await assert.rejects(f.submit('sources', { ...book, operation: 'addText', requestId: 'long', title: 't', text: 'a'.repeat(100001) }));
  assert.equal(f.requests.length, 0);
  const input = { ...ask, sourceIds: [sourceId, sourceId] };
  const [task, retry] = await Promise.all([f.run('ask', input), f.submit('ask', input)]);
  assert.equal(task.id, retry.id);
  assert.equal(task.displayName, '示例');
  assert.deepEqual(task.result, { notebookId: book.notebookId, accountId: 'fake-a', answer: '例答', conversationId: 'fake-chat',
    citations: [{ sourceId, number: 3, text: '摘录' }] });
  assert.deepEqual(f.requests, [{ action: 'ask', accountId: 'fake-a', expectedIdentity: 'a'.repeat(64), notebookId: book.notebookId, question: '例题', sourceIds: [sourceId] }]);
  await assert.rejects(f.submit('ask', { ...input, accountId: 'fake-b' }), /Conflicting/);
  f.tasks.setEnabled('tool', 'notebook.ask', false);
  f.tasks.setEnabled('pool', 'notebook', false);
  assert.equal(f.access.catalog().length, 0);
  assert.equal((await f.query('task.get', { id: task.id })).result.answer, '例答');
  assert.equal((await f.submit('ask', { ...input, accountId: 'fake-a' })).id, task.id);
  f.tasks.setEnabled('pool', 'notebook', true);
  assert.equal(f.access.catalog().length, 3);
  await assert.rejects(f.submit('ask', { ...ask, requestId: 'new' }));
  assert.equal(f.requests.length, 1);
});

test('quota is separate, noBrowser forwarded, no private polling or fake numbers', async t => {
  const f = fixture(t, req => req.noBrowser ? ok(quota) : ok({ windows: [] }));
  let probes = 0;
  const watcher = watchLogins(f.home, f.store, f.gemini, { read: () => { probes++; } });
  t.after(() => watcher.close());
  const input = { accountId: book.accountId, pool: 'notebook', noBrowser: true };
  const read = async args => (await f.query('quota.status', args)).pools.notebook.accounts[0];
  const row = await read(input);
  assert.equal(row.displayName, '示例');
  assert.equal(row.windows[0].remainingPercent, 90.125);
  await watcher.check();
  assert.equal(probes, 0);
  assert.equal(watcher.list('fake-a')[0].state, 'ok');
  assert.deepEqual(f.requests, [{ action: 'quota', noBrowser: true, accountId: 'fake-a', expectedIdentity: 'a'.repeat(64) }]);
  const { args, opts } = f.launches[0];
  assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
  assert.ok(args[2].endsWith(join('direct', 'notebook_worker.py')));
  assert.equal(opts.env.GAM_HOME, f.home);
  assert.equal(Object.keys(opts.env).some(k => /^(https?|all)_proxy$/i.test(k)), false);
  assert.equal((await read({ ...input, noBrowser: false })).windows, undefined);
  for (const tool of f.access.catalog()) f.tasks.setEnabled('tool', tool.name, false);
  await read(input);
  f.tasks.setEnabled('tool', 'notebook.ask', true);
  f.tasks.setEnabled('pool', 'notebook', false);
  await read(input);
  assert.equal(f.requests.length, 2);
  assert.equal(f.store.list().length, 0);
});

test('manage, sources and studio map actions, omit request IDs, reject unsafe URLs', async t => {
  const info = { notebookId: book.notebookId, title: '例', sources: [], sourceId, status: 'ready', notebooks: [], items: [] };
  const f = fixture(t, () => ok(info), { resolveHost: async name => [{ address: '8.8.8.8' },
    { address: name === 'private.example.org' ? 'fd00::1' : '8.8.4.4' }] });
  const url = { ...book, operation: 'addUrl', url: 'https://example.org/', requestId: 'url' };
  for (const bad of ['http://example.org', 'https://localhost', 'https://127.1', 'https://user@example.org', 'https://[::1]']) {
    await assert.rejects(f.submit('sources', { ...url, url: bad }));
  }
  assert.equal((await f.run('sources', { ...url, url: 'https://private.example.org/', requestId: 'bad' })).remoteState, 'notStarted');
  for (const [tool, input] of [['manage', { operation: 'list' }], ['manage', { operation: 'create', requestId: 'new', title: '例' }],
    ['manage', { ...book, operation: 'get' }], ['sources', { ...book, operation: 'list' }],
    ['sources', { ...book, operation: 'addText', title: '例', text: '内容', requestId: 'add' }],
    ['sources', url], ['studio', { ...book, operation: 'list' }]]) {
    assert.equal((await f.run(tool, input)).status, 'succeeded');
  }
  assert.deepEqual(f.requests.map(r => r.action), ['notebookList', 'notebookCreate', 'notebookGet', 'sourceList', 'sourceText', 'sourceUrl', 'studioList']);
  assert.equal(f.requests[0].limit, 20);
  assert.ok(f.requests.every(r => !r.requestId && !r.operation && r.accountId === 'fake-a'));
});

test('only a vetted local source is staged and no source path crosses the worker boundary', async t => {
  let content;
  const f = fixture(t, req => {
    content = readFileSync(join(req.stagingDir, req.filename), 'utf8');
    return ok({ notebookId: req.notebookId, sourceId, title: '例', status: 'processing' });
  });
  const upload = file => f.run('sources', { ...book, file, operation: 'addFile', requestId: 'file-' + file.split(/[\\/]/).at(-1) });
  const file = join(f.root, 'notes.md');
  writeFileSync(file, '资料');
  assert.equal((await upload(file)).result.status, 'processing');
  assert.equal(content, '资料');
  assert.equal(f.requests[0].filename, 'source.txt');
  assert.equal(f.requests[0].file, undefined);
  assert.ok(!existsSync(f.requests[0].stagingDir));
  for (const [name, bytes] of [['credentials.txt', '例'], ['invalid.pdf', '例'], ['big.txt', Buffer.alloc(10485761)],
    ['bad.txt', Buffer.from([0])], ['x.png', '例']]) {
    const bad = join(f.root, name);
    writeFileSync(bad, bytes);
    assert.equal((await upload(bad)).remoteState, 'notStarted');
  }
  const link = join(f.root, 'link.md');
  linkSync(file, link);
  assert.equal((await upload(link)).remoteState, 'notStarted');
  assert.equal((await upload(join(f.home, 'accounts.json'))).remoteState, 'notStarted');
  assert.equal(f.requests.length, 1);
});

test('Studio waits in the background only for new work unless explicitly overridden', async t => {
  const f = fixture(t, () => pending);
  for (const operation of ['audio', 'slides']) {
    for (const options of [{}, { waitSeconds: 0 }, { waitSeconds: 900 }]) {
      const requestId = operation + '-' + (options.waitSeconds ?? 'default');
      await f.run('studio', { ...slides, operation, requestId, ...options });
      assert.equal(f.requests.at(-1).waitSeconds, options.waitSeconds ?? 600);
    }
  }
});

test('partial progress merges; get recovers without resubmission and a restart retains the same task', async t => {
  const f = fixture(t, (req, send) => {
    if (req.action === 'studioGet') return ok(product);
    send(sent);
    send({ event: 'submitted', artifactId });
    send(sent);
    return pending;
  });
  const task = await f.run('studio', slides);
  assert.equal(task.status, 'interrupted');
  assert.equal(task.remoteState, 'unknown');
  assert.equal(task.progress.artifactId, artifactId);
  assert.equal(task.progress.notebookId, book.notebookId);
  assert.match(task.error, /get/);
  assert.equal(f.requests[0].language, 'zh_Hans');
  assert.equal(f.requests[0].waitSeconds, 600);
  assert.equal((await f.run('studio', { ...get, download: false })).status, 'succeeded');
  assert.equal(f.requests[1].stagingDir, undefined);
  assert.equal(f.requests[1].waitSeconds, 0);
  f.tasks.close();
  const restarted = createTasks(f.store, f.home, f.gemini, f.access);
  assert.equal((await restarted.submit('notebook.studio', slides)).id, task.id);
  assert.equal(restarted.getTask(task.id).progress.artifactId, artifactId);
  restarted.close();
  assert.deepEqual(f.requests.map(r => r.action), ['studioSlides', 'studioGet']);
});

test('an announced artifact frees the queue; abort keeps the receipt, no cross-account retry', async t => {
  const f = fixture(t, (req, send) => {
    if (req.action === 'ask') return ok({ notebookId: req.notebookId, answer: '回答', citations: [] });
    send(sent);
    send({ event: 'submitted', artifactId });
  });
  const task = await f.submit('studio', { ...slides, operation: 'audio', language: 'en', waitSeconds: 900 });
  await until(() => f.tasks.getTask(task.id).progress?.artifactId);
  assert.equal((await f.run('ask', ask)).status, 'succeeded');
  assert.equal(f.tasks.cancel(task.id).progress.artifactId, artifactId);
  assert.equal(f.tasks.getTask(task.id).remoteState, 'unknown');
  assert.deepEqual(f.requests.map(r => r.action), ['studioAudio', 'ask']);
  await until(() => !existsSync(f.requests[0].stagingDir));
});

test('timeout and false notStarted after submission stay unknown', async t => {
  let n = 0;
  const f = fixture(t, (req, send) => {
    send(sent);
    if (n++) return { ok: false, error: { code: 'VERIFICATION_REQUIRED', remoteState: 'notStarted' } };
  }, { timeoutMs: 100 });
  for (const requestId of ['timeout', 'verify']) {
    const task = await f.run('ask', { ...ask, requestId });
    assert.equal(task.status, 'interrupted');
    assert.equal(task.remoteState, 'unknown');
  }
  assert.equal(f.requests.length, 2);
});

function m4a() {
  const box = (name, data) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data]);
    bytes.writeUInt32BE(bytes.length);
    return bytes;
  };
  const handler = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('soun')]));
  return Buffer.concat([box('ftyp', Buffer.from('M4A     ')), box('moov', box('trak', box('mdia', handler))),
    box('mdat', Buffer.alloc(32))]);
}
function wav() {
  const bytes = Buffer.alloc(60);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(8000, 28); bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34); bytes.write('data', 36); bytes.writeUInt32LE(16, 40);
  return bytes;
}

test('get only publishes verified PDF, M4A and WAV artifacts; links, bad names and sizes fail completed', async t => {
  let file, data, link;
  const f = fixture(t, req => {
    const path = join(req.stagingDir, file.name);
    if (link) linkSync(link, path);
    else if (!file.name.includes('/')) writeFileSync(path, data);
    return ok({ ...product, kind: file.name.startsWith('overview') ? 'audio' : 'slides', file, url: 'omit' });
  });
  for (const [name, mimeType, bytes] of [['slides.pdf', 'application/pdf', pdf],
    ['overview.m4a', 'audio/mp4', m4a()], ['overview.wav', 'audio/wav', wav()]]) {
    data = bytes;
    file = { name, mimeType, sizeBytes: data.length, url: 'omit' };
    const task = await f.run('studio', get);
    assert.equal(task.status, 'succeeded', task.error);
    assert.deepEqual(readFileSync(task.result.artifacts[0].path), bytes);
    assert.ok(!JSON.stringify(task.result).includes('omit'));
    assert.equal(task.result.file, undefined);
  }
  data = pdf;
  for (const patch of [{ name: '../slides.pdf' }, { name: 'other.pdf' }, { sizeBytes: 1 },
    { sizeBytes: 300000000 }, { mimeType: 'audio/wav' }, { sha256: 'wrong' }, { name: 'overview.wav', mimeType: 'audio/wav' }, {}]) {
    file = { name: 'slides.pdf', mimeType: 'application/pdf', sizeBytes: data.length, ...patch };
    if (!Object.keys(patch).length) {
      link = join(f.root, 'outside.pdf');
      writeFileSync(link, data);
    }
    const task = await f.run('studio', get);
    assert.equal(task.status, 'failed');
    assert.equal(task.remoteState, 'completed');
    assert.equal(task.progress.artifactId, artifactId);
    assert.match(task.error, /DOWNLOAD_FAILED.*get/);
    assert.ok(!existsSync(join(f.home, 'artifacts', task.id)));
  }
  assert.ok(f.requests.every(r => r.action === 'studioGet' && r.download === true));
  assert.deepEqual(readdirSync(join(f.home, 'direct', 'staging')), []);
});

test('a redirected staging parent is refused before a worker starts', async t => {
  const f = fixture(t, () => ok(product));
  mkdirSync(join(f.home, 'direct'));
  const outside = join(f.root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(f.home, 'direct', 'staging'), 'junction');
  assert.equal((await f.run('studio', slides)).remoteState, 'notStarted');
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(f.requests.length, 0);
});

test('ask carries the scoped conversation and citation offsets, never accepts a different notebook or source', async t => {
  const conversationId = 'fake-chat';
  const citation = { sourceId, number: 2, startChar: 10, endChar: 13 };
  const f = fixture(t, req => ok({ notebookId: req.question === 'wrong' ? 'other' : req.notebookId, conversationId,
    answer: '答 https://example.org/?signed=omit', citations: [citation] }));
  const input = { ...ask, conversationId, sourceIds: [sourceId] };
  const task = await f.run('ask', input);
  assert.deepEqual(task.result.citations, [citation]);
  assert.equal(f.requests[0].conversationId, conversationId);
  assert.ok(!task.result.answer.includes('omit'));
  for (const patch of [{ requestId: 'book', question: 'wrong' }, { requestId: 'source', sourceIds: ['other'] }]) {
    assert.equal((await f.run('ask', { ...input, ...patch })).status, 'interrupted');
  }
});

test('a malformed success cannot complete a pending artifact, or replace its ID', async t => {
  const f = fixture(t, (req, send) => {
    send({ ...sent, artifactId });
    if (req.action === 'studioAudio') send({ ...sent, artifactId: 'other' });
    return ok({ ...product, status: 'processing' });
  });
  for (const input of [slides, { ...slides, operation: 'audio', requestId: 'audio' }]) {
    const task = await f.run('studio', input);
    assert.equal(task.status, 'interrupted');
    assert.equal(task.progress.artifactId, artifactId);
    assert.match(task.error, /get/);
  }
});

test('an in-flight shutdown retains IDs for a new read-only get', async t => {
  const f = fixture(t, (req, send) => {
    if (req.action === 'studioGet') return ok(product);
    send({ ...sent, artifactId });
  });
  const task = await f.submit('studio', slides);
  await until(() => f.tasks.getTask(task.id).progress?.artifactId);
  f.tasks.close();
  await until(() => !existsSync(f.requests[0].stagingDir));
  const restarted = createTasks(f.store, f.home, f.gemini, f.access);
  const prior = await restarted.submit('notebook.studio', slides);
  assert.equal(prior.id, task.id);
  assert.equal(prior.status, 'interrupted');
  assert.equal(prior.remoteState, 'unknown');
  const read = await restarted.submit('notebook.studio', { ...get, artifactId: prior.progress.artifactId, download: false });
  await until(() => restarted.getTask(read.id).status === 'succeeded');
  restarted.close();
  assert.deepEqual(f.requests.map(r => r.action), ['studioSlides', 'studioGet']);
});

const readyReceipt = { ...sent, artifactId, ready: true };

test('IDs echoed by preflight or an error do not constitute a submission', async t => {
  const f = fixture(t, req => ({ ok: false, error: { code: 'INVALID_REQUEST', remoteState: 'notStarted',
    notebookId: req.notebookId, ...(req.artifactId && { artifactId: req.artifactId }) } }));
  for (const [name, input] of [['ask', ask], ['studio', slides], ['studio', get]]) {
    const task = await f.run(name, input);
    assert.equal(task.remoteState, 'notStarted');
    assert.equal(task.progress, undefined);
  }
});

for (const stop of ['cancel', 'timeout', 'exit', 'restart']) {
  test('ready survives ' + stop + ' during download without claiming local success', async t => {
    const f = fixture(t, (req, send, exit) => {
      if (req.download === false) return ok(product);
      send({ ...sent, artifactId });
      send(readyReceipt);
      send(sent);
      if (stop === 'exit') exit();
    }, { timeoutMs: stop === 'timeout' ? 500 : 10000 });
    const input = stop === 'exit' ? { ...get, requestId: 'read' } : slides;
    const { id } = await f.submit('studio', input);
    await until(() => f.tasks.getTask(id).progress?.ready);
    if (stop === 'cancel') f.tasks.cancel(id);
    if (stop === 'restart') f.tasks.close();
    await until(() => f.tasks.getTask(id).status === 'interrupted');
    const prior = f.tasks.getTask(id);
    assert.equal(prior.remoteState, 'completed');
    assert.equal(prior.result, undefined);
    assert.equal(prior.progress.ready, true);
    if (stop === 'timeout') {
      assert.match(prior.error, /WORKER_TIMEOUT/);
      assert.equal(prior.recovery.state, 'fetching');
    }
    assert.equal(prior.progress.artifactId, artifactId);
    assert.equal(prior.progress.notebookId, book.notebookId);
    assert.equal(Boolean(prior.progress.submittedAt), input === slides);
    assert.match(prior.progress.next, /get/);
    await until(() => !existsSync(f.requests[0].stagingDir));
    const tasks = stop === 'restart' ? createTasks(f.store, f.home, f.gemini, f.access) : f.tasks;
    assert.equal((await tasks.submit('notebook.studio', input)).id, id);
    const fetch = await tasks.submit('notebook.studio', { ...get, download: false });
    await until(() => tasks.getTask(fetch.id).status === 'succeeded');
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].action, 'studioGet');
    if (stop === 'restart') tasks.close();
  });
}

test('restart only preserves explicit Studio readiness with both IDs, never other pools', t => {
  const store = createStore(':memory:', []);
  t.after(() => store.close());
  const row = { tool: 'notebook.studio', createdAt: new Date().toISOString(), accountId: 'fake-a',
    status: 'running', progress: readyReceipt };
  const variants = [{}, { tool: 'flow.video' }, { tool: 'gemini.video' }, { tool: 'notebook.ask' },
    { progress: { ...sent, ready: true } }, { progress: { ...readyReceipt, ready: 'true' } }, { status: 'queued' }];
  variants.forEach((patch, i) => store.save({ ...row, ...patch, id: String(i) }));
  store.interrupt();
  assert.deepEqual(variants.map((_, i) => store.get(String(i)).remoteState),
    ['completed', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'notStarted']);
});

test('256-character remote IDs, language aliases and operation-specific fields reach the worker correctly', async t => {
  const long = 'a'.repeat(256);
  const f = fixture(t, req => req.action === 'ask'
    ? ok({ notebookId: long, conversationId: long, answer: '例', citations: [{ sourceId: long }] })
    : ok({ ...product, notebookId: long, artifactId: long }));
  const studio = f.store.getTool('notebook.studio').inputSchema;
  const question = f.store.getTool('notebook.ask').inputSchema;
  const input = { ...ask, notebookId: long, sourceIds: [long], conversationId: long };
  assert.equal((await f.run('ask', input)).status, 'succeeded');
  assert.equal((await f.run('studio', { ...get, notebookId: long, artifactId: long, download: false })).status, 'succeeded');
  for (const patch of [{ notebookId: long + 'a' }, { conversationId: long + 'a' }, { sourceIds: [long + 'a'] },
    { accountId: long.slice(0, 129) }, { waitSeconds: 1 }]) assert.equal(question.safeParse({ ...input, ...patch }).success, false);
  for (const invalid of [{ ...get, artifactId: long + 'a' }, { ...slides, download: 'false' }, { ...get, language: 'en' },
    { ...get, expectedSourceIds: [sourceId] },
    { ...slides, language: 'xx' }, { ...get, instructions: 'bad' }, { ...slides, later: true }]) {
    assert.equal(studio.safeParse(invalid).success, false);
  }
  for (const [language, expected] of [['ZH-cn', 'zh_Hans'], ['zh-TW', 'zh_Hant'], ['es-419', 'es_419'], ['pt-br', 'pt_BR']]) {
    await f.run('studio', { ...slides, requestId: language, notebookId: long, language, instructions: '提纲', sourceIds: [long] });
    const req = f.requests.at(-1);
    assert.equal(req.language, expected);
    assert.equal(req.instructions, '提纲');
    assert.deepEqual(req.sourceIds, [long]);
  }
});
