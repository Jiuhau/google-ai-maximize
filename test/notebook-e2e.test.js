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
  function spawnProcess(exe, args, opts) {
    assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
    assert.match(args[2], /notebook_worker\.py$/);
    const child = spawn(exe, [...args.slice(0, 2), args[2].replace(/worker\.py$/, 'e2e.py')], opts);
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
});
