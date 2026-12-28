import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { echoTool } from '../src/tools/echo.js';

test('pending, recovering and detached workers prevent a pause until fully settled', async t => {
  const home = await mkdtemp(join(tmpdir(), 'drain-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const store = createStore(':memory:', [{ ...echoTool, execute() {
    started.resolve();
    return stopped.promise;
  } }]);
  let pending = [], replies = [];
  const tasks = createTasks(store, home, {
    pendingSubmissions: () => pending, lostReplies: () => replies,
  });
  t.after(() => { stopped.resolve(); tasks.close(); store.close(); });
  const submitted = await tasks.submit('test.echo', { text: 'example' });
  assert.equal(tasks.pauseForUpdate(), false);
  await started.promise;
  tasks.cancel(submitted.id);
  assert.equal(tasks.pauseForUpdate(), false);
  stopped.resolve();
  await turn();
  pending = [{ taskId: submitted.id }];
  assert.equal(tasks.pauseForUpdate(), false);
  pending = [];
  replies = [{ taskId: submitted.id }];
  assert.equal(tasks.pauseForUpdate(), false);
  replies = [];
  const record = { ...submitted, status: 'interrupted' };
  for (const state of [{ status: 'queued' }, { status: 'running' }, { status: 'invalid' },
    { notebookFetch: { version: 'example' } }, { recovery: { state: 'fetching' } }]) {
    store.save({ ...record, ...state });
    assert.equal(tasks.pauseForUpdate(), false);
  }
  store.save({ ...record, recovery: { state: 'gaveUp' } });
  assert.equal(tasks.pauseForUpdate(), true);
  await assert.rejects(tasks.submit('test.echo', { text: 'example' }), { statusCode: 503 });
  tasks.resumeAfterUpdate();
  assert.equal((await tasks.submit('test.echo', { text: 'example' })).status, 'queued');
});

test('drain refuses concurrent handlers and uncertainty, expires after one minute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  let unknown = true;
  let pauses = 0;
  const server = createServer(createHandler({
    token: 'example',
    tasks: { list() { started.resolve(); return done.promise; } },
    pauseForUpdate() {
      if (unknown) throw Error('example-private');
      pauses++;
      return () => { pauses--; };
    },
  }));
  t.after(() => { done.resolve([]); server.closeAllConnections(); server.close(); });
  await listenLoopback(server);
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = { authorization: 'Bearer example', 'content-type': 'application/json' };
  const drain = () => fetch(url + '/maintenance/drain', {
    method: 'POST', headers, body: JSON.stringify({ pid: process.pid }),
  });
  const failure = await drain();
  assert.equal(failure.status, 409);
  assert.doesNotMatch(await failure.text(), /example-private/);
  unknown = false;
  const list = fetch(url + '/tasks', { headers });
  await started.promise;
  assert.equal((await drain()).status, 409);
  assert.equal(pauses, 0);
  done.resolve([]);
  assert.equal((await list).status, 200);
  assert.equal((await drain()).status, 200);
  t.mock.timers.tick(59_999);
  assert.equal(pauses, 1);
  assert.equal((await fetch(url + '/status', { headers })).status, 503);
  t.mock.timers.tick(1);
  assert.equal(pauses, 0);
  assert.equal((await fetch(url + '/status', { headers })).status, 200);
});
