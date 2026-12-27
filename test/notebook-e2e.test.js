import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNotebookTools } from '../src/notebook.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { onboarding } from '../src/login-tool.js';

const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');
const source = '00000000-0000-0000-0000-000000000001';
const book = { accountId: '示例乙', notebookId: 'test-book' };
const skip = !existsSync(python) && 'Set GAM_DIRECT_PYTHON to a synced environment';

test('Notebook tasks through the isolated worker and SDK to simulated HTTP', { skip, timeout: 180000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'nb-test-'));
  const home = mkdtempSync(join(root, 'home-'));
  const accounts = ['示例甲', '示例乙'].map((displayName, i) => ({
    id: i ? 'fake-b' : 'fake-a', displayName, enabled: true, identity: 'ab'[i].repeat(64), transport: 'gemini-webapi',
  }));
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const gemini = { dedicated: () => true, occupy: (_, run) => run() };
  const events = [];
  const requests = [];
  let mode = "normal";
  function spawnProcess(exe, args, opts) {
    assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
    assert.match(args[2], /notebook_worker\.py$/);
    const child = spawn(exe, [...args.slice(0, 2), args[2].replace(/worker\.py$/, 'e2e.py'), mode], opts);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (line, ...rest) => {
      requests.push(JSON.parse(line));
      return end(line, ...rest);
    };
    let raw = '';
    child.stdout.on('data', chunk => raw += chunk);
    child.on('close', () => events.push(...raw.trim().split('\n').filter(Boolean).map(JSON.parse)));
    return child;
  }
  const tools = createNotebookTools(home, gemini, { spawnProcess });
  const store = createStore(join(home, 'test.sqlite'), tools);
  const tasks = createTasks(store, home, gemini, onboarding(home, store));
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function finish(tool, input) {
    events.length = 0;
    const name = 'notebook.' + tool;
    const { id } = await tasks.submit(name, input);
    let row;
    do {
      await delay(30);
      row = tasks.getTask(id);
    } while (['queued', 'running'].includes(row.status));
    assert.equal((await tasks.submit(name, input)).id, id);
    assert.doesNotMatch(JSON.stringify(row), /googleusercontent|usercontent\.google\.com|fake-sid/);
    return row;
  }

  async function run(tool, input, receipt) {
    const row = await finish(tool, input);
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal(row.result.accountId, input.accountId === '示例甲' ? 'fake-a' : 'fake-b');
    assert.equal(events[0].event, 'submitted');
    assert.equal(events[1][receipt], row.result[receipt]);
    assert.ok(row.result[receipt]);
    assert.equal(events.at(-1).ok, true);
    return row.result;
  }

  const created = await run('manage', { operation: 'create', accountId: '示例甲', requestId: 'create',
    title: 'fixture' }, 'notebookId');
  assert.equal(created.title, 'fixture');
  const added = await run('sources', { ...book, operation: 'addText', requestId: 'add',
    title: 'fixture', text: 'fixture' }, 'sourceId');
  assert.equal(added.status, 'ready');
  assert.equal(added.sourceId, source);
  const file = join(root, 'notes.md');
  writeFileSync(file, '示例资料');
  const upload = await run('sources', { ...book, operation: 'addFile', requestId: 'upload', file }, 'sourceId');
  assert.equal(upload.sourceId, source);
  const answer = await run('ask', { ...book, requestId: 'ask', question: '例题', sourceIds: [source] }, 'conversationId');
  assert.equal(answer.answer, 'fixture');
  assert.equal(answer.citations[0].sourceId, source);
  for (const [operation, artifactId, mime] of [['audio', 'talk', 'audio/mp4'], ['slides', 'deck', 'application/pdf']]) {
    const result = await run('studio', { ...book, operation, requestId: operation, sourceIds: [source, source],
      instructions: '概述', language: 'zh-CN' }, 'artifactId');
    assert.deepEqual(events[2], { event: 'submitted', notebookId: book.notebookId, artifactId, ready: true });
    const [file] = result.artifacts;
    assert.equal(file.mimeType, mime);
    assert.equal(readFileSync(file.path).length, file.sizeBytes);
  }
  const slides = await finish('studio', { ...book, operation: 'get', artifactId: 'deck', requestId: 'get-pdf' });
  assert.equal(slides.status, 'succeeded', slides.error);
  assert.equal(slides.result.artifacts[0].mimeType, 'application/pdf');
  assert.equal(events[0].ready, true);
  const pending = await finish('studio', { ...book, operation: 'audio', requestId: 'no-wait',
    instructions: '概述', waitSeconds: 0 });
  assert.equal(pending.status, 'interrupted');
  assert.match(pending.error, /NOT_READY/);
  assert.equal(pending.progress.artifactId, 'talk');
  const audio = await finish('studio', { ...book, operation: 'get', requestId: 'get-audio',
    artifactId: pending.progress.artifactId });
  assert.equal(audio.status, 'succeeded', audio.error);
  assert.equal(audio.result.artifacts[0].mimeType, 'audio/mp4');
  const fetched = await finish('studio', { ...book, operation: 'get', requestId: 'read-only',
    artifactId: pending.progress.artifactId, download: false });
  assert.equal(fetched.status, 'succeeded', fetched.error);
  assert.equal(fetched.result.status, 'ready');
  assert.equal(events.length, 1);

  mode = 'metadata';
  for (const operation of ['audio', 'slides', 'report', 'video', 'infographic', 'mindMap']) {
    const result = await run('studio', { ...book, operation, requestId: 'metadata-' + operation,
      instructions: '概述', sourceIds: [source], download: false }, 'artifactId');
    assert.equal(result.kind, operation);
    assert.equal(result.status, 'ready');
    assert.equal(result.artifacts, undefined);
    assert.equal(requests.at(-1).download, false);
    assert.equal(requests.at(-1).stagingDir, undefined);
  }
  for (const [operation, mime] of [['report', 'text/markdown'], ['mindMap', 'application/json'],
    ['video', 'video/mp4'], ['infographic', 'image/png']]) {
    mode = operation;
    const result = await run('studio', { ...book, operation, requestId: operation,
      instructions: '概述', sourceIds: [source] }, 'artifactId');
    assert.equal(result.artifacts[0].mimeType, mime);
    assert.equal(readFileSync(result.artifacts[0].path).length, result.artifacts[0].sizeBytes);
  }
  mode = 'sourceDrive';
  const drive = await run('sources', { ...book, operation: 'addDrive', requestId: 'drive', driveId: 'fixture-doc',
    mimeType: 'application/vnd.google-apps.document', title: 'Requested' }, 'sourceId');
  assert.equal(drive.sourceId, source);
  mode = 'driveCheck';
  const check = await finish('sources', { ...book, operation: 'checkDrive', requestId: 'check', sourceId: source });
  assert.equal(check.status, 'succeeded', check.error);
  assert.equal(check.result.sources[0].driveState, 'stale');
  mode = 'driveSync';
  const sync = await finish('sources', { ...book, operation: 'syncDrive', requestId: 'sync', sourceId: source });
  assert.equal(sync.status, 'succeeded', sync.error);
  assert.equal(sync.result.synced, true);
  mode = 'normal';
  const batch = { ...book, operation: 'batch', items: Array(2).fill({ operation: 'addText', title: 'fixture', text: 'fixture' }) };
  for (const added of [1, 0]) {
    const row = await finish('sources', { ...batch, requestId: 'batch-' + added });
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal(row.result.added, added);
    assert.equal(row.result.skipped, 2 - added);
  }
  const files = await finish('sources', { ...book, operation: 'batch', requestId: 'files',
    items: Array(2).fill({ operation: 'addFile', file }) });
  assert.equal(files.status, 'succeeded', files.error);
  assert.equal(files.result.skipped, 1);
  assert.match(requests.at(-1).fileSha256, /^[a-f0-9]{64}$/);
  const exportSlides = { ...book, operation: 'slides', format: 'pptx', instructions: '概述' };
  for (const [scenario, code] of [['denied', 'VERIFICATION_REQUIRED'], ['bad-file', 'DOWNLOAD_FAILED']]) {
    mode = scenario;
    const row = await finish('studio', { ...exportSlides, requestId: scenario });
    assert.equal(row.remoteState, 'completed', row.error);
    assert.equal(row.progress.artifactId, 'deck');
    assert.match(row.error, new RegExp(code));
    assert.equal(row.recovery, undefined);
  }
  mode = 'timeout';
  const timed = await finish('studio', { ...exportSlides, requestId: 'timeout' });
  assert.equal(timed.remoteState, 'completed', timed.error);
  assert.match(timed.error, /DOWNLOAD_TIMEOUT/);
  assert.equal(timed.recovery.state, 'fetching');
  mode = 'normal';
  const ppt = await finish('studio', { ...book, operation: 'slides', requestId: 'ppt', sourceIds: [source, source],
    format: 'pptx', instructions: '概述', waitSeconds: 0 });
  assert.equal(ppt.status, 'interrupted', ppt.error);
  const mismatch = await finish('studio', { ...book, operation: 'video', requestId: 'mismatch',
    sourceIds: [source, source], waitSeconds: 0, download: false });
  assert.equal(mismatch.status, 'interrupted', mismatch.error);
  mode = 'recovery';
  const before = requests.length;
  tasks.watchPending({ everyMs: 100, delayFor: () => 0 });
  for (const task of [pending, ppt, timed, mismatch]) {
    let row;
    for (let i = 0; i < 400; i++) {
      row = tasks.getTask(task.id);
      if (row.status !== 'interrupted' || row.recovery?.state !== 'fetching') break;
      await delay(50);
    }
    if (task === mismatch) {
      assert.equal(row.recovery?.state, 'gaveUp', row.error);
      assert.match(row.error, /SOURCE_MISMATCH/);
      assert.equal(row.remoteState, 'completed');
      assert.equal(row.progress.artifactId, 'fixture-3');
      assert.equal(row.result, undefined);
      continue;
    }
    assert.equal(row.status, 'succeeded', row.error);
    if (task === ppt) assert.match(row.result.artifacts[0].mimeType, /presentationml.presentation$/);
  }
  assert.equal(requests.length - before, 4);
  for (const req of requests) {
    assert.equal(req.expectedIdentity, accounts.find(a => a.id === req.accountId).identity);
  }
  const reads = requests.slice(before);
  assert.equal(reads.filter(req => req.expectedSourceIds).length, 2);
  for (const req of reads) {
    assert.equal(req.action, 'studioGet');
    assert.equal(req.noBrowser, true);
    if (req.expectedSourceIds) assert.deepEqual(req.expectedSourceIds, [source]);
    if (req.artifactId === 'fixture-3') {
      assert.equal(req.expectedKind, 'video');
      assert.equal(req.download, false);
      assert.equal(req.stagingDir, undefined);
      continue;
    }
    assert.equal(req.expectedKind, req.artifactId === 'talk' ? 'audio' : 'slides');
    if (req.expectedKind === 'slides') assert.equal(req.format, 'pptx');
  }
});
