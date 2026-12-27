import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runBatch } from '../src/notebook-batch.js';
import { failure } from '../src/notebook-worker.js';

const text = (text, title = 'sample') => ({ operation: 'addText', title, text });
const url = url => ({ operation: 'addUrl', url });
const file = file => ({ operation: 'addFile', file });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const progress = [], calls = [], live = [];
  const context = { accountId: 'demo', onProgress: value => progress.push(value) };
  const resolveHost = async host => [{ address: host === 'private.example.org' ? '127.0.0.1' : '8.8.8.8' }];
  let serial = 0;
  async function run(items, { identity = 'mock', notebookId = 'book', handle } = {}) {
    const scope = { accountId: context.accountId, notebookId };
    const input = { ...scope, requestId: 'batch-' + ++serial, operation: 'batch', items };
    return runBatch({ home, input, context, identity, resolveHost, async executeOne(item, options) {
      calls.push(item.operation);
      if (handle) await handle(item, options, scope);
      if (item.operation === 'list') return { ...scope, sources: live };
      const row = { status: 'ready', sourceId: 'source-' + calls.length, title: 'sample' };
      live.push(row);
      options.onProgress({ ...scope, sourceId: row.sourceId });
      return { ...scope, ...row };
    } });
  }
  return { root, home, run, live, calls, progress, context };
}

test('deduplicates by content and normalized URL, keeps query order, checks live receipts on rerun', async t => {
  const { run, calls, live, home } = await fixture(t);
  const items = [text('first'), text('first', 'different'), text('second'),
    url('https://EXAMPLE.org:443/a/../page?a=1&b=2#section'), url('https://example.org/page?a=1&b=2'),
    url('https://example.org/page?b=2&a=1')];
  const result = await run(items);
  assert.deepEqual(result.items.map(r => r.status), ['added', 'skipped', 'added', 'added', 'skipped', 'added']);
  assert.equal(result.items[1].sourceId, result.items[0].sourceId);
  assert.equal((await run(items)).skipped, 6);
  live.shift();
  assert.equal((await run(items)).added, 1);
  assert.deepEqual(calls, ['addText', 'addText', 'addUrl', 'addUrl', 'list', 'list', 'addText']);
  assert.equal((await run([items[0]], { notebookId: 'another' })).added, 1);
  assert.equal((await run([items[0]], { identity: 'rebound' })).added, 1);
  const dir = join(home, 'direct', 'notebook-batch');
  for (const scope of await readdir(dir)) {
    assert.match(scope, /^[a-f0-9]{64}$/);
    for (const key of await readdir(join(dir, scope))) {
      assert.match(key, /^[a-f0-9]{64}$/);
      assert.match(await readFile(join(dir, scope, key), 'utf8'), /^source-\d+$/);
    }
  }
});

test('uses checked staged bytes for files including PDF, independent of path and later edits', async t => {
  const { run, root, home } = await fixture(t);
  const a = join(root, 'a.txt'), b = join(root, 'b.md'), pdf = join(root, 'sample.pdf');
  await writeFile(a, 'original');
  await writeFile(b, 'original');
  await writeFile(pdf, '%PDF-1.4\n%%EOF');
  const uploaded = [];
  const result = await run([text('begin'), file(a), file(b), file(pdf)], {
    async handle(item, { stage }) {
      if (!stage) return writeFile(a, 'changed');
      uploaded.push(await readFile(join(stage.stagingDir, stage.filename), 'utf8'));
    },
  });
  assert.deepEqual(uploaded, ['original', '%PDF-1.4\n%%EOF']);
  assert.equal(result.skipped, 1);
  assert.equal((await run([file(a), file(b), file(pdf)])).skipped, 2);
  assert.deepEqual(await readdir(join(home, 'direct', 'staging')), []);
});

test('rejects unsafe tail before any calls and cleans staged files', async t => {
  const { run, root, home, calls } = await fixture(t);
  const good = join(root, 'good.txt'), bad = join(root, 'bad.txt');
  await writeFile(good, 'example');
  await writeFile(bad, 'MZrenamed');
  for (const tail of [file(bad), file(join(root, 'auth.txt')), file(join(home, 'internal.txt')),
    url('https://private.example.org'), url('http://example.org'), text(' '),
    { ...text('test'), accountId: 'other' }, { operation: 'list' }]) {
    await assert.rejects(run([text('first'), file(good), tail]), { remoteState: 'notStarted' });
  }
  await assert.rejects(run([]));
  await assert.rejects(run(Array(51).fill(text('x'))));
  assert.deepEqual(calls, []);
  assert.deepEqual(await readdir(join(home, 'direct', 'staging')), []);
});

test('unknown stops immediately, keeps receipt progress but only indexes confirmed items', async t => {
  const { run, calls, progress } = await fixture(t);
  const items = [text('first'), text('second'), text('third')];
  await assert.rejects(run(items, { handle(item, options) {
    if (item.text === 'second') {
      options.onProgress({ sourceId: 'pending' });
      throw failure('NOT_READY', 'unknown');
    }
  } }), { remoteState: 'unknown', unsettled: true });
  const last = progress.at(-1);
  assert.deepEqual(last.items.map(row => row.status), ['added', 'unknown', 'notStarted']);
  assert.equal(last.items[1].sourceId, 'pending');
  assert.match(last.next, /notebook.sources list/);
  assert.deepEqual(calls, ['addText', 'addText']);
  assert.equal((await run([items[0]])).skipped, 1);
  assert.equal((await run([items[1]])).added, 1);
  assert.equal(progress[0].items[0].status, 'running');
});

test('partial rejection preserves completed state and non-ready records never cause a resend', async t => {
  const { run, live, calls, progress } = await fixture(t);
  await assert.rejects(run([text('a'), text('b'), text('c')], { handle(item) {
    if (item.text === 'b') throw failure('VERIFICATION_REQUIRED', 'notStarted');
  } }), { remoteState: 'completed', code: 'VERIFICATION_REQUIRED' });
  assert.deepEqual(progress.at(-1).items.map(row => row.status), ['added', 'failed', 'notStarted']);
  live[0].status = 'processing';
  await assert.rejects(run([text('b'), text('a')]), { code: 'NOT_READY', remoteState: 'notStarted' });
  assert.deepEqual(calls, ['addText', 'addText', 'list']);
});

test('rejects mismatched book and stops after cancellation', async t => {
  const { run, context, calls } = await fixture(t);
  await assert.rejects(run([text('a')], { handle(item, options, scope) {
    scope.notebookId = 'other';
  } }), { remoteState: 'unknown' });
  const controller = new AbortController();
  context.signal = controller.signal;
  await assert.rejects(run([text('a'), text('b')], { handle() { controller.abort(); } }), { remoteState: 'completed' });
  assert.deepEqual(calls, ['addText', 'addText']);
});

test('foreign or ambiguous source listing cannot authorize skips or writes', async t => {
  const { run, live, calls } = await fixture(t);
  await run([text('one')]);
  await assert.rejects(run([text('one')], { handle(item, options, scope) {
    scope.accountId = 'another';
  } }), { code: 'INVALID_RESPONSE', remoteState: 'notStarted' });
  live.push({ ...live[0] });
  await assert.rejects(run([text('one')]), { code: 'INVALID_RESPONSE', remoteState: 'notStarted' });
  assert.deepEqual(calls, ['addText', 'list', 'list']);
});

test('changed staged bytes stop the batch before upload', async t => {
  const { run, root, home, calls } = await fixture(t);
  const path = join(root, 'sample.txt');
  await writeFile(path, 'original');
  await assert.rejects(run([text('one'), file(path)], { async handle() {
    const staging = join(home, 'direct', 'staging');
    const [dir] = await readdir(staging);
    await writeFile(join(staging, dir, 'source.txt'), 'tampered');
  } }), { code: 'INVALID_FILE', remoteState: 'completed' });
  assert.deepEqual(calls, ['addText']);
});

test('only file callbacks get the raw preflight digest, with the original typed receipt key', async t => {
  const { run, root, home, progress } = await fixture(t);
  const path = join(root, 'source.txt');
  const bytes = Buffer.from('\uFEFF示例\r\n');
  await writeFile(path, bytes);
  const raw = createHash('sha256').update(bytes).digest('hex');
  const key = createHash('sha256').update('addFile\0').update(bytes).digest('hex');
  const items = [text('sample'), url('https://example.org'), file(path)];
  function handle(item, options = {}) {
    assert.equal(Object.hasOwn(item, 'fileSha256'), false);
    if (item.operation === 'addFile') assert.equal(options.fileSha256, raw);
    else assert.equal(Object.hasOwn(options, 'fileSha256'), false);
  }
  const result = await run(items, { handle });
  assert.equal(result.added, 3);
  const dir = join(home, 'direct', 'notebook-batch');
  const [scope] = await readdir(dir);
  assert.equal(await readFile(join(dir, scope, key), 'utf8'), result.items[2].sourceId);
  assert.equal((await run(items, { handle })).skipped, 3);
  assert.doesNotMatch(JSON.stringify({ progress, result }), /fileSha256|[a-f0-9]{64}/);
});

test('worker rejection after a late file change stops the batch without saving a receipt', async t => {
  const { run, root, calls, progress } = await fixture(t);
  const path = join(root, 'example.txt');
  await writeFile(path, 'original');
  await assert.rejects(run([file(path), text('next')], { async handle(item, { stage, fileSha256 }) {
    const staged = join(stage.stagingDir, stage.filename);
    await writeFile(staged, 'changed after Node check');
    assert.equal(fileSha256, createHash('sha256').update('original').digest('hex'));
    const lockedDigest = createHash('sha256').update(await readFile(staged)).digest('hex');
    if (lockedDigest !== fileSha256) throw failure('INVALID_FILE', 'notStarted');
  } }), { code: 'INVALID_FILE', remoteState: 'notStarted' });
  assert.deepEqual(progress.at(-1).items.map(row => row.status), ['failed', 'notStarted']);
  assert.equal((await run([file(path)])).added, 1);
  assert.deepEqual(calls, ['addFile', 'addFile']);
});
