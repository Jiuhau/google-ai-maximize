import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNotebookTools } from '../src/notebook.js';
import { createTasks } from '../src/tasks.js';
import { createStore } from '../src/store.js';

const studio = 'notebook.studio';
const get = { accountId: 'example', notebookId: 'test-book', artifactId: 'deck', operation: 'get', download: false };
const strict = { requireRevisionReceipt: true, expectedKind: 'slides' };
const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');

function fixture(t, spawnProcess) {
  const home = mkdtempSync(join(tmpdir(), 'revision-'));
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: get.accountId, identity: 'a'.repeat(64), enabled: true, transport: 'gemini-webapi' },
  ] }));
  const gemini = { dedicated: () => true, occupy: (_, work) => work() };
  const tools = createNotebookTools(home, gemini, { spawnProcess });
  let store, tasks;
  function close() {
    tasks?.close();
    store?.close();
  }
  t.after(() => { close(); rmSync(home, { recursive: true, force: true }); });
  return () => {
    close();
    store = createStore(join(home, 'tasks.sqlite'), tools);
    tasks = createTasks(store, home, gemini);
    return tasks;
  };
}

test('revision get replay is isolated, persistent and invisible to public task readers', async t => {
  const open = fixture(t, () => assert.fail('unexpected worker'));
  let tasks = open();
  for (const options of [{ expectedKind: 'slides' }, { requireRevisionReceipt: true },
    { ...strict, expectedKind: 'quiz' }, { ...strict, requireRevisionReceipt: false }]) {
    await assert.rejects(tasks.submit(studio, get, options), { statusCode: 400 });
  }
  for (const field of [strict, { revisionGet: true }, { context: strict }]) {
    await assert.rejects(tasks.submit(studio, { ...get, ...field }), { statusCode: 400 });
  }
  const book = { accountId: get.accountId, notebookId: get.notebookId };
  await assert.rejects(tasks.submit(studio, { ...book, operation: 'list' }, strict), { statusCode: 400 });
  await assert.rejects(tasks.submit('notebook.manage', { ...book, operation: 'get' }, strict), { statusCode: 400 });
  const ordinary = { ...get, requestId: 'example-old' };
  const revision = { ...get, requestId: 'example-strict' };
  const [first, second, repeated] = await Promise.all([
    tasks.submit(studio, ordinary), tasks.submit(studio, revision, strict), tasks.submit(studio, revision, strict),
  ]);
  assert.equal(second.id, repeated.id);
  const cancelled = tasks.cancel(second.id);
  tasks.cancel(first.id);
  tasks = open();
  await assert.rejects(tasks.submit(studio, ordinary, strict), { statusCode: 409 });
  await assert.rejects(tasks.submit(studio, revision), { statusCode: 409 });
  assert.equal((await tasks.submit(studio, ordinary)).id, first.id);
  const replay = await tasks.submit(studio, revision, { ...strict, replayOnly: true });
  assert.equal(replay.id, second.id);
  assert.doesNotMatch(JSON.stringify([second, repeated, cancelled, replay, tasks.getTask(second.id), tasks.list()]),
    /revisionGet|requireRevisionReceipt|expectedKind/);
});

test('only strict queued gets demand a revision receipt from the pinned SDK worker', {
  skip: !existsSync(python) && 'Requires the pinned Python environment', timeout: 60000,
}, async t => {
  const requests = [];
  const tasks = fixture(t, (exe, args, opts) => {
    const child = spawn(exe, ['-I', '-B', join(import.meta.dirname, 'notebook-h-wire.py')], opts);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (line, ...rest) => {
      requests.push(JSON.parse(line));
      return end(line, ...rest);
    };
    return child;
  })();
  const ordinary = await tasks.submit(studio, { ...get, requestId: 'example-legacy' });
  const input = { ...get, requestId: 'example-revision' };
  const checked = await tasks.submit(studio, input, { ...strict, noBrowser: true, expectedIdentity: 'ignore' });
  for (const id of [ordinary.id, checked.id]) {
    while (['queued', 'running'].includes(tasks.getTask(id).status)) await delay(10);
  }
  assert.equal(tasks.getTask(ordinary.id).status, 'succeeded', tasks.getTask(ordinary.id).error);
  assert.match(tasks.getTask(checked.id).error, /RECEIPT_UNAVAILABLE/);
  assert.equal((await tasks.submit(studio, input, strict)).id, checked.id);
  const wire = { accountId: get.accountId, notebookId: get.notebookId, artifactId: get.artifactId,
    action: 'studioGet', download: false, waitSeconds: 0, expectedIdentity: 'a'.repeat(64) };
  // Read-only fetches can run concurrently.
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.find(row => row.requireRevisionReceipt === undefined), wire);
  assert.deepEqual(requests.find(row => row.requireRevisionReceipt === true), { ...wire, ...strict });
});
