import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { researchSpecs, checkResearchResult } from '../src/notebook-research.js';

const book = { accountId: 'fake-a', notebookId: 'test-book' };
const start = { ...book, operation: 'researchStart', mode: 'fast', query: 'example topic', requestId: 'sample-start' };
const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');

test('Research accepts selected IDs only and checks receipt consistency', () => {
  const read = { notebookId: z.string(), accountId: z.string() };
  const specs = researchSpecs({ read, write: { ...read, requestId: z.string() } });
  const { operation, ...fields } = start;
  const schema = z.strictObject(specs[operation][1]);
  assert.ok(schema.safeParse(fields).success);
  for (const extra of [{ mode: 'drive' }, { source: 'drive' }, { query: ' ' }, { requestId: undefined }]) {
    assert.equal(schema.safeParse({ ...fields, ...extra }).success, false);
  }
  assert.throws(() => checkResearchResult(start, { ...book, mode: 'deep' }));
  const input = { ...book, operation: 'researchImport', researchId: 'sample-run', resultIds: ['a'.repeat(64)] };
  assert.throws(() => checkResearchResult(input, { ...input, researchId: 'other', sourceIds: ['s'], added: 1, skipped: 0 }));
  assert.throws(() => checkResearchResult(input, { ...input, sourceIds: ['s', 's'], added: 2, skipped: 0 }));
});

test('Notebook queue → isolated research workers → pinned SDK → mock HTTP', {
  skip: !existsSync(python) && 'Set GAM_DIRECT_PYTHON to the pinned environment', timeout: 60000,
}, async t => {
  const { createNotebookTools } = await import('../src/notebook.js');
  const { createStore } = await import('../src/store.js');
  const { createTasks } = await import('../src/tasks.js');
  const { onboarding } = await import('../src/login-tool.js');
  const home = mkdtempSync(join(tmpdir(), 'research-'));
  const accounts = [{ id: book.accountId, enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' }];
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  let launches = 0;
  let locks = 0;
  const gemini = { dedicated: () => true, occupy: (_, run) => { locks++; return run(); } };
  const tools = createNotebookTools(home, gemini, { spawnProcess(exe, args, opts) {
    assert.match(args[2], /notebook_worker\.py$/);
    launches++;
    return spawn(exe, ['-I', '-B', join(import.meta.dirname, '../direct/notebook_research_e2e.py')], opts);
  } });
  const store = createStore(join(home, 'fixture.sqlite'), tools);
  const tasks = createTasks(store, home, gemini, onboarding(home, store));
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const name = 'notebook.sources';
  async function run(input) {
    const { id } = await tasks.submit(name, input);
    let row;
    do {
      await delay(20);
      row = tasks.getTask(id);
    } while (['queued', 'running'].includes(row.status));
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal((await tasks.submit(name, input)).id, id);
    assert.doesNotMatch(JSON.stringify(row), /expectedIdentity|fake-sid|example\.invalid/);
    return row.result;
  }
  const { researchId, status } = await run(start);
  assert.equal(status, 'submitted');
  assert.equal(researchId, 'sample-run');
  const result = await run({ ...book, operation: 'researchStatus', requestId: 'sample-status', researchId });
  assert.equal(result.status, 'completed');
  assert.equal(locks, 1);
  const selection = { ...book, operation: 'researchImport', researchId, requestId: 'sample-import' };
  const schema = store.getTool(name).inputSchema;
  assert.equal(schema.safeParse({ ...selection, url: 'https://example.org/' }).success, false);
  const imported = await run({ ...selection, resultIds: [result.results[0].resultId] });
  assert.deepEqual(imported.sourceIds, ['sample-added']);
  assert.equal(locks, 2);
  assert.equal(launches, 3);
});

test('Only the research receipt releases the account and later IDs cannot change it', { timeout: 5000 }, async t => {
  const { createNotebookTools } = await import('../src/notebook.js');
  const home = mkdtempSync(join(tmpdir(), 'research-release-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const accounts = [{ id: book.accountId, enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' }];
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
  const gemini = { dedicated: () => true, occupy: (_, run) => run() };
  const sources = createNotebookTools(home, gemini, { spawnProcess: () => child }).find(t => t.name === 'notebook.sources');
  let releases = 0;
  const receipts = [];
  const run = sources.execute(start, { accountId: book.accountId, expectedIdentity: accounts[0].identity,
    releaseAccount: () => releases++, onProgress: item => receipts.push(item) });
  const progress = { event: 'submitted', notebookId: book.notebookId };
  child.stdout.write(JSON.stringify(progress) + '\n');
  assert.equal(releases, 0);
  child.stdout.write(JSON.stringify({ ...progress, researchId: 'sample-run' }) + '\n');
  assert.equal(releases, 1);
  assert.equal(receipts.at(-1).researchId, 'sample-run');
  child.stdout.write(JSON.stringify({ ok: true, result: { notebookId: book.notebookId, mode: 'fast',
    researchId: 'changed', status: 'submitted' } }) + '\n');
  child.emit('close');
  await assert.rejects(run, { remoteState: 'unknown' });
  assert.equal(releases, 1);
});
