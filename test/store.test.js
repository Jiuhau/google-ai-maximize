import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStore } from '../src/store.js';

function mockTool(name, pool) {
  return { name, pool, group: 'fixture', description: '', inputSchema: {}, execute() {} };
}

const first = mockTool('fixture-one', 'fixture-pool');
const second = mockTool('fixture-two', 'fixture-pool');
const other = mockTool('fixture-other', 'other-pool');

test('tool and pool preferences combine independently', t => {
  const store = createStore(':memory:', [first, second, other]);
  t.after(() => store.close());
  assert.deepEqual(store.describe(), {
    pools: [{ id: first.pool, enabled: true }, { id: other.pool, enabled: true }],
    tools: [first, second, other].map(tool => ({
      id: tool.name, pool: tool.pool, group: tool.group, enabled: true, effective: true,
    })),
  });
  store.setEnabled('tool', first.name, false);
  const state = store.setEnabled('pool', first.pool, false);
  assert.deepEqual(state.tools.map(({ enabled, effective }) => [enabled, effective]), [
    [false, false], [true, false], [true, true],
  ]);
  assert.deepEqual(store.listTools(), [other]);
  store.setEnabled('pool', first.pool, true);
  assert.deepEqual(store.listTools(), [second, other]);
  store.setEnabled('tool', first.name, true);
  assert.deepEqual(store.listTools(), [first, second, other]);
  assert.throws(() => store.setEnabled('invalid', first.name, false));
  assert.throws(() => store.setEnabled('tool', 'missing', false));
  assert.throws(() => store.setEnabled('pool', 'missing', false));
  assert.throws(() => store.setEnabled('tool', first.name, 0));
  assert.deepEqual(store.listTools(), [first, second, other]);
});

test('persisted pool preference applies to newly registered tools after reopening', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maximize-store-'));
  const filename = join(dir, 'store.sqlite');
  let store = createStore(filename, [first, second]);
  t.after(() => {
    store.close();
    unlinkSync(filename);
    rmdirSync(dir);
  });
  store.setEnabled('tool', first.name, false);
  store.setEnabled('pool', first.pool, false);
  const task = makeTask('persisted', 'succeeded');
  store.save(task);
  store.close();

  const added = mockTool('fixture-added', first.pool);
  store = createStore(filename, [first, second, added]);
  assert.deepEqual(store.listTools(), []);
  assert.deepEqual(store.get(task.id), task);
  const state = store.setEnabled('pool', first.pool, true);
  assert.deepEqual(state.tools.map(tool => tool.effective), [false, true, true]);
  assert.deepEqual(store.listTools(), [second, added]);
});

function makeTask(id, status, createdAt = '2026-12-21T01:00:00.000Z') {
  return { id, tool: first.name, status, input: { message: id }, createdAt, updatedAt: createdAt };
}

test('tasks upsert, return newest first and enforce unique request IDs', t => {
  const store = createStore(':memory:', [first]);
  t.after(() => store.close());
  const earliest = { ...makeTask('one', 'queued'), requestId: 'request-1' };
  const latest = makeTask('two', 'running', '2026-12-21T03:00:00.000Z');
  store.save(latest);
  store.save(earliest);
  assert.deepEqual(store.list(), [latest, earliest]);
  assert.deepEqual(store.findRequest('request-1'), earliest);
  assert.equal(store.findRequest('missing'), undefined);
  assert.equal(store.findRequest(undefined), undefined);
  assert.equal(store.get('missing'), undefined);
  const updated = { ...earliest, status: 'succeeded', result: { nested: [true, null] } };
  store.save(updated);
  assert.deepEqual(store.get('one'), updated);
  assert.deepEqual(store.list(), [latest, updated]);
  assert.throws(() => store.save({ ...latest, requestId: 'request-1' }));
  assert.deepEqual(store.get('two'), latest);
});

test('interrupt updates queued and running tasks and preserves terminal tasks', t => {
  const store = createStore(':memory:', [first]);
  t.after(() => store.close());
  const queued = makeTask('queued', 'queued');
  const running = makeTask('running', 'running');
  const finished = { ...makeTask('finished', 'succeeded'), result: 42 };
  const failed = { ...makeTask('failed', 'failed'), error: 'fixture error' };
  [queued, running, finished, failed].forEach(task => store.save(task));
  store.interrupt();
  for (const original of [queued, running]) {
    const task = store.get(original.id);
    assert.notEqual(task.updatedAt, original.updatedAt);
    assert.equal(new Date(task.updatedAt).toISOString(), task.updatedAt);
    assert.deepEqual(task, { ...original, status: 'interrupted', updatedAt: task.updatedAt });
  }
  assert.deepEqual(store.get(finished.id), finished);
  assert.deepEqual(store.get(failed.id), failed);
  const snapshot = store.list();
  store.interrupt();
  assert.deepEqual(store.list(), snapshot);
});
