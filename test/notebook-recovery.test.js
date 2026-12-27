import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { unfinished } from '../src/task-state.js';
import { createNotebookTools } from '../src/notebook.js';
import { failure } from '../src/notebook-worker.js';

const studio = 'notebook.studio';
const accountId = 'fake-owner';
const notebookId = 'fake-book';
const artifactId = 'fake-artifact';
const receipt = { accountId, notebookId, artifactId };
const request = { accountId, notebookId, operation: 'audio', waitSeconds: 0, requestId: 'fake-request' };
const ready = context => ({ ...receipt, status: 'ready', kind: context.expectedKind });
const wait = () => { throw failure('NOT_READY', 'unknown'); };
const options = { everyMs: 1000, delayFor: () => 0 };

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const home = mkdtempSync(join(tmpdir(), 'nb-recovery-'));
  const db = join(home, 'tasks.sqlite');
  const calls = [];
  const services = [];
  const fixture = {
    configure(identity = 'a', enabled = true) {
      const accounts = [{ id: accountId, enabled, identity: identity.repeat(64), transport: 'gemini-webapi' }];
      writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
    },
    generate(input, context) {
      context.onProgress({ ...receipt, submittedAt: new Date().toISOString() });
      wait();
    },
    get(input, context) {
      context.assertEnabled();
      const result = ready(context);
      if (input.download) result.artifacts = [{ path: context.writeArtifact('example.txt', 'example') }];
      return result;
    },
    open() {
      const store = createStore(db, [{
        pool: 'notebook', name: studio,
        inputSchema: { safeParse: data => ({ success: true, data }) },
        bind: input => input.accountId,
        async execute(input, context) {
          calls.push({ input, context });
          return input.operation === 'get' ? fixture.get(input, context) : fixture.generate(input, context);
        },
      }]);
      store.interrupt();
      const tasks = createTasks(store, home);
      services.push({ tasks, store });
      return { tasks, store };
    },
    async submit(input = request) {
      const { id } = await fixture.tasks.submit(studio, input);
      await turn();
      return id;
    },
    async tick(ms = 1000) {
      t.mock.timers.tick(ms);
      await turn();
    },
    calls,
  };
  fixture.configure();
  Object.assign(fixture, fixture.open());
  t.after(() => {
    for (const { tasks, store } of services) { tasks.close(); store.close(); }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return fixture;
}

for (const operation of ['audio', 'slides', 'report', 'video', 'infographic', 'mindMap']) {
  test(operation + ' zero wait resumes only get, with original task, account, format and download choice', async t => {
    const f = fixture(t);
    const format = operation === 'slides' ? { format: 'pptx' } : {};
    const input = { ...request, operation, ...format, download: operation !== 'report', instructions: 'example' };
    const id = await f.submit(input);
    const task = f.tasks.getTask(id);
    assert.equal(unfinished(task), true);
    assert.equal(task.notebookFetch, undefined);
    f.tasks.watchPending(options);
    await f.tick();
    const final = await f.tasks.submit(studio, input);
    assert.equal(final.id, id);
    assert.equal(final.status, 'succeeded');
    assert.equal(final.recovery, undefined);
    assert.equal(final.result.kind, operation);
    if (input.download) assert.equal(readFileSync(final.result.artifacts[0].path, 'utf8'), 'example');
    else assert.equal(final.result.artifacts, undefined);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].input, { ...receipt, operation: 'get', download: input.download, waitSeconds: 0, ...format });
    assert.equal(f.calls[1].context.noBrowser, true);
    assert.equal(f.store.notebookWaiting().length, 0);
  });
}

test('shutdown during generation and another shutdown during retrieval preserve the receipt and deadline', async t => {
  const f = fixture(t);
  const deferred = Promise.withResolvers();
  f.generate = (_, context) => {
    context.onProgress({ ...receipt, submittedAt: new Date().toISOString(), ready: true });
    return deferred.promise;
  };
  const id = await f.submit();
  f.tasks.close();
  const prior = f.tasks.getTask(id);
  assert.equal(prior.remoteState, 'completed');
  const { tasks } = f.open();
  f.get = () => deferred.promise;
  tasks.watchPending(options);
  await f.tick();
  tasks.close();
  assert.equal(f.calls[1].context.signal.aborted, true);
  deferred.resolve({});
  const next = f.open().tasks;
  assert.equal(next.getTask(id).recovery.until, prior.recovery.until);
  f.get = (input, context) => ({ ...ready(context), artifacts: [{ path: context.writeArtifact('example.txt', 'ok') }] });
  next.watchPending(options);
  await f.tick();
  assert.equal(next.getTask(id).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.input.operation), ['audio', 'get', 'get']);
});

test('worker timeout, backoff, persisted checks and expiry across restart', async t => {
  const f = fixture(t);
  f.generate = (_, ctx) => {
    ctx.onProgress({ ...receipt, submittedAt: new Date().toISOString() });
    throw failure('WORKER_TIMEOUT', 'unknown');
  };
  const id = await f.submit();
  f.get = wait;
  f.tasks.watchPending();
  await f.tick(10000);
  assert.equal(f.calls.length, 1);
  await f.tick(10000);
  assert.equal(f.tasks.getTask(id).recovery.checks, 1);
  f.tasks.close();
  const { tasks } = f.open();
  tasks.watchPending();
  await f.tick(50000);
  assert.equal(f.calls.length, 2);
  await f.tick(10000);
  assert.equal(f.calls.length, 3);
  t.mock.timers.setTime(Date.parse(tasks.getTask(id).recovery.until));
  await f.tick(10000);
  assert.equal(tasks.getTask(id).recovery.state, 'gaveUp');
  assert.equal(tasks.getTask(id).remoteState, 'unknown');
  assert.equal(f.calls.length, 3);
});

test('a second watcher cannot duplicate a claim or publish after cancellation', async t => {
  const f = fixture(t);
  const id = await f.submit();
  const other = f.open().tasks;
  const deferred = Promise.withResolvers();
  f.get = () => deferred.promise;
  f.tasks.watchPending(options);
  other.watchPending(options);
  await f.tick();
  await f.tick();
  assert.equal(f.calls.length, 2);
  const ctx = f.calls[1].context;
  assert.ok(other.cancel(id).cancelledAt);
  assert.throws(() => ctx.writeArtifact('example.txt', 'late'));
  deferred.resolve(ready(ctx));
  await f.tick();
  assert.equal(f.tasks.getTask(id).status, 'interrupted');
  assert.equal(unfinished(f.tasks.getTask(id)), false);
  assert.equal(f.calls.length, 2);
});

for (const change of ['cancel', 'disable', 'pool', 'rebind', 'account', 'legacy', 'missing']) {
  test(change + ' cannot initiate recovery', async t => {
    const f = fixture(t);
    if (change === 'missing') f.generate = (_, ctx) => {
      ctx.onProgress({ accountId, notebookId, submittedAt: new Date().toISOString(), next: 'list' });
      wait();
    };
    const id = await f.submit();
    if (change === 'missing') assert.equal(f.tasks.getTask(id).progress.next, 'list');
    if (change === 'legacy') f.store.save({ ...f.store.get(id), notebookFetch: undefined });
    if (change === 'cancel') f.tasks.cancel(id);
    if (change === 'disable') f.tasks.setEnabled('tool', studio, false);
    if (change === 'pool') f.tasks.setEnabled('pool', 'notebook', false);
    if (change === 'rebind') f.configure('b');
    if (change === 'account') f.configure('a', false);
    f.tasks.close();
    const tasks = f.open().tasks;
    tasks.watchPending(options);
    await f.tick();
    assert.equal(unfinished(tasks.getTask(id)), false);
    assert.equal(f.calls.length, 1);
  });
}

test('explicit failure, verification and wrong kind end automatic retrieval', async t => {
  const f = fixture(t);
  f.tasks.watchPending(options);
  for (const code of ['GENERATION_FAILED', 'LOGIN_REQUIRED', 'PERMISSION_DENIED', 'wrong-kind']) {
    const id = await f.submit({ ...request, requestId: code });
    f.get = (_, context) => {
      if (code === 'wrong-kind') return { ...ready(context), kind: 'video', artifacts: [{}] };
      throw failure(code, code === 'GENERATION_FAILED' ? 'completed' : 'notStarted');
    };
    await f.tick();
    const row = f.tasks.getTask(id);
    assert.equal(row.status, code === 'GENERATION_FAILED' ? 'failed' : 'interrupted');
    assert.equal(row.remoteState, code === 'GENERATION_FAILED' ? 'completed' : 'unknown');
    assert.equal(unfinished(row), false);
  }
  await f.tick();
  assert.equal(f.calls.length, 8);
});

test('no background follow for manual metadata get or a refused generation', async t => {
  const f = fixture(t);
  f.get = wait;
  f.generate = (_, ctx) => {
    ctx.onProgress({ ...receipt, submittedAt: new Date().toISOString() });
    throw failure('VERIFICATION_REQUIRED', 'unknown');
  };
  await f.submit({ ...receipt, operation: 'get', download: false });
  await f.submit();
  f.tasks.watchPending(options);
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.store.notebookWaiting().length, 0);
});

test('real Studio routing and file validation recover a PDF through the worker protocol', async t => {
  const home = mkdtempSync(join(tmpdir(), 'nb-recovery-worker-'));
  const accounts = [{ id: accountId, enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' }];
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const calls = [];
  const bytes = Buffer.from('%PDF-1.4\nexample\n%%EOF');
  const gemini = { dedicated: () => true, occupy: (_, run) => run() };
  const tools = createNotebookTools(home, gemini, {
    spawnProcess() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => setImmediate(() => child.emit('close'));
      child.stdin = new Writable({ write(chunk, encoding, done) {
        const req = JSON.parse(chunk);
        calls.push(req);
        const send = row => child.stdout.write(JSON.stringify(row) + '\n');
        if (req.action === 'studioSlides') {
          send({ event: 'submitted', notebookId, artifactId });
          send({ ok: false, error: { code: 'NOT_READY', remoteState: 'unknown', notebookId, artifactId } });
        } else {
          const file = { name: 'slides.pdf', sizeBytes: bytes.length, mimeType: 'application/pdf' };
          writeFileSync(join(req.stagingDir, file.name), bytes);
          send({ ok: true, result: { notebookId, artifactId, kind: 'slides', status: 'ready', file } });
        }
        child.kill();
        done();
      } });
      return child;
    },
  });
  const store = createStore(join(home, 'tasks.sqlite'), tools);
  const tasks = createTasks(store, home, gemini);
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  tasks.watchPending({ everyMs: 10, delayFor: () => 0 });
  const { id } = await tasks.submit(studio, { ...request, operation: 'slides' });
  const deadline = Date.now() + 10000;
  while (unfinished(tasks.getTask(id)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  const task = tasks.getTask(id);
  assert.equal(task.status, 'succeeded', task.error);
  assert.deepEqual(calls.map(c => c.action), ['studioSlides', 'studioGet']);
  assert.deepEqual(readFileSync(task.result.artifacts[0].path), bytes);
  assert.equal(task.result.artifactId, artifactId);
});

test('cancel or disable while fetching aborts the worker and rejects a late file', async t => {
  const f = fixture(t);
  f.tasks.watchPending(options);
  for (const action of ['cancel', 'disable']) {
    const id = await f.submit({ ...request, requestId: action });
    const deferred = Promise.withResolvers();
    f.get = () => deferred.promise;
    await f.tick();
    const { context } = f.calls.at(-1);
    if (action === 'cancel') f.tasks.cancel(id);
    else f.tasks.setEnabled('tool', studio, false);
    assert.equal(context.signal.aborted, true);
    assert.throws(() => context.writeArtifact('stale.txt', 'late'));
    deferred.resolve(ready(context));
    await f.tick();
    assert.equal(unfinished(f.tasks.getTask(id)), false);
    assert.equal(f.store.notebookWaiting().length, 0);
  }
});

test('a lost process lease expires without resetting the deadline or regenerating', async t => {
  const f = fixture(t);
  const id = await f.submit();
  const row = f.store.get(id);
  row.notebookFetch.leaseUntil = Date.now() + 3000;
  row.notebookFetch.checks = 1;
  f.store.save(row);
  const tasks = f.open().tasks;
  tasks.watchPending(options);
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(Date.parse(tasks.getTask(id).recovery.until), row.notebookFetch.until);
  await f.tick(2000);
  assert.equal(tasks.getTask(id).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.input.operation), ['audio', 'get']);
});

test('ready evidence survives a failed download and the recovery receipt is consumed', async t => {
  const f = fixture(t);
  const id = await f.submit();
  f.get = (input, context) => {
    context.onProgress({ ...receipt, ready: true });
    throw failure('DOWNLOAD_FAILED', 'completed');
  };
  f.tasks.watchPending(options);
  await f.tick();
  const row = f.tasks.getTask(id);
  assert.equal(row.status, 'interrupted');
  assert.equal(row.remoteState, 'completed');
  assert.equal(row.progress.ready, true);
  assert.equal(row.progress.artifactId, artifactId);
  assert.equal(row.result, undefined);
  assert.equal(f.store.notebookWaiting().length, 0);
  await f.tick();
  assert.equal(f.calls.length, 2);
});

test('only internal contexts see the pinned identity, including after restart', async t => {
  const f = fixture(t);
  const id = await f.submit();
  f.tasks.close();
  const { tasks } = f.open();
  tasks.watchPending(options);
  await f.tick();
  assert.equal(tasks.getTask(id).status, 'succeeded');
  for (const { context, input } of f.calls) {
    assert.equal(context.expectedIdentity, 'a'.repeat(64));
    assert.equal(input.expectedIdentity, undefined);
  }
  assert.doesNotMatch(JSON.stringify([tasks.list(), f.store.get(id)]), /expectedIdentity|a{64}/);
});

test('queue retains every candidate identity and rejects a rebound alternate before execution', async t => {
  const home = mkdtempSync(join(tmpdir(), 'nb-queued-'));
  const ids = ['fake-first', 'fake-second'];
  const configure = value => writeFileSync(join(home, 'accounts.json'), JSON.stringify({
    accounts: ids.map((id, i) => ({ id, identity: (i ? value : 'a').repeat(64), enabled: true, transport: 'gemini-webapi' })),
  }));
  configure('b');
  const calls = [];
  const tool = {
    pool: 'notebook', name: 'notebook.manage', inputSchema: { safeParse: data => ({ success: true, data }) },
    accounts: input => input.accountId ? [input.accountId] : ids,
    bind: input => input.accountId ?? ids[0],
    execute(input, context) {
      calls.push(context);
      return new Promise(resolve => context.signal.addEventListener('abort', () => resolve({})));
    },
  };
  const store = createStore(':memory:', [tool]);
  const tasks = createTasks(store, home);
  t.after(() => { tasks.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  await tasks.submit(tool.name, { operation: 'list', accountId: ids[0] });
  const pending = await tasks.submit(tool.name, { operation: 'create', requestId: 'fake-create' });
  configure('c');
  await turn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].expectedIdentity, 'a'.repeat(64));
  const task = tasks.getTask(pending.id);
  assert.equal(task.accountId, ids[1]);
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /BINDING_CHANGED/);
  assert.doesNotMatch(JSON.stringify(tasks.list()), /expectedIdentity|[abc]{64}/);
});

test('cache expiry backs off without opening a browser or resetting the original deadline', async t => {
  const f = fixture(t);
  const id = await f.submit();
  const until = f.tasks.getTask(id).recovery.until;
  const get = f.get;
  f.get = () => { throw failure('SESSION_EXPIRED', 'notStarted'); };
  f.tasks.watchPending();
  await f.tick(20000);
  assert.equal(f.tasks.getTask(id).remoteState, 'unknown');
  assert.equal(f.tasks.getTask(id).recovery.until, until);
  assert.equal(f.calls[1].context.noBrowser, true);
  await f.tick(50000);
  assert.equal(f.calls.length, 2);
  f.get = get;
  await f.tick(10000);
  assert.equal(f.tasks.getTask(id).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.input.operation), ['audio', 'get', 'get']);
});

for (const code of ['DOWNLOAD_TIMEOUT', 'WORKER_TIMEOUT', 'DOWNLOAD_FAILED', 'PERMISSION_DENIED', 'INVALID_RESPONSE']) {
  test('ready receipt and ' + code + ' only resume explicit timeouts', async t => {
    const f = fixture(t);
    f.generate = (_, context) => {
      context.onProgress({ ...receipt, ready: true, submittedAt: new Date().toISOString() });
      const error = failure(code, code === 'WORKER_TIMEOUT' ? 'unknown' : 'completed');
      if (code === 'DOWNLOAD_FAILED') error.unsettled = true;
      throw error;
    };
    const id = await f.submit();
    const resume = code.endsWith('_TIMEOUT');
    assert.equal(f.tasks.getTask(id).remoteState, 'completed');
    assert.equal(unfinished(f.tasks.getTask(id)), resume);
    f.tasks.watchPending(options);
    const get = f.get;
    f.get = () => { throw failure(code, 'completed'); };
    await f.tick();
    assert.equal(f.tasks.getTask(id).remoteState, 'completed');
    f.get = get;
    await f.tick();
    assert.equal(f.calls.length, resume ? 3 : 1);
    assert.equal(f.tasks.getTask(id).status === 'succeeded', resume);
  });
}

for (const stop of ['cancel', 'restart']) {
  test('batch ' + stop + ' preserves ids, hints and all non-running rows without a real account list', async t => {
    const home = mkdtempSync(join(tmpdir(), 'nb-batch-'));
    const progress = { accountId, notebookId, next: 'check list', added: 1, skipped: 0,
      items: [{ status: 'added', sourceId: 'fake-first' }, { status: 'running', sourceId: 'fake-second' },
        { status: 'notStarted' }] };
    const tool = {
      pool: 'notebook', name: 'notebook.sources', inputSchema: { safeParse: data => ({ success: true, data }) },
      bind: input => input.accountId,
      execute(input, context) {
        assert.equal(context.expectedIdentity, undefined);
        context.onProgress(progress);
        return new Promise(resolve => context.signal.addEventListener('abort', () => resolve({})));
      },
    };
    const store = createStore(':memory:', [tool]);
    const tasks = createTasks(store, home);
    t.after(() => { tasks.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
    const { id } = await tasks.submit(tool.name, { operation: 'batch', accountId, notebookId, requestId: 'fake-batch' });
    await turn();
    if (stop === 'cancel') tasks.cancel(id);
    else tasks.close();
    const task = tasks.getTask(id);
    assert.equal(task.status, 'interrupted');
    assert.equal(task.remoteState, 'unknown');
    assert.deepEqual(task.progress, { ...progress, items: [progress.items[0],
      { status: 'unknown', sourceId: 'fake-second' }, progress.items[2]] });
  });
}
