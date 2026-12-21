import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { createGemini } from '../src/gemini/index.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';
import { createHandler } from '../src/http.js';
import { createMcpHandler } from '../src/mcp.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { echoTool } from '../src/tools/echo.js';

const chat = 'gemini.chat';
const testDir = fileURLToPath(new URL('.', import.meta.url));
const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
const exec = promisify(execFile);
const options = { timeout: 5000 };
const newChat = (requestId, fields = {}) => ({
  operation: 'new', prompt: 'Local fixture question', requestId, ...fields,
});

async function fixture(t, configure = () => {}) {
  const home = await mkdtemp(path.join(testDir, '.gemini-fixture-'));
  const accounts = ['first', 'second'].map(id => ({
    id,
    browser: 'fixture-' + id,
    identity: createHash('sha256').update('fixture-' + id).digest('hex'),
    enabled: true,
    verified: { [chat]: ['new', 'continue'] },
  }));
  const states = Object.fromEntries(accounts.map(account => [account.id, {
    identity: account.identity,
    paidFallbackDisabled: true,
    windows: [
      { kind: '5h', remainingPercent: 80 },
      { kind: 'week', remainingPercent: 80 },
    ],
    capabilities: { [chat]: ['new', 'continue'] },
    model: 'fixture-model',
  }]));
  configure(accounts, states);

  const executions = [];
  const probes = [];
  const faults = {};
  const provider = {
    async probe(account) {
      probes.push(account.id);
      // Yield so simultaneous submissions can overlap eligibility checks.
      await delay(10);
      faults.probe?.();
      return structuredClone(states[account.id]);
    },
    async execute(account, name, input, { signal, taskId }) {
      executions.push({ accountId: account.id, name, input: structuredClone(input), taskId });
      await delay(15, undefined, { signal });
      faults.execute?.();
      assert.equal(name, chat);
      return {
        externalConversationId: input.operation === 'continue'
          ? input.externalConversationId
          : 'remote-' + account.id + '-' + taskId,
        turnId: 'turn-' + taskId,
        text: 'Fixture reply',
        model: 'fixture-model',
      };
    },
    async close() {},
  };

  let gemini;
  let store;
  let tasks;
  let server;
  let client;
  t.after(async () => {
    try {
      await client?.close();
    } finally {
      try {
        if (server?.listening) {
          await new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
          });
        }
        await tasks?.close();
      } finally {
        try {
          await gemini?.close();
        } finally {
          store?.close();
          await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      }
    }
  });

  await writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts }));
  gemini = createGemini(home, provider);
  store = createStore(path.join(home, 'tasks.sqlite'), [echoTool, ...gemini.tools]);
  tasks = createTasks(store, home, gemini);
  const mcp = createMcpHandler({
    listTools: tasks.listTools,
    submit: tasks.submit,
    getTask: tasks.getTask,
  });
  const token = randomBytes(32).toString('hex');
  server = http.createServer(createHandler({ store, tasks, mcp, token }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await writeFile(path.join(home, 'connection.json'), JSON.stringify({ url, token }));
  client = new Client({ name: 'gemini-integration-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }), options);

  async function request(method, endpoint, body) {
    const response = await fetch(url + endpoint, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, data: await response.json() };
  }

  const submit = input => request('POST', '/tasks', { tool: chat, input });

  async function accepted(input) {
    const response = await submit(input);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.tool, chat);
    assert.ok(response.data.id);
    return response.data;
  }

  async function rejected(input, expectedStatus) {
    const response = await submit(input);
    if (expectedStatus !== undefined) {
      assert.equal(response.status, expectedStatus, JSON.stringify(response.data));
    } else {
      assert.ok([400, 404, 409, 503].includes(response.status), JSON.stringify(response));
    }
    assert.equal(typeof response.data.error, 'string');
  }

  async function completed(id) {
    const deadline = Date.now() + 5000;
    do {
      const response = await request('GET', '/tasks/' + id);
      assert.equal(response.status, 200);
      if (!['queued', 'running'].includes(response.data.status)) {
        assert.equal(response.data.status, 'succeeded', JSON.stringify(response.data));
        return response.data;
      }
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail('Task did not complete: ' + id);
  }

  async function listTools() {
    return (await client.listTools(undefined, options)).tools;
  }

  async function call(input) {
    return client.callTool({ name: chat, arguments: input }, undefined, options);
  }

  async function mcpAccepted(input) {
    const result = await call(input);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  }

  async function mcpRejected(input) {
    try {
      const result = await call(input);
      assert.equal(result.isError, true, JSON.stringify(result));
    } catch (error) {
      assert.ok(error instanceof McpError, String(error));
    }
  }

  async function cli(...args) {
    const { stdout } = await exec(process.execPath, [main, ...args], {
      env: { ...process.env, GAM_HOME: home },
      windowsHide: true,
      timeout: 5000,
    });
    return JSON.parse(stdout);
  }

  return {
    states, executions, probes, faults, gemini, store, tasks, client, home,
    request, submit, accepted, rejected, completed, listTools, mcpAccepted, mcpRejected, cli,
  };
}

test('CLI exposes sanitized probe and submission permission diagnostics and preserves reconciliation', async t => {
  const f = await fixture(t);
  const denial = (phase, action, remoteState) => {
    const error = new BrowserPermissionError(phase, action);
    error.message = 'private browser response';
    if (remoteState) error.remoteState = remoteState;
    throw error;
  };
  f.faults.probe = () => denial('probe', 'evaluate');
  const catalog = await f.cli('tools');
  assert.equal(catalog.accounts[0].reason, 'BrowserSkill permission_denied during probe (evaluate).');
  await assert.rejects(f.cli('run', chat, JSON.stringify(newChat('probe-denied'))), error => {
    assert.match(error.stderr, /permission_denied during probe \(evaluate\)/);
    assert.doesNotMatch(error.stderr, /private browser response/);
    return true;
  });
  assert.equal(f.executions.length, 0);
  delete f.faults.probe;
  f.gemini.invalidate();

  async function failed(input) {
    const queued = await f.accepted(input);
    const deadline = Date.now() + 5000;
    do {
      const task = await f.cli('get', queued.id);
      if (!['queued', 'running'].includes(task.status)) return task;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail('Task did not finish');
  }
  f.faults.execute = () => denial('submit', 'sync', 'notStarted');
  const early = await failed(newChat('early-denied', { accountId: 'first' }));
  assert.equal(early.error, 'Gemini submission did not start. BrowserSkill permission_denied during submit (sync).');
  assert.equal(early.remoteState, 'notStarted');
  assert.equal(early.retryable, false);
  f.faults.execute = () => denial('conversation-path', 'observe', 'unknown');
  const uncertain = await failed(newChat('unknown-denied', { accountId: 'first' }));
  assert.equal(uncertain.error, 'Gemini submission needs reconciliation. BrowserSkill permission_denied during conversation-path (observe).');
  assert.equal(uncertain.remoteState, 'unknown');
  assert.equal(uncertain.retryable, false);
  await f.rejected(newChat('blocked-after-denial', { accountId: 'first' }));
  assert.equal(f.executions.length, 2);
});

test('Gemini uses account order, respects explicit accounts, and skips exhausted accounts for new requests', async t => {
  const f = await fixture(t);
  const firstInput = newChat('priority');
  const first = await f.completed((await f.accepted(firstInput)).id);
  assert.equal(first.accountId, 'first');
  assert.deepEqual(first.input, firstInput);
  assert.equal(f.executions[0].accountId, 'first');

  const explicit = await f.completed((await f.accepted(newChat('explicit', { accountId: 'second' }))).id);
  assert.equal(explicit.accountId, 'second');
  assert.equal(f.executions[1].accountId, 'second');

  f.states.first.windows[0].remainingPercent = 0;
  const fallback = await f.completed((await f.accepted(newChat('fallback'))).id);
  assert.equal(fallback.accountId, 'second');
  assert.equal(f.executions[2].accountId, 'second');
  await f.rejected(newChat('explicit-exhausted', { accountId: 'first' }));
  assert.equal(f.executions.length, 3);
  assert.equal(f.store.list().length, 3);
});

for (const kind of ['5h', 'week']) {
  test('Gemini refuses new requests when the ' + kind + ' quota is exhausted', async t => {
    const f = await fixture(t, (_accounts, states) => {
      for (const state of Object.values(states)) {
        state.windows.find(window => window.kind === kind).remainingPercent = 0;
      }
    });
    assert.ok(!(await f.listTools()).some(tool => tool.name === chat));
    await f.rejected(newChat('exhausted'));
    await f.mcpRejected(newChat('exhausted-mcp'));
    assert.equal(f.executions.length, 0);
    assert.equal(f.store.list().length, 0);
  });
}

for (const [name, invalidate] of [
  ['paid fallback enabled', state => { state.paidFallbackDisabled = false; }],
  ['paid fallback unknown', state => { delete state.paidFallbackDisabled; }],
  ['identity mismatch', state => { state.identity = 'wrong-fixture-identity'; }],
]) {
  test('Gemini hides and refuses requests with ' + name, async t => {
    const f = await fixture(t, (_accounts, states) => {
      for (const state of Object.values(states)) invalidate(state);
    });
    const description = await f.gemini.describe();
    assert.equal(description.accounts.length, 2);
    assert.equal(description.tools.length, 13);
    assert.equal(description.tools.find(tool => tool.id === chat).available, false);
    assert.ok(!(await f.listTools()).some(tool => tool.name === chat));
    await f.rejected(newChat('ineligible'));
    assert.equal(f.executions.length, 0);
    assert.equal(f.store.list().length, 0);
  });
}

test('null billing evidence preserves verified windows but never publishes or admits chat', async t => {
  const f = await fixture(t, (_accounts, states) => {
    states.first.paidFallbackDisabled = null;
    states.first.windows[0].remainingPercent = 43;
    states.second.identity = 'mismatched';
    states.second.paidFallbackDisabled = null;
  });
  const catalog = await f.cli('tools');
  const [verified, unverified] = catalog.accounts;
  assert.equal(verified.balanceState, 'reported');
  assert.deepEqual(verified.windows, f.states.first.windows);
  assert.equal(verified.paidFallbackAllowed, false);
  assert.match(verified.reason, /paid fallback/i);
  assert.deepEqual(verified.supportedOperations, {});
  assert.equal(unverified.windows, undefined);
  assert.equal(catalog.tools.find(row => row.id === chat).effective, false);
  assert.deepEqual((await f.cli('tools', '--available')).tools.map(row => row.id), ['test.echo']);
  assert.deepEqual((await f.listTools()).map(tool => tool.name), ['test.echo']);
  await f.rejected(newChat('billing-null'), 404);
  await f.mcpRejected(newChat('billing-null-mcp'));
  assert.equal(f.executions.length, 0);
  assert.equal(f.store.list().length, 0);
});

test('chat never advertises or admits unsupported title and language options', async t => {
  const f = await fixture(t);
  const { inputSchema } = (await f.listTools()).find(tool => tool.name === chat);
  for (const field of ['title', 'language']) {
    assert.ok(!Object.hasOwn(inputSchema.properties, field));
    assert.ok(!inputSchema.properties.operation.description.includes(field));
    const input = newChat('unsupported-' + field, { [field]: 'en' });
    await f.rejected(input, 400);
    await f.mcpRejected(input);
    await f.rejected({ ...input, operation: 'continue', conversationId: 'local', expectedTurnId: 'turn' }, 400);
  }
  assert.equal(f.store.list().length, 0);
  assert.equal(f.executions.length, 0);
});

test('switch changes refresh Gemini eligibility across the service and stdio bridge', async t => {
  const f = await fixture(t);
  const client = new Client({ name: 'stdio-integration-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url))],
    env: { GAM_HOME: f.home },
  }), options);
  const names = async () => (await client.listTools(undefined, options)).tools.map(tool => tool.name).sort();
  assert.deepEqual(await names(), ['gemini_chat', 'test_echo']);

  await f.cli('pool', 'gemini', 'off');
  for (const state of Object.values(f.states)) state.paidFallbackDisabled = null;
  const restored = await f.cli('pool', 'gemini', 'on');
  assert.equal(restored.tools.find(row => row.id === chat).effective, false);
  assert.deepEqual(await names(), ['test_echo']);
  await assert.rejects(client.callTool({ name: 'gemini_chat', arguments: newChat('stale-stdio') },
    undefined, options), { code: -32602 });
  assert.equal(f.executions.length, 0);

  await f.cli('tool', chat, 'off');
  for (const state of Object.values(f.states)) state.paidFallbackDisabled = true;
  await f.cli('tool', chat, 'on');
  assert.deepEqual(await names(), ['gemini_chat', 'test_echo']);
  const reply = await client.callTool({ name: 'gemini_chat', arguments: newChat('fresh-stdio') },
    undefined, options);
  const task = await f.completed(JSON.parse(reply.content[0].text).id);
  const resource = await client.readResource({ uri: 'tasks:///' + task.id }, options);
  assert.deepEqual(JSON.parse(resource.contents[0].text), task);
  await f.cli('pool', 'gemini', 'off');
  assert.deepEqual(await names(), ['test_echo']);
  const retry = input => client.callTool({ name: 'gemini_chat', arguments: input }, undefined, options);
  const replay = await retry(newChat('fresh-stdio'));
  assert.deepEqual(JSON.parse(replay.content[0].text), task);
  assert.equal((await retry(newChat('fresh-stdio', { accountId: 'second' }))).isError, true);
  await assert.rejects(retry(newChat('never-sent')), { code: -32602 });
  // Even a race that restores the tool before the server reads the lookup must not admit it.
  await f.cli('pool', 'gemini', 'on');
  await assert.rejects(f.client.callTool({ name: chat, arguments: newChat('never-sent'),
    _meta: { 'gam/replayOnly': true } }, undefined, options), { code: -32602 });
  assert.equal(f.store.list().length, 1);
  assert.equal(f.executions.length, 1);
});

test('Gemini exposes only verified operations and rejects a stale MCP tool invocation after a quota change', async t => {
  const f = await fixture(t, accounts => {
    for (const account of accounts) account.verified[chat] = ['new'];
  });
  const initial = await f.listTools();
  assert.deepEqual(initial.map(tool => tool.name).sort(), [chat, 'test.echo']);
  const description = await f.gemini.describe();
  assert.deepEqual(description.tools.find(tool => tool.id === chat).operations, ['new']);
  const cachedName = initial.find(tool => tool.name === chat).name;
  assert.equal(cachedName, chat);
  const available = (await f.gemini.availableTools()).find(tool => tool.name === chat);
  assert.ok(available.inputSchema.safeParse(newChat('schema')).success);
  assert.equal(available.inputSchema.safeParse({
    operation: 'continue', conversationId: 'fixture', expectedTurnId: 'turn',
    prompt: 'Follow-up', requestId: 'schema-continue',
  }).success, false);
  const resetAt = new Date(Date.now() + 1000).toISOString();
  for (const state of Object.values(f.states)) {
    state.windows[1].remainingPercent = 0;
    state.windows[1].resetAt = resetAt;
  }

  // Invoke the tool previously discovered without refreshing the client's list.
  await f.mcpRejected(newChat('stale'));
  assert.equal(f.executions.length, 0);
  assert.equal(f.store.list().length, 0);
  assert.deepEqual((await f.listTools()).map(tool => tool.name), ['test.echo']);
  // The provider reports a restored quota after the previous evidence expires.
  await delay(Math.max(0, Date.parse(resetAt) - Date.now()) + 20);
  for (const state of Object.values(f.states)) {
    state.windows[1].remainingPercent = 80;
    delete state.windows[1].resetAt;
  }
  await f.completed((await f.accepted(newChat('restored'))).id);
  assert.ok((await f.listTools()).some(tool => tool.name === chat));
});

test('Gemini rechecks the bound account before execution and never changes it after admission', async t => {
  const f = await fixture(t);
  const input = newChat('execution-gate');
  // Direct submission resolves before the task scheduler's setImmediate.
  const queued = await f.tasks.submit(chat, input);
  assert.equal(queued.accountId, 'first');
  assert.equal(queued.status, 'queued');
  f.states.first.windows[0].remainingPercent = 0;
  const deadline = Date.now() + 5000;
  let task;
  do {
    task = f.tasks.getTask(queued.id);
    if (!['queued', 'running'].includes(task.status)) break;
    await delay(20);
  } while (Date.now() < deadline);
  assert.equal(task.status, 'failed', JSON.stringify(task));
  assert.equal(task.accountId, 'first');
  assert.equal(f.executions.length, 0);
  assert.equal((await f.accepted(input)).id, queued.id);
  assert.equal(f.store.list().length, 1);
});
test('Gemini continues the same remote conversation using its bound account and rejects account or turn conflicts', async t => {
  const f = await fixture(t);
  const first = await f.completed((await f.accepted(newChat('conversation', { accountId: 'second' }))).id);
  assert.ok(first.result.conversationId);
  assert.ok(first.result.externalConversationId);
  assert.ok(first.result.turnId);
  const next = {
    operation: 'continue',
    prompt: 'Local fixture follow-up',
    conversationId: first.result.conversationId,
    expectedTurnId: first.result.turnId,
    requestId: 'next',
  };
  await f.rejected({ ...next, requestId: 'cross-account', accountId: 'first' });
  assert.equal(f.executions.length, 1);
  const second = await f.completed((await f.accepted(next)).id);
  assert.equal(second.accountId, 'second');
  assert.deepEqual(second.input, next);
  assert.equal(second.result.conversationId, first.result.conversationId);
  assert.equal(second.result.externalConversationId, first.result.externalConversationId);
  assert.equal(second.result.parentTurnId, first.result.turnId);
  assert.notEqual(second.result.turnId, first.result.turnId);
  assert.equal(f.executions[1].accountId, 'second');
  assert.equal(f.executions[1].input.externalConversationId, first.result.externalConversationId);
  await f.rejected({ ...next, requestId: 'stale-turn' });
  assert.equal(f.executions.length, 2);
});

test('Concurrent HTTP, MCP and direct task submissions share one request and execute once', async t => {
  const f = await fixture(t);
  const input = newChat('concurrent');
  const submissions = await Promise.all([
    f.accepted(input),
    f.accepted(input),
    f.mcpAccepted(input),
    f.tasks.submit(chat, input),
  ]);
  const id = submissions[0].id;
  assert.ok(submissions.every(task => task.id === id && task.accountId === 'first'));
  const task = await f.completed(id);
  assert.deepEqual(task.input, input);
  assert.equal(f.executions.length, 1);
  assert.equal(f.executions[0].taskId, id);
  assert.equal(f.store.list().length, 1);
  assert.equal((await f.cli('run', chat, JSON.stringify(input))).id, id);
  await f.rejected({ ...input, prompt: 'Different prompt' }, 409);
  await f.rejected({ ...input, accountId: 'second' }, 409);
  assert.equal(f.executions.length, 1);
});

test('Gemini history and idempotent replay survive quota exhaustion and disabled tools', async t => {
  const f = await fixture(t);
  const input = newChat('history');
  const task = await f.completed((await f.mcpAccepted(input)).id);

  async function assertHistory() {
    assert.deepEqual((await f.request('GET', '/tasks/' + task.id)).data, task);
    assert.deepEqual((await f.cli('get', task.id)), task);
    const resource = await f.client.readResource({ uri: 'tasks:///' + task.id }, options);
    assert.deepEqual(JSON.parse(resource.contents[0].text), task);
    assert.equal((await f.accepted(input)).id, task.id);
    assert.equal((await f.mcpAccepted(input)).id, task.id);
    assert.equal(f.executions.length, 1);
    assert.equal(f.store.list().length, 1);
  }

  for (const state of Object.values(f.states)) state.windows[0].remainingPercent = 0;
  await f.rejected(newChat('new-after-exhaustion'));
  await assertHistory();
  assert.ok(!(await f.listTools()).some(tool => tool.name === chat));

  for (const state of Object.values(f.states)) state.windows[0].remainingPercent = 80;
  assert.equal((await f.request('PUT', '/tools/' + chat, { enabled: false })).status, 200);
  await f.rejected(newChat('new-after-disable'));
  await assertHistory();
  assert.ok(!(await f.listTools()).some(tool => tool.name === chat));
  assert.equal((await f.request('PUT', '/pools/gemini', { enabled: false })).status, 200);
  assert.equal((await f.request('PUT', '/tools/' + chat, { enabled: true })).status, 200);
  await f.rejected(newChat('new-after-pool-disable'));
  await assertHistory();
});
