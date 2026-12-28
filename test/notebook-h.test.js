import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { exampleInput } from '../src/cli-help.js';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { onboarding } from '../src/login-tool.js';
import { createMcpHandler } from '../src/mcp.js';
import { mapPage } from '../src/notebook-map.js';
import { attachTable } from '../src/notebook-table.js';
import { createNotebookTools } from '../src/notebook.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');
const book = { accountId: 'example', notebookId: 'test-book' };
const sourceIds = ['00000000-0000-0000-0000-000000000001'];

function service(t, spawnProcess, persistent = false) {
  const home = mkdtempSync(join(tmpdir(), 'nb-h-'));
  const bind = digit => writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: book.accountId, identity: digit.repeat(64), enabled: true, transport: 'gemini-webapi' },
  ] }));
  bind('a');
  const gemini = { dedicated: () => true, occupy: (_, work) => work() };
  const tools = createNotebookTools(home, gemini, { spawnProcess });
  const db = persistent ? join(home, 'test.sqlite') : ':memory:';
  let store = createStore(db, tools);
  const access = onboarding(home, store);
  let tasks = createTasks(store, home, gemini, access);
  function restart() {
    tasks.close();
    store.close();
    store = createStore(db, tools);
    store.interrupt();
    tasks = createTasks(store, home, gemini, onboarding(home, store));
    return tasks;
  }
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return { tasks, access, bind, tools, store, restart };
}

test('Notebook MCP tasks through SDK 0.8.7 to simulated HTTP, including read-only legacy tables', {
  skip: !existsSync(python) && 'Set GAM_DIRECT_PYTHON to the pinned environment', timeout: 120000,
}, async t => {
  const calls = [];
  const { tasks, access, store } = service(t, (exe, args, opts) => {
    const child = spawn(exe, ['-I', '-B', join(import.meta.dirname, 'notebook-h-wire.py')], opts);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (line, ...rest) => {
      calls.push(JSON.parse(line).action);
      return end(line, ...rest);
    };
    return child;
  });
  const mcp = createMcpHandler({ listTools: access.catalog, submit: tasks.submit, getTask: tasks.getTask });
  const token = randomUUID();
  const server = createServer(createHandler({ store, tasks, mcp, token }));
  await listenLoopback(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  async function run(name, params) {
    const input = { ...book, ...params, requestId: params.requestId ?? 'example-' + (params.operation ?? 'ask') };
    const tool = 'notebook.' + name;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input } }),
    });
    const { result, error } = await response.json();
    assert.ok(result && !result.isError, JSON.stringify(error ?? result));
    const { id } = JSON.parse(result.content[0].text);
    let row;
    do { await delay(20); row = tasks.getTask(id); } while (['queued', 'running'].includes(row.status));
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal((await tasks.submit(tool, input)).id, id);
    return row.result;
  }
  const ask = await run('ask', { question: 'Example?', outputFormat: 'csv', sourceIds });
  assert.equal(ask.table.ok, true, JSON.stringify(ask));
  assert.equal(readFileSync(ask.artifacts[0].path, 'utf8'), '\ufeff"地区","数值","引用"\r\n"East","128","[1]"\r\n');
  const started = await run('sources', { operation: 'researchStart', mode: 'fast', query: 'example topic' });
  const researchId = started.researchId;
  const status = await run('sources', { operation: 'researchStatus', researchId });
  assert.equal(status.status, 'completed');
  const imported = await run('sources', { operation: 'researchImport', researchId, resultIds: [status.results[0].resultId] });
  assert.deepEqual(imported.sourceIds, ['example-added']);
  const deep = await run('sources', { operation: 'researchStart', query: 'example topic', mode: 'deep',
    requestId: 'example-deep' });
  const report = await run('sources', { operation: 'researchStatus', researchId: deep.researchId,
    requestId: 'example-deep-status' });
  assert.equal(report.report, 'example report');
  assert.equal(report.untrusted, true);
  const revised = await run('studio', { operation: 'reviseSlide', page: 2, instructions: 'Example',
    artifactId: 'deck', format: 'pptx', waitSeconds: 3 });
  assert.equal(revised.artifactId, 'revised');
  assert.equal(revised.artifacts[0].filename, 'slides.pptx');
  const quiz = await run('studio', { operation: 'quiz', sourceIds });
  assert.equal(JSON.parse(readFileSync(quiz.artifacts[0].path)).questions[0].answerOptions[0].text, '4');
  const cards = await run('studio', { operation: 'flashcards', sourceIds });
  assert.deepEqual(JSON.parse(readFileSync(cards.artifacts[0].path)).cards, [{ front: '2+2?', back: '4' }]);
  const batch = await run('studio', { operation: 'downloadAll', limit: 3 });
  assert.equal(batch.downloaded, 3, JSON.stringify(batch.items));
  assert.equal(readFileSync(batch.artifacts[2].path, 'utf8'), '\ufeff"name","value"\r\n"a,b","\'=1+2"\r\n');
  assert.deepEqual(calls, ['ask', 'researchStart', 'researchStatus', 'researchImport',
    'researchStart', 'researchStatus', 'studioReviseSlide',
    'studioQuiz', 'studioFlashcards', 'studioList', 'studioGet', 'studioGet', 'studioGet']);
});

function fixture(t, reply, persistent = false) {
  const requests = [];
  const api = service(t, () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.kill = () => child.stdout.end(() => setImmediate(() => child.emit('close')));
    child.stdin.once('data', data => {
      const request = JSON.parse(data);
      requests.push(request);
      const send = message => child.stdout.write(JSON.stringify(message) + '\n');
      const result = reply(request, send);
      if (result !== undefined) send({ ok: true, result });
      child.kill();
    });
    return child;
  }, persistent);
  async function finish(tool, input) {
    const { id } = await api.tasks.submit('notebook.' + tool, input);
    let row;
    do { await delay(5); row = api.tasks.getTask(id); } while (['queued', 'running'].includes(row.status));
    return row;
  }
  return { ...api, requests, finish };
}

test('contracts expose only supported combinations and all Notebook CLI examples validate', t => {
  const { tools } = fixture(t, () => assert.fail());
  for (const tool of tools) for (const name of tool.operations) {
    tool.inputSchema.parse(exampleInput(tool.name, name));
  }
  const studio = tools.find(tool => tool.name === 'notebook.studio').inputSchema;
  for (const bad of [{ operation: 'dataTable' }, { operation: 'report', reportType: 'custom' },
    { operation: 'quiz', format: 'pdf' }, { operation: 'downloadAll', limit: 21 },
    { operation: 'reviseSlide', artifactId: 'example', page: 0, instructions: '修改' },
    { operation: 'get', artifactId: 'example', format: 'pdf', interactive: false }]) {
    assert.equal(studio.safeParse({ ...book, requestId: 'example', ...bad }).success, false);
  }
  for (const reportType of ['briefingDoc', 'studyGuide', 'blogPost', 'conceptExplanation', 'custom']) {
    studio.parse({ ...book, operation: 'report', requestId: 'example', reportType, instructions: '示例' });
  }
});

test('quota projects only unique valid Google estimates without SDK internals', async t => {
  const stamp = new Date().toISOString();
  const item = { operation: 'ask', percent: 0.2, sufficient: false, extra: 'hidden' };
  const f = fixture(t, () => ({ observedAt: stamp, windows: ['5h', 'week'].map(kind =>
    ({ kind, remainingPercent: 80, resetAt: stamp })), estimates: [item, null, { ...item, operation: 'unknown' },
    { ...item, operation: 'quiz' }, { ...item, operation: 'quiz', percent: 0 },
    { ...item, operation: 'video', percent: 101 }, { ...item, operation: 'report', sufficient: 1 }] }));
  const [result] = await f.tools[0].poolQuota();
  assert.deepEqual(result.estimates, [{ operation: 'ask', percent: 0.2, sufficient: false }]);
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
});

test('title matches never resolve by guessing and local favorites do not survive account replacement', async t => {
  const entry = { notebookId: book.notebookId, title: 'Example' };
  const f = fixture(t, req => req.action === 'notebookList' ? { total: 2, notebooks: [entry] } : { ...entry, sources: [] });
  const { accountId } = book;
  const list = async () => (await f.finish('manage', { accountId, operation: 'favorites' })).result.notebooks;
  const search = await f.finish('manage', { accountId, operation: 'search', query: 'Example', limit: 1 });
  assert.equal(search.result.ambiguous, true);
  assert.equal(f.requests[0].query, 'Example');
  assert.equal((await f.finish('manage', { ...book, operation: 'favorite', requestId: 'add' })).result.favorite, true);
  assert.deepEqual(await list(), [entry]);
  f.bind('b');
  assert.deepEqual(await list(), []);
  f.bind('a');
  assert.deepEqual(await list(), [entry]);
  await f.finish('manage', { ...book, operation: 'unfavorite', requestId: 'remove' });
  assert.deepEqual(await list(), []);
});

test('QNA preserves original answers and receipts when the CSV cannot be verified, never resubmits', async t => {
  const answer = '地区,数值,引用\nEast,10,[1]';
  const f = fixture(t, (req, send) => {
    send({ event: 'submitted', notebookId: req.notebookId, conversationId: 'example-chat' });
    return { notebookId: req.notebookId, conversationId: 'example-chat', answer,
      citations: [{ sourceId: sourceIds[0], number: 1, text: 'East 100' }] };
  });
  const input = { ...book, question: '地区和数值', sourceIds, requestId: 'csv', outputFormat: 'csv' };
  const task = await f.finish('ask', input);
  assert.equal(task.status, 'failed');
  assert.equal(task.remoteState, 'completed');
  assert.equal(task.progress.answer, answer);
  assert.equal(task.progress.table.ok, false);
  assert.equal(task.progress.conversationId, 'example-chat');
  assert.equal((await f.finish('ask', input)).id, task.id);
  assert.equal(f.requests.length, 1);
  assert.ok(!('outputFormat' in f.requests[0]));
  const plain = await f.finish('ask', { ...book, requestId: 'plain', question: input.question });
  assert.equal(plain.result.answer, answer);
  assert.equal(f.requests[1].question, input.question);
  assert.ok(!plain.result.table);
});

test('CSV handles quotes, multiline cells and neutralizes formula prefixes; rejects HTML and malformed rows', () => {
  const answer = '对象,属性,引用\r\n"图""一,\n甲",\u200b＝1+2,[1]';
  const data = { conversationId: 'example', answer, citations: [{ number: 1, text: '图"一,\n甲 \u200b＝1+2' }] };
  let file;
  attachTable(data, (name, bytes) => { file = bytes.toString(); return name; });
  assert.equal(file, '\ufeff"对象","属性","引用"\r\n"图""一,\n甲","\'\u200b＝1+2","[1]"\r\n');
  for (const bad of ['<script>alert(1)</script>', 'a,b,引用\n甲,乙', 'a,b,引用\n"甲,乙,[1]', 'a,b,引用\n甲,乙,[5]',
    'a,b,引用\n甲,乙,[1]\n', 'a,b,引用\n"甲"乙,乙,[1]', 'a,b,引用']) {
    const result = { answer: bad, citations: data.citations, conversationId: 'example' };
    attachTable(result, () => assert.fail());
    assert.equal(result.table.ok, false);
    assert.ok(!result.artifacts);
  }
});

test('batch skips unready entries, keeps successful files and stops on permission errors', async t => {
  const items = ['pending', 'first', 'broken', 'next', 'denied', 'skipped'].map(artifactId => ({
    artifactId, kind: 'report', status: artifactId === 'pending' ? 'in_progress' : 'ready',
  }));
  const f = fixture(t, (req, send) => {
    if (req.action === 'studioList') return { ...book, items };
    assert.equal(req.expectedKind, 'report');
    if (req.artifactId === 'denied') {
      send({ ok: false, error: { code: 'PERMISSION_DENIED', remoteState: 'notStarted' } });
      return;
    }
    writeFileSync(join(req.stagingDir, 'report.md'), 'ok');
    return { ...book, artifactId: req.artifactId, kind: 'report', status: 'ready',
      file: { name: req.artifactId === 'broken' ? '../report.md' : 'report.md', sizeBytes: 2, mimeType: 'text/markdown' } };
  });
  const { result } = await f.finish('studio', { ...book, operation: 'downloadAll' });
  assert.deepEqual(result.items.map(item => item.status), ['downloaded', 'failed', 'downloaded', 'failed', 'skipped']);
  assert.deepEqual(result.artifacts.map(file => file.filename), ['1-report.md', '3-report.md']);
  assert.equal(result.ok, false);
  assert.equal(result.sizeBytes, 4);
  assert.equal(f.requests.length, 5);
});

test('map JSON stays byte-identical; only fixed offline code can render text, fold and export all lines', async t => {
  const hostile = '</main><script>alert("example")</script>';
  const long = '中英文混排Example🧭'.repeat(750);
  const bytes = Buffer.from(JSON.stringify({ name: 'Root', children: [{ name: hostile, children: [{ name: long }] }] }));
  const f = fixture(t, req => {
    writeFileSync(join(req.stagingDir, 'mind-map.json'), bytes);
    return { ...book, artifactId: 'example-map', kind: 'mindMap', status: 'ready',
      file: { name: 'mind-map.json', sizeBytes: bytes.length, mimeType: 'application/json' } };
  });
  const input = { ...book, operation: 'get', artifactId: 'example-map' };
  const json = await f.finish('studio', { ...input, interactive: false });
  assert.equal(json.result.artifacts.length, 1);
  assert.deepEqual(readFileSync(json.result.artifacts[0].path), bytes);
  const task = await f.finish('studio', input);
  const html = readFileSync(task.result.artifacts[1].path, 'utf8');
  assert.equal(html, mapPage(bytes).toString());
  assert.ok(!html.includes(hostile));
  assert.doesNotMatch(html, /innerHTML|https?:|<script src|eval\(/);
  const script = html.match(/<script>([^]*?)<\/script>/)[1];
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(html.includes("script-src 'sha256-" + hash + "'"));
  const draws = [], downloads = [], details = [];
  const ctx = { fillRect() {}, measureText: text => ({ width: text.length * 20 }), fillText: text => draws.push(text) };
  const element = tag => {
    const box = {
      children: [], append(child) { this.children.push(child); }, get firstChild() { return this.children[0]; },
      addEventListener() {}, querySelectorAll: () => details, getContext: () => ctx,
      toBlob(callback, type) { assert.equal(type, 'image/png'); callback({}); },
      click() { downloads.push(this.download); },
    };
    if (tag === 'details') details.push(box);
    return box;
  };
  const main = element('main');
  main.textContent = html.match(/<main hidden>([^<]*)<\/main>/)[1];
  const elements = { main, '#save': {}, '#expand': {}, '#fold': {}, '#page': { value: 1 }, output: {} };
  runInNewContext(script, { document: { createElement: element, querySelector: selector => elements[selector] },
    atob, TextDecoder, URL: { createObjectURL: () => 'blob:example' }, setTimeout() {} });
  elements['#fold'].onclick();
  elements['#save'].onclick();
  assert.deepEqual(draws, ['Root']);
  draws.length = 0;
  elements['#expand'].onclick();
  elements['#save'].onclick();
  elements['#save'].onclick();
  assert.deepEqual(downloads, ['mind-map.png', 'mind-map-1.png', 'mind-map-2.png']);
  assert.equal(draws.join(''), 'Root' + hostile + long);
});

for (const operation of ['quiz', 'flashcards', 'reviseSlide']) {
  test(operation + ' resumes on the original binding with only a read of the new artifact', async t => {
    const kind = operation === 'reviseSlide' ? 'slides' : operation;
    const ids = { notebookId: book.notebookId, artifactId: 'example-new' };
    const f = fixture(t, (req, send) => {
      if (req.action === 'studioGet') return { ...ids, kind, status: 'ready' };
      send({ event: 'submitted', ...ids });
      send({ ok: false, error: { ...ids, code: 'NOT_READY', remoteState: 'unknown' } });
    });
    const input = { ...book, operation, requestId: 'example-' + operation, waitSeconds: 0, download: false,
      ...(kind === 'slides' ? { page: 2, artifactId: 'example-old', instructions: '修订', format: 'pptx' } : { sourceIds }) };
    const task = await f.finish('studio', input);
    assert.equal(task.status, 'interrupted');
    assert.equal(task.progress.artifactId, ids.artifactId);
    f.tasks.watchPending({ everyMs: 20, delayFor: () => 0 });
    for (let i = 0; i < 150 && f.tasks.getTask(task.id).status === 'interrupted'; i++) await delay(10);
    const final = await f.tasks.submit('notebook.studio', input);
    assert.equal(final.id, task.id);
    assert.equal(final.status, 'succeeded', final.error);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1], { ...book, ...ids, action: 'studioGet', waitSeconds: 0, download: false,
      noBrowser: true, expectedKind: kind, expectedIdentity: 'a'.repeat(64),
      ...(kind === 'slides' ? { format: 'pptx', requireRevisionReceipt: true } : { expectedSourceIds: sourceIds }) });
  });
}

test('a fabricated row cannot borrow its number from a different record in the same cited passage', () => {
  const row = { answer: '区域,数量,引用\nA,22,[1]', conversationId: 'example-chat',
    citations: [{ number: 1, text: 'A 11；B 22' }] };
  attachTable(row, () => assert.fail());
  assert.equal(row.table.code, 'UNVERIFIED_CSV');
});

test('no partial map publication when aggregate size overflows and an empty quiz is refused', async t => {
  const written = [];
  const f = fixture(t, req => {
    const quiz = req.artifactId === 'example-quiz';
    const name = quiz ? 'quiz.json' : 'mind-map.json';
    const bytes = Buffer.from(quiz ? '{"questions":[]}' : '{"name":"Main","children":[{"name":"Child"}]}');
    writeFileSync(join(req.stagingDir, name), bytes);
    return { ...book, artifactId: req.artifactId, kind: quiz ? 'quiz' : 'mindMap', status: 'ready',
      file: { name, mimeType: 'application/json', sizeBytes: bytes.length } };
  });
  const studio = f.tools.find(tool => tool.name === 'notebook.studio');
  for (const [artifactId, code] of [['example-quiz', 'DOWNLOAD_FAILED'], ['example-map', 'SIZE_LIMIT']]) {
    await assert.rejects(studio.execute({ ...book, operation: 'get', artifactId }, {
      accountId: book.accountId, remainingBytes: 100, writeArtifact: name => written.push(name),
    }), { code, remoteState: 'completed' });
  }
  assert.deepEqual(written, []);
});

test('a batch stops if the owner changes after listing and reports every attempt', async t => {
  const f = fixture(t, (req, send) => {
    if (req.action === 'studioList') return { ...book, items: ['one', 'two'].map(artifactId => ({
      artifactId, kind: 'report', status: 'ready',
    })) };
    f.bind('b');
    send({ ok: false, error: { code: 'BINDING_CHANGED', remoteState: 'notStarted' } });
  });
  const task = await f.finish('studio', { ...book, operation: 'downloadAll' });
  assert.equal(task.status, 'failed');
  assert.deepEqual(task.progress.items.map(row => row.status), ['failed', 'skipped']);
  assert.deepEqual(f.requests.map(req => req.action), ['studioList', 'studioGet']);
});

test('CSV requires complete signed numbers, grouped digits, decimals and exponents from the cited text', () => {
  function accepted(source, value) {
    const result = { conversationId: 'example', answer: '地区,降雨量,引用\n甲地,"' + value + '",[1]',
      citations: [{ number: 1, text: '甲地降雨量' + source + '毫米' }] };
    attachTable(result, name => name);
    return result.table.ok;
  }
  for (const [original, fragments] of [
    ['1,200', ['1', '200', '1,20']], ['1,234,567.89', ['1,234', '1,234,567', '1,234,567.8']],
    ['-12.50', ['12.50', '-12', '-12.5', '50']], ['− 25', ['25']], ['负3.5', ['3.5', '负3']], ['＋２３．４', ['２３', '＋２３']],
    ['.75', ['75']], ['0.009', ['0', '0.00']], ['1\u202f000', ['1']], ['4.2e-3', ['4.2', '-3']],
  ]) {
    for (const fragment of fragments) assert.equal(accepted(original, fragment), false, original + ' → ' + fragment);
    assert.equal(accepted(original, original), true, original);
  }
});

test('favorites distinguish loss of one book, missing books and global permission or identity errors', async t => {
  const ids = ['former', 'deleted', 'kept'];
  let mode = 'setup';
  const f = fixture(t, (req, send) => {
    const fail = code => { send({ ok: false, error: { code, remoteState: 'notStarted' } }); };
    if (req.action === 'notebookList') {
      assert.equal(req.accountId, book.accountId);
      assert.equal(req.limit, 1);
      if (mode === 'global') return fail('PERMISSION_DENIED');
      return { notebooks: [{ notebookId: 'kept', title: 'Example' }] };
    }
    if (mode === 'identity') return fail('BINDING_CHANGED');
    if (mode !== 'setup' && req.notebookId === 'former') return fail('PERMISSION_DENIED');
    if (mode !== 'setup' && req.notebookId === 'deleted') return fail('NOT_FOUND');
    return { notebookId: req.notebookId, title: 'Example', sources: [] };
  });
  for (const notebookId of ids) {
    const task = await f.finish('manage', { ...book, notebookId, operation: 'favorite', requestId: notebookId });
    assert.equal(task.status, 'succeeded');
  }
  const list = () => f.finish('manage', { accountId: book.accountId, operation: 'favorites' });
  mode = 'local';
  const local = await list();
  assert.equal(local.status, 'succeeded', local.error);
  assert.deepEqual(local.result.notebooks, [
    { notebookId: 'former', unavailable: true, reason: 'accessDenied' },
    { notebookId: 'deleted', unavailable: true, reason: 'notFound' },
    { notebookId: 'kept', title: 'Example' },
  ]);
  mode = 'global';
  const global = await list();
  assert.equal(global.status, 'failed');
  assert.match(global.error, /PERMISSION_DENIED/);
  mode = 'identity';
  const identity = await list();
  assert.equal(identity.status, 'failed');
  assert.match(identity.error, /BINDING_CHANGED/);
});

test('new quizzes require one correct choice; explicit legacy multiple-select retains multiple answers', async t => {
  let marked = false;
  const f = fixture(t, req => {
    const question = { question: 'Example?', answerOptions: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: true }],
      ...(marked && { questionType: 'MULTIPLE_SELECT' }) };
    const data = Buffer.from(JSON.stringify({ questions: [question] }));
    writeFileSync(join(req.stagingDir, 'quiz.json'), data);
    return { ...book, kind: 'quiz', artifactId: 'example-quiz', status: 'ready',
      file: { name: 'quiz.json', mimeType: 'application/json', sizeBytes: data.length } };
  });
  const get = { ...book, operation: 'get', artifactId: 'example-quiz' };
  const generate = requestId => f.finish('studio', { ...book, operation: 'quiz', requestId });
  assert.equal((await generate('single')).status, 'failed');
  assert.equal((await f.finish('studio', get)).status, 'failed');
  marked = true;
  assert.equal((await generate('marked')).status, 'failed');
  const studio = f.tools.find(tool => tool.name === 'notebook.studio');
  await assert.rejects(studio.execute(get, { accountId: book.accountId, recovering: true, noBrowser: true,
    expectedKind: 'quiz', writeArtifact: () => assert.fail() }), { code: 'DOWNLOAD_FAILED' });
  const legacy = await f.finish('studio', get);
  assert.equal(legacy.status, 'succeeded');
  assert.equal(JSON.parse(readFileSync(legacy.result.artifacts[0].path)).questions[0].questionType, 'MULTIPLE_SELECT');
});

test('CSV anchors each record locally within one multi-sentence citation', () => {
  const header = '名称,数量,株数,引用\n';
  function verified(answer, text) {
    const result = { answer: header + answer, conversationId: 'example-chat', citations: [{ number: 1, text }] };
    let writes = 0;
    attachTable(result, name => { writes++; return name; });
    assert.equal(writes, Number(result.table.ok));
    return result.table.ok;
  }
  const row = '甲箱,120,8,[1]';
  assert.ok(verified(row, '甲箱每天120毫升。第七天出苗8株。'));
  assert.ok(verified(row, '甲箱每天120毫升。甲箱出苗8株。'));
  const rows = '甲箱,180,11,[1]\n乙箱,150,9,[1]\n丙箱,120,8,[1]';
  const gap = length => '毫升。第七天' + '，观察记录明确显示，'.slice(0, length - 8) + '出苗';
  assert.deepEqual([14, 17, 15].map(n => gap(n).length), [14, 17, 15]);
  const text = ('先介绍甲箱、乙箱、丙箱。各箱逐日观察。甲箱每天180' + gap(14) + '11株。乙箱每天150'
    + gap(17) + '9株。丙箱每天120' + gap(15) + '8株。').padEnd(452, '例');
  assert.ok(verified(rows, text));
  assert.equal(verified(rows.replace('11,', '8,'), text), false);
  assert.equal(verified(rows.replace('120,8', '150,8'), text), false);
  assert.equal(verified(rows.replace('120,8', '120,9'), text), false);
  assert.equal(verified(rows.replace('8,[1]', '8,[2]'), text), false);
  for (const tail of ['乙箱出苗8株', '第七天乙箱出苗8株', '甲箱旁的乙箱出苗8株', '另一个对象出苗8株', '第七天出苗18株',
    '第七天出苗180株，另有8株', '第七天出苗8.2株', '第七天出苗-8株', '第七天\n出苗8株', '出苗。计8株']) {
    assert.equal(verified(row, '甲箱每天120毫升。' + tail), false, tail);
  }
});

for (const code of ['RECEIPT_UNAVAILABLE', 'SOURCE_MISMATCH']) {
  test('revision readback after restart stops permanently on ' + code, async t => {
    const ids = { notebookId: book.notebookId, artifactId: 'example-new' };
    const f = fixture(t, (req, send) => {
      if (req.action === 'studioGet') {
        if (!req.requireRevisionReceipt) return { ...ids, artifactId: req.artifactId, kind: 'slides', status: 'ready' };
        send({ ok: false, error: { ...ids, code, remoteState: 'completed' } });
        return;
      }
      send({ event: 'submitted', ...ids });
      send({ ok: false, error: { ...ids, code: 'NOT_READY', remoteState: 'unknown' } });
    }, true);
    const input = { ...book, operation: 'reviseSlide', page: 1, instructions: '示例', artifactId: 'example-original',
      requestId: 'example-revision', waitSeconds: 0, download: false };
    const first = await f.finish('studio', input);
    assert.equal(first.status, 'interrupted');
    const tasks = f.restart();
    tasks.watchPending({ everyMs: 20, delayFor: () => 0 });
    for (let i = 0; i < 150 && tasks.getTask(first.id).recovery?.state !== 'gaveUp'; i++) await delay(10);
    const final = await tasks.submit('notebook.studio', input);
    assert.equal(final.id, first.id);
    assert.equal(final.recovery.state, 'gaveUp');
    assert.match(final.error, new RegExp(code));
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].requireRevisionReceipt, true);
    assert.equal(f.requests[1].expectedKind, 'slides');
    assert.equal(f.requests[1].artifactId, ids.artifactId);
    const get = { ...book, operation: 'get', artifactId: 'example-old', download: false };
    await assert.rejects(tasks.submit('notebook.studio', { ...get, requireRevisionReceipt: true }));
    const old = await tasks.submit('notebook.studio', get);
    for (let i = 0; i < 150 && tasks.getTask(old.id).status !== 'succeeded'; i++) await delay(10);
    assert.equal(tasks.getTask(old.id).status, 'succeeded');
    assert.ok(!('requireRevisionReceipt' in f.requests[2]));
    assert.equal(f.requests.length, 3);
  });
}
