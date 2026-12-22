import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createHandler } from '../src/http.js';
import { createMcpHandler } from '../src/mcp.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { echoTool } from '../src/tools/echo.js';
import { listenLoopback } from '../src/listen.js';

const name = 'fixture.remote';
const input = { operation: 'first', requestId: 'key' };
const schema = (operations) => z.strictObject({
  operation: z.enum(operations),
  requestId: z.string().min(1),
  accountId: z.string().optional(),
});

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-runtime-'));
  const tool = {
    name, pool: 'gemini', group: 'fixture', description: 'Runtime test',
    inputSchema: schema(['first', 'second']),
    execute: t.mock.fn(async () => 'ok'),
  };
  const gateway = {
    operations: ['first'],
    describe: async () => ({
      accounts: [{ id: 'a' }],
      tools: [{ id: name, available: gateway.operations.length > 0, operations: gateway.operations }],
    }),
    availableTools: t.mock.fn(async () => {
      const tools = gateway.operations.length ? [{ ...tool, inputSchema: schema(gateway.operations) }] : [];
      if (gateway.pending) Object.defineProperty(tools, 'probePending', { value: true });
      return tools;
    }),
    prepare: t.mock.fn(async (_, params) => ({ accountId: params.accountId ?? 'a' })),
  };
  const store = createStore(':memory:', [echoTool, tool]);
  const tasks = createTasks(store, home, gateway);
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, tool, gateway, store, tasks };
}

test('concurrent requests share one admission, binding and execution even after discovery changes', async t => {
  const { tasks, store, tool, gateway } = fixture(t);
  const prepared = Promise.withResolvers();
  gateway.prepare.mock.mockImplementation(async (_, params) => {
    params.accountId = 'a';
    return prepared.promise;
  });
  const one = tasks.submit(name, input);
  const two = tasks.submit(name, { ...input, accountId: 'a' });
  const conflict = assert.rejects(tasks.submit(name, { ...input, accountId: 'b' }), { statusCode: 409 });
  await tick();
  assert.equal(gateway.prepare.mock.callCount(), 1);
  await assert.rejects(tasks.submit(name, { ...input, operation: 'second' }), { statusCode: 409 });
  prepared.resolve({ accountId: 'a' });
  const [task, duplicate] = await Promise.all([one, two, conflict]);
  assert.deepEqual(task, duplicate);
  assert.equal(task.accountId, 'a');
  assert.deepEqual(task.input, input);
  assert.equal(store.get(task.id).accountId, 'a');
  await tick();
  assert.equal(tool.execute.mock.callCount(), 1);
  const [params, context] = tool.execute.mock.calls[0].arguments;
  assert.deepEqual(params, input);
  assert.equal(context.accountId, 'a');
  assert.equal(context.taskId, task.id);
  gateway.operations = [];
  store.setEnabled('pool', 'gemini', false);
  assert.equal((await tasks.submit(name, input)).id, task.id);
  await assert.rejects(tasks.submit(name, { ...input, operation: 'second' }), { statusCode: 409 });
  await assert.rejects(tasks.submit('test.echo', { text: '', requestId: input.requestId }), { statusCode: 409 });
  await assert.rejects(tasks.submit(name, { ...input, accountId: 'b' }), { statusCode: 409 });
  assert.equal(gateway.availableTools.mock.callCount(), 1);
  assert.equal(gateway.prepare.mock.callCount(), 1);
  assert.equal(store.list().length, 1);
});

test('pending discovery cannot authorize a submission, change an account or override a switch', async t => {
  const { tasks, gateway, store, tool } = fixture(t);
  gateway.pending = true;
  gateway.operations = [];
  gateway.prepare.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error('No quota'), { statusCode: 429 });
  });
  await assert.rejects(tasks.submit(name, input), { statusCode: 429 });
  gateway.prepare.mock.mockImplementationOnce(async () => ({ accountId: 'b' }));
  await assert.rejects(tasks.submit(name, { ...input, accountId: 'a' }), { statusCode: 409 });
  gateway.prepare.mock.mockImplementationOnce(async () => {
    store.setEnabled('tool', name, false);
    return { accountId: 'a' };
  });
  await assert.rejects(tasks.submit(name, input), { statusCode: 404 });
  assert.equal(store.list().length, 0);
  assert.equal(tool.execute.mock.callCount(), 0);
});

test('switch checks cover queued tasks and the end of an asynchronous execution probe', async t => {
  const { tasks, gateway, store, tool } = fixture(t);
  const probe = Promise.withResolvers();
  const send = t.mock.fn();
  tool.execute.mock.mockImplementation(async (_, { assertEnabled }) => {
    await probe.promise;
    assertEnabled();
    send();
  });
  const running = await tasks.submit(name, { ...input, accountId: 'a' });
  const queued = await tasks.submit(name, { ...input, requestId: 'other' });
  await tick();
  assert.equal(tasks.getTask(running.id).status, 'running');
  assert.equal(tasks.getTask(queued.id).status, 'queued');
  store.setEnabled('pool', 'gemini', false);
  probe.resolve();
  await tick();
  assert.equal(send.mock.callCount(), 0);
  assert.equal(tool.execute.mock.callCount(), 1);
  assert.equal(tasks.getTask(running.id).status, 'failed');
  assert.equal(tasks.getTask(running.id).remoteState, 'notStarted');
  assert.equal(tasks.getTask(queued.id).remoteState, 'notStarted');
  assert.equal((await tasks.submit(name, input)).id, running.id);
  assert.equal(gateway.prepare.mock.callCount(), 2);
});

test('cancel aborts signals and distinguishes local stops from unknown remote outcomes', async t => {
  const { tasks, tool } = fixture(t);
  const late = Promise.withResolvers();
  tool.execute.mock.mockImplementation(async () => late.promise);
  const running = await tasks.submit(name, input);
  const queued = await tasks.submit(name, { ...input, requestId: 'queued' });
  await tick();
  const context = tool.execute.mock.calls[0].arguments[1];
  assert.equal(tasks.cancel(queued.id).remoteState, 'notStarted');
  const interrupted = tasks.cancel(running.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.remoteState, 'unknown');
  assert.equal(context.signal.aborted, true);
  assert.throws(() => context.writeArtifact('late.txt', 'late'), { name: 'AbortError' });
  late.resolve('late');
  await tick();
  assert.deepEqual(tasks.getTask(running.id), interrupted);
  assert.equal(tool.execute.mock.callCount(), 1);
});

test('a check of a cancelled submission releases its account without changing the task', async t => {
  const { tasks, tool, gateway } = fixture(t);
  tool.execute.mock.mockImplementation(async () => new Promise(() => {}));
  const { id } = await tasks.submit(name, input);
  await tick();
  const cancelled = tasks.cancel(id);
  gateway.pendingSubmissions = () => [{ taskId: id, accountId: 'b', automatic: true }];
  for (const outcome of ['done', 'failed', 'notSubmitted']) {
    gateway.settlePending = t.mock.fn(async () => ({ outcome, result: 'late', error: new Error('late') }));
    assert.equal((await tasks.checkPending(id)).outcome, outcome);
    assert.equal(gateway.settlePending.mock.calls[0].arguments[1].cancelled, true);
    assert.deepEqual(tasks.getTask(id), cancelled);
  }
});

test('recovery never resends queued or in-flight remote work', async t => {
  const { store, tasks, gateway, tool } = fixture(t);
  for (const status of ['queued', 'running']) {
    store.save({
      id: status, status, accountId: 'b', tool: name, createdAt: new Date().toISOString(),
      requestId: status, input: { ...input, requestId: status },
    });
  }
  store.interrupt();
  for (const requestId of ['queued', 'running']) {
    const recovered = await tasks.submit(name, { ...input, requestId });
    assert.equal(recovered.id, requestId);
    assert.equal(recovered.accountId, 'b');
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.remoteState, requestId === 'queued' ? 'notStarted' : 'unknown');
  }
  await tick();
  assert.equal(gateway.prepare.mock.callCount(), 0);
  assert.equal(tool.execute.mock.callCount(), 0);
});

test('shutdown prevents a late account binding from queuing work', async t => {
  const { tasks, store, gateway, tool } = fixture(t);
  const prepared = Promise.withResolvers();
  gateway.prepare.mock.mockImplementation(() => prepared.promise);
  const submitted = tasks.submit(name, input);
  await tick();
  tasks.close();
  prepared.resolve({ accountId: 'a' });
  await assert.rejects(submitted, { statusCode: 503 });
  assert.equal(store.list().length, 0);
  assert.equal(tool.execute.mock.callCount(), 0);
});

test('artifact writes accept binary slices, reject unsafe names, types and overwrites', async t => {
  const { home, tasks, tool } = fixture(t);
  const bytes = new Uint8Array([42, 0, 255, 128, 10]).subarray(1, 4);
  tool.execute.mock.mockImplementation(async (_, { writeArtifact }) => {
    for (const name of ['../bad', 'C:bad', 'CON.bin', 'bad.', 'bad\\file', 'bad:stream']) {
      assert.throws(() => writeArtifact(name, bytes), /Invalid artifact filename/);
    }
    assert.throws(() => writeArtifact('empty', {}), TypeError);
    const file = writeArtifact('file.bin', bytes);
    assert.throws(() => writeArtifact('file.bin', 'no'), { code: 'EEXIST' });
    return file;
  });
  const task = await tasks.submit(name, input);
  await tick();
  const file = join(home, 'artifacts', task.id, 'file.bin');
  assert.equal(tasks.getTask(task.id).result, file);
  assert.deepEqual(readFileSync(file), Buffer.from(bytes));
});

test('HTTP, CLI and MCP use live availability, propagate pending probes and allow hidden retries',
  { timeout: 15000 }, async t => {
    const { home, tasks, store, gateway, tool } = fixture(t);
    const token = randomUUID();
    const mcp = createMcpHandler(tasks);
    const server = createServer(createHandler({ store, tasks, mcp, token }));
    const client = new Client({ name: 'runtime-test', version: '1' });
    await listenLoopback(server);
    t.after(async () => {
      await client.close();
      await new Promise(resolve => server.close(resolve));
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const headers = { Authorization: 'Bearer ' + token };
    writeFileSync(join(home, 'connection.json'), JSON.stringify({ url, token }));
    await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
      requestInit: { headers },
    }));
    async function api(route, method = 'GET', body, status = 200) {
      const response = await fetch(url + route, {
        headers: { ...headers, 'Content-Type': 'application/json' },
        method, body: JSON.stringify(body),
      });
      assert.equal(response.status, status);
      return response.json();
    }
    async function cli(...args) {
      const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
      const { stdout } = await promisify(execFile)(process.execPath, [main, ...args], {
        env: { ...process.env, GAM_HOME: home }, windowsHide: true,
      });
      return JSON.parse(stdout);
    }
    const catalog = await api('/tools');
    assert.deepEqual(catalog.accounts, [{ id: 'a' }]);
    assert.equal(catalog.tools[1].effective, true);
    assert.deepEqual(catalog.tools[1].operations, ['first']);
    assert.deepEqual(await cli('tools'), catalog);
    const listed = await client.listTools();
    assert.equal(listed._meta?.['gam/probePending'], undefined);
    assert.deepEqual(listed.tools.map(tool => tool.name), ['test.echo', name]);
    const narrowed = listed.tools[1].inputSchema.properties.operation;
    assert.deepEqual(narrowed.enum ?? [narrowed.const], ['first']);
    const call = args => client.callTool({ name, arguments: args });
    await assert.rejects(call({ ...input, operation: 'second' }), { code: ErrorCode.InvalidParams });
    const accepted = await api('/tasks', 'POST', { tool: name, input });
    assert.equal(accepted.accountId, 'a');

    gateway.operations = [];
    gateway.pending = true;
    const pending = await client.listTools();
    assert.deepEqual(pending.tools.map(tool => tool.name), ['test.echo']);
    assert.equal(pending._meta['gam/probePending'], true);
    gateway.pending = false;
    assert.equal((await client.listTools())._meta?.['gam/probePending'], undefined);
    await assert.rejects(call({ ...input, requestId: 'other' }), { code: ErrorCode.InvalidParams });
    await api('/tasks', 'POST', { tool: name, input: { ...input, requestId: 'other' } }, 404);
    const disabled = await api('/pools/gemini', 'PUT', { enabled: false });
    assert.notEqual(catalog.registryVersion, disabled.registryVersion);
    assert.equal(disabled.tools[1].effective, false);
    assert.ok(disabled.tools[1].reason);
    assert.deepEqual(disabled.tools[1].operations, []);
    assert.deepEqual((await cli('tools', '--available')).tools.map(row => row.id), ['test.echo']);
    const replay = await call(input);
    assert.equal(JSON.parse(replay.content[0].text).id, accepted.id);
    assert.equal(gateway.prepare.mock.callCount(), 1);
    assert.equal(tool.execute.mock.callCount(), 1);
    gateway.operations = ['second'];
    const restored = await api('/pools/gemini', 'PUT', { enabled: true });
    assert.deepEqual(restored.tools[1].operations, ['second']);
    await assert.rejects(call({ ...input, requestId: 'stale' }), { code: ErrorCode.InvalidParams });
    const next = await call({ ...input, operation: 'second', requestId: 'fresh' });
    assert.equal(JSON.parse(next.content[0].text).tool, name);
  });

test('probe failures keep local tools usable without returning probe diagnostics', async t => {
  const { gateway, tasks } = fixture(t);
  gateway.describe = gateway.availableTools = async () => { throw new Error('private diagnostic'); };
  const catalog = await tasks.describe();
  assert.deepEqual(catalog.accounts, []);
  assert.equal(catalog.tools[1].effective, false);
  assert.deepEqual(catalog.tools[1].operations, []);
  assert.doesNotMatch(JSON.stringify(catalog), /private diagnostic/);
  assert.deepEqual(await tasks.listTools(), [echoTool]);
  await assert.rejects(tasks.submit(name, input), { statusCode: 404 });
  const task = await tasks.submit('test.echo', { text: 'ok' });
  await tick();
  assert.deepEqual(tasks.getTask(task.id).result, { text: 'ok' });
});
