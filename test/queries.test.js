import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { noteQuota as noteModeQuota, notePause, setAiModeAccounts } from '../src/aimode-accounts.js';
import { createAiModeTools } from '../src/aimode.js';
import { noteModel, noteQuota as noteStudioQuota, setStudioAccounts } from '../src/aistudio-accounts.js';
import { createStudioTools } from '../src/aistudio.js';
import { setFlowMusicAccounts } from '../src/flowmusic-accounts.js';
import { createFlowMusicTools } from '../src/flowmusic.js';
import { setFlowAccounts } from '../src/flow-accounts.js';
import { createNotebookTools } from '../src/notebook.js';
import { helpText, operationsFor } from '../src/cli-help.js';
import { createFlowTools } from '../src/flow.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createHandler } from '../src/http.js';
import { createMcpHandler } from '../src/mcp.js';
import { lastFailure } from '../src/login-status.js';
import { createQueries } from '../src/queries.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { echoTool } from '../src/tools/echo.js';

const stdio = fileURLToPath(new URL('../src/stdio.js', import.meta.url));

// Stands for a Python worker of the two web pools: one JSON line in, one out.
const worker = (result, signedOut) => (python, args, options) => spawn(process.execPath, ['-e', `
  process.stdin.resume();
  process.stdin.on('end', () => process.stdout.write(${JSON.stringify(JSON.stringify(signedOut
    ? { ok: false, error: { code: 'LOGIN_REQUIRED', message: 'private detail', remoteState: 'notStarted' } }
    : { ok: true, result }) + '\n')}));
`], options);

const resetAt = new Date(Date.now() + 3 * 60 * 60_000).toISOString();

async function fixture(t, { pools = true, signedOut = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-queries-'));
  const account = (id, identity, enabled = true) => {
    const value = { id, transport: 'gemini-webapi', identity: identity.repeat(32), enabled, verified: { 'gemini.chat': ['new'] } };
    value.acceptance = { 'gemini.chat.new': { binding: acceptanceBinding(value, 'gemini.chat', 'new'), record: 'offline',
      confirmedAt: new Date().toISOString() } };
    return value;
  };
  const accounts = [account('a', 'aa'), account('empty', 'bb'), account('off', 'cc', false)];
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  if (pools) {
    setStudioAccounts(home, ['a']);
    setAiModeAccounts(home, ['a']);
    setFlowMusicAccounts(home, ['a']);
    setFlowAccounts(home, ['a']);
  }
  const calls = { probe: 0, execute: 0 };
  const direct = {
    async probe(asked) {
      calls.probe++;
      if (signedOut) throw Object.assign(new Error('private detail'), { code: 'LOGIN_REQUIRED' });
      const now = Date.now();
      return { identity: asked.identity, authenticated: true, model: 'Auto', capabilities: { 'gemini.chat': ['new'] },
        windows: [{ kind: '5h', remainingPercent: asked.id === 'empty' ? 0 : 61.5, resetAt }, { kind: 'week', remainingPercent: 88 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 14_000 };
    },
    async execute(_, name, input, { beforeSend }) {
      beforeSend();
      calls.execute++;
      return { text: '好', externalConversationId: 'c_1', turnId: 'rc_1', model: 'Auto' };
    },
    async close() {},
  };
  const gemini = createAccess(home, { probe() { throw new Error('browser'); } }, definitions, { loadDirect: async () => direct });
  const simulate = result => (...args) => worker(result, signedOut)(...args);
  const store = createStore(join(home, 'tasks.sqlite'), [echoTool, ...gemini.tools,
    ...createStudioTools(home, gemini, { spawnProcess: simulate({ text: '长文', format: 'markdown', sources: [] }) }),
    ...createAiModeTools(home, gemini, { spawnProcess: simulate({ text: '搜到了', sources: [] }) }),
    ...createFlowMusicTools(home, gemini, { spawnProcess: simulate({ credits: 10520, tokens: 126240, tier: 'plus',
      lastRefills: { 'daily-free': { at: '2026-12-26T04:19:19Z', credits: 30 } } }) }),
    ...createNotebookTools(home, gemini, { spawnProcess: simulate({ observedAt: new Date().toISOString(),
      windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 81.125, resetAt })) }) }),
    ...createFlowTools(home, gemini, { spawnProcess: simulate({ credits: 1047, tier: 'pro', refreshAt: 1800090537 }) })]);
  const tasks = createTasks(store, home, gemini);
  const queries = createQueries({ getTask: tasks.getTask, store, gemini }, { pollMs: 20 });
  const token = 'f'.repeat(64);
  const server = http.createServer(createHandler({ store, tasks, token,
    mcp: createMcpHandler({ listTools: tasks.listTools, submit: tasks.submit, getTask: tasks.getTask, queries }) }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(home, 'connection.json'), JSON.stringify({ url, token }));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
  t.after(async () => {
    await client.close();
    queries.close();
    server.closeAllConnections();
    server.close();
    tasks.close();
    await gemini.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function call(name, input = {}) {
    const reply = await client.callTool({ name, arguments: input });
    assert.equal(reply.content.length, 1);
    return reply.isError ? { isError: true, message: reply.content[0].text } : JSON.parse(reply.content[0].text);
  }
  async function finished(task) {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await delay(20)) {
      const current = tasks.getTask(task.id);
      if (!['queued', 'running'].includes(current.status)) return current;
    }
    assert.fail('Task did not finish');
  }
  return { home, store, tasks, gemini, client, calls, call, finished, signIn() { signedOut = false; } };
}

test('the lookups are listed beside the tools, and only task tools get the line about results', async t => {
  const f = await fixture(t);
  const { tools } = await f.client.listTools();
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  assert.deepEqual(tools.slice(-2).map(tool => tool.name), ['task.get', 'quota.status']);
  const submitted = await f.tasks.listTools();
  assert.deepEqual(tools.slice(0, -2).map(tool => tool.name), submitted.map(tool => tool.name));
  for (const tool of submitted) {
    assert.equal(byName.get(tool.name).description, tool.description + '返回任务编号后，用查任务的工具 task.get 取结果。');
  }
  for (const name of ['task.get', 'quota.status']) {
    assert.deepEqual(byName.get(name).annotations, { readOnlyHint: true });
    assert.ok(!byName.get(name).description.includes('返回任务编号后'));
  }
  assert.deepEqual(byName.get('task.get').inputSchema.required, ['id']);
  assert.equal(byName.get('task.get').inputSchema.properties.waitSeconds.maximum, 60);
  assert.equal(byName.get('quota.status').inputSchema.required, undefined);
});

test('task.get answers with exactly what the resource holds, for every pool, and creates nothing', async t => {
  const f = await fixture(t);
  const submitted = [
    await f.tasks.submit('gemini.chat', { operation: 'new', prompt: '问', requestId: 'one' }),
    await f.tasks.submit('aistudio.generate', { prompt: '写', requestId: 'two' }),
    await f.tasks.submit('aimode.search', { query: '查', requestId: 'three' }),
    await f.tasks.submit('test.echo', { text: '图', writeFile: true }),
  ];
  for (const task of submitted) assert.equal((await f.finished(task)).status, 'succeeded');
  const count = f.store.list().length;
  for (const task of submitted) {
    const resource = await f.client.readResource({ uri: 'tasks:///' + task.id });
    const reply = await f.client.callTool({ name: 'task.get', arguments: { id: task.id } });
    assert.equal(reply.content[0].text, resource.contents[0].text);
    assert.notEqual(reply.isError, true);
  }
  const echoed = await f.call('task.get', { id: submitted[3].id, waitSeconds: 5 });
  assert.ok(echoed.result.artifact.endsWith('echo.txt'));
  assert.equal(f.store.list().length, count);
  assert.equal(f.calls.execute, 1);
});

test('a failed task is an answer, an unknown number and bad input are errors', async t => {
  const f = await fixture(t);
  const failed = { id: 'failed-task', tool: 'gemini.chat', status: 'failed', error: 'REFUSED: 例子', remoteState: 'completed',
    accountId: 'a', input: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  f.store.save(failed);
  assert.deepEqual(await f.call('task.get', { id: failed.id, waitSeconds: 30 }), failed);
  const missing = await f.call('task.get', { id: 'no-such-task', waitSeconds: 30 });
  assert.equal(missing.isError, true);
  assert.match(missing.message, /没有找到任务 no-such-task/);
  for (const [input, message] of [[{}, /缺少必填字段 id/], [{ id: 'x', waitSeconds: 61 }, /waitSeconds/],
    [{ id: 'x', cancel: true }, /不接受字段 cancel/]]) {
    await assert.rejects(f.client.callTool({ name: 'task.get', arguments: input }), { code: ErrorCode.InvalidParams, message });
  }
  await assert.rejects(f.client.callTool({ name: 'quota.status', arguments: { pool: 'other' } }),
    { code: ErrorCode.InvalidParams, message: /pool 只能是 gemini\/aistudio\/aimode\/flowmusic/ });
});

test('waiting returns when the time is up and leaves the task running', async t => {
  const f = await fixture(t);
  const task = await f.tasks.submit('test.echo', { text: '慢', delayMs: 60_000 });
  const started = Date.now();
  const still = await f.call('task.get', { id: task.id, waitSeconds: 1 });
  assert.ok(Date.now() - started >= 900);
  assert.equal(still.status, 'running');
  assert.equal(f.tasks.getTask(task.id).status, 'running');
  assert.equal(f.store.list().length, 1);
  // Without a wait it answers at once.
  assert.equal((await f.call('task.get', { id: task.id })).status, 'running');
});

test('waiting returns as soon as the task ends', async t => {
  const f = await fixture(t);
  const task = await f.tasks.submit('test.echo', { text: '快', delayMs: 500 });
  const started = Date.now();
  const done = await f.call('task.get', { id: task.id, waitSeconds: 60 });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result.text, '快');
  assert.ok(Date.now() - started < 30_000);
});

test('a result still being fetched is waited for, and closing the service ends the wait', async () => {
  const fetching = { id: 'x', status: 'interrupted', recovery: { state: 'fetching' } };
  const states = [fetching, fetching, { id: 'x', status: 'succeeded' }];
  const queries = createQueries({ getTask: () => states.length > 1 ? states.shift() : states[0] }, { pollMs: 5 });
  const [get] = queries.tools;
  assert.equal(JSON.parse((await get.call({ id: 'x', waitSeconds: 30 })).content[0].text).status, 'succeeded');

  states.splice(0, states.length, { id: 'x', status: 'queued' });
  const gone = new AbortController();
  const left = get.call({ id: 'x', waitSeconds: 60 }, gone.signal);
  setTimeout(() => gone.abort(), 30);
  assert.equal(JSON.parse((await left).content[0].text).status, 'queued');
  const held = get.call({ id: 'x', waitSeconds: 60 });
  setTimeout(() => queries.close(), 30);
  assert.equal(JSON.parse((await held).content[0].text).status, 'queued');
});

test('quota.status gives the numbers of Gemini accounts and says which can take work', async t => {
  const f = await fixture(t);
  const { pools, readAt } = await f.call('quota.status');
  assert.ok(Date.parse(readAt));
  assert.deepEqual(Object.keys(pools), ['gemini', 'aistudio', 'aimode', 'flowmusic', 'flow', 'notebook']);
  const { gemini } = pools;
  assert.equal(gemini.enabled, true);
  assert.equal(gemini.remaining, undefined);
  const [a, empty, off] = gemini.accounts;
  assert.deepEqual(a, { accountId: 'a', enabled: true, usable: true, quotaState: 'available',
    windows: [{ kind: '5h', remainingPercent: 61.5, resetAt }, { kind: 'week', remainingPercent: 88 }], observedAt: a.observedAt });
  assert.ok(Date.parse(a.observedAt));
  assert.equal(empty.usable, false);
  assert.equal(empty.reason, 'Quota exhausted');
  assert.equal(empty.windows[0].remainingPercent, 0);
  assert.deepEqual(off, { accountId: 'off', enabled: false, usable: false, reason: 'Disabled', quotaState: 'unknown' });
  assert.equal(f.calls.execute, 0);
  assert.equal(f.store.list().length, 0);
});

test('quota.status gives no numbers for AI Studio and AI Mode, only what keeps an account resting', async t => {
  const f = await fixture(t);
  for (const pool of ['aistudio', 'aimode']) {
    assert.deepEqual((await f.call('quota.status', { pool })).pools, {
      [pool]: { enabled: true, remaining: 'Google 不提供剩余额度', accounts: [{ accountId: 'a', enabled: true, resting: false }] },
    });
  }
  noteStudioQuota(f.home, 'a', 'try again in 2 hours');
  noteModel(f.home, 'a', 'gemini-4-carbon');
  noteModeQuota(f.home, 'a', 'try again in 3 hours');
  notePause(f.home, 'unusual traffic');
  const { pools } = await f.call('quota.status', { accountId: 'a' });
  const [studio] = pools.aistudio.accounts;
  assert.equal(studio.resting, true);
  assert.match(studio.quotaExhausted.until, /^\d{4}-\d{2}-\d{2} /);
  assert.equal(studio.cannot[0].what, 'gemini-4-carbon');
  const [mode] = pools.aimode.accounts;
  assert.equal(mode.resting, true);
  assert.match(mode.quotaExhausted.until, /^\d{4}-\d{2}-\d{2} /);
  assert.equal(mode.paused.said, 'unusual traffic');
  assert.ok(!JSON.stringify([pools.aistudio, pools.aimode]).includes('remainingPercent'));
});

test('quota.status filters by pool and account, and does not probe Gemini when asked about another pool', async t => {
  const f = await fixture(t);
  await f.call('quota.status', { pool: 'aistudio' });
  await f.call('quota.status', { pool: 'aimode' });
  assert.equal(f.calls.probe, 0);
  const one = await f.call('quota.status', { accountId: 'empty' });
  assert.deepEqual(one.pools.gemini.accounts.map(account => account.accountId), ['empty']);
  assert.deepEqual(one.pools.aistudio.accounts, []);
  assert.equal(one.pools.aistudio.note, '这个池里没有这个账号');
  // The snapshot lives for a while: asking again does not look again.
  const probes = f.calls.probe;
  assert.equal(probes, 1);
  await f.call('quota.status', { pool: 'gemini', accountId: 'empty' });
  assert.equal(f.calls.probe, probes);
});

test('the lookups stay when the pools are switched off, and say so', async t => {
  const f = await fixture(t);
  const task = await f.tasks.submit('test.echo', { text: '旧' });
  await f.finished(task);
  for (const pool of ['test', 'gemini', 'aistudio', 'aimode', 'flowmusic', 'flow', 'notebook']) f.tasks.setEnabled('pool', pool, false);
  assert.deepEqual((await f.client.listTools()).tools.map(tool => tool.name), ['task.get', 'quota.status']);
  assert.equal((await f.call('task.get', { id: task.id })).result.text, '旧');
  const { pools } = await f.call('quota.status');
  assert.deepEqual(Object.values(pools).map(pool => pool.enabled), [false, false, false, false, false, false]);
  assert.equal(pools.gemini.accounts.length, 3);
});

test('an empty install says that nothing is set up', async t => {
  const f = await fixture(t, { pools: false });
  rmSync(join(f.home, 'accounts.json'));
  const { pools } = await f.call('quota.status');
  for (const pool of Object.values(pools)) {
    assert.deepEqual(pool.accounts, []);
    assert.equal(pool.note, '没有开通账号');
  }
});

test('an answer being refreshed is waited for, and a failed read is said', async () => {
  const answers = [
    { accounts: [{ id: 'a', enabled: true, quotaState: 'available', supportedOperations: { 'gemini.chat': ['new'] }, refreshing: true }] },
    { accounts: [{ id: 'a', enabled: true, quotaState: 'available', supportedOperations: { 'gemini.research': ['status', 'get'] },
      reason: 'Previous submission unresolved', pending: { taskId: 'waiting' } }] },
  ];
  const store = { describe: () => ({ pools: [{ id: 'gemini', enabled: true }], tools: [] }) };
  const read = async gemini => {
    const queries = createQueries({ store, gemini }, { pollMs: 5 });
    return JSON.parse((await queries.tools[1].call({ pool: 'gemini' })).content[0].text).pools.gemini;
  };
  assert.deepEqual((await read({ describe: async () => answers.length > 1 ? answers.shift() : answers[0] })).accounts, [
    { accountId: 'a', enabled: true, usable: false, reason: 'Previous submission unresolved', quotaState: 'available',
      pendingTaskId: 'waiting' }]);
  assert.deepEqual(await read({ describe: async () => { throw new Error('private'); } }),
    { enabled: true, accounts: [], note: '这次没读到 Gemini 账号状态，稍后再试' });
});

test('the stdio bridge offers both lookups under their underscore names', async t => {
  const f = await fixture(t);
  const task = await f.tasks.submit('test.echo', { text: '经由转接', delayMs: 300 });
  const client = new Client({ name: 'bridge', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [stdio],
    env: { ...process.env, GAM_HOME: f.home } }));
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  for (const key of ['manage', 'sources', 'ask', 'studio']) {
    const name = 'notebook.' + key;
    const matches = tools.filter(tool => tool.name === 'notebook_' + key);
    assert.equal(matches.length, 1, name);
    const [{ description, inputSchema }] = matches;
    const summary = helpText(name).split('\n')[0].slice(name.length + 1);
    const expected = summary.replaceAll('notebook.ask', 'notebook_ask');
    assert.ok(expected.trim() && description.startsWith(expected), name);
    assert.doesNotMatch(description, /\bnotebook\.ask\b/);
    const operations = operationsFor(name);
    const fields = new Set(operations.flatMap(op => Object.keys(op.shape)));
    if (key !== 'ask') {
      fields.add('operation');
      assert.deepEqual(inputSchema.properties.operation.enum, operations.map(op => op.name));
    }
    assert.deepEqual(new Set(Object.keys(inputSchema.properties)), fields, name);
  }
  assert.ok(names.includes('task_get') && names.includes('quota_status'));
  const reply = await client.callTool({ name: 'task_get', arguments: { id: task.id, waitSeconds: 30 } });
  assert.equal(JSON.parse(reply.content[0].text).result.text, '经由转接');
  const quota = await client.callTool({ name: 'quota_status', arguments: { pool: 'aimode' } });
  assert.equal(JSON.parse(quota.content[0].text).pools.aimode.accounts[0].accountId, 'a');
});

test('every pool reports the same local login command and drops old failures after login', async t => {
  const f = await fixture(t, { signedOut: true });
  const reason = 'LOGIN_REQUIRED: 还没登录 Google：跟我说「登录」，或在本机运行 gmax login a';
  for (const [name, input] of [['aistudio.generate', { prompt: '写' }], ['aimode.search', { query: '查' }]]) {
    const task = await f.finished(await f.tasks.submit(name, { ...input, requestId: name }));
    assert.ok(task.error.startsWith(reason), task.error);
    assert.doesNotMatch(task.error, /private detail/);
  }
  const before = await f.call('quota.status', { accountId: 'a' });
  for (const pool of Object.values(before.pools)) assert.equal(pool.accounts[0].reason, reason.slice('LOGIN_REQUIRED: '.length));
  f.signIn();
  mkdirSync(join(f.home, 'direct'), { recursive: true });
  const file = join(f.home, 'direct', createHash('sha256').update('a').digest('hex') + '.login.json');
  writeFileSync(file, JSON.stringify({ code: 'ACCOUNT_BUSY', account: 'a', stage: '等待账号', reason: '稍后重试。' }));
  assert.equal(lastFailure(f.home, 'a'), '上次登录未完成（a）等待账号 [ACCOUNT_BUSY] 稍后重试。');
  writeFileSync(file, JSON.stringify({ code: 'OK', account: 'a' }));
  assert.equal(lastFailure(f.home, 'a'), undefined);
  const after = await f.call('quota.status', { accountId: 'a' });
  for (const pool of Object.values(after.pools)) assert.equal(pool.accounts[0].reason, undefined);
  assert.equal(after.pools.gemini.accounts[0].usable, true);
  assert.equal(after.pools.notebook.accounts[0].windows[0].remainingPercent, 81.125);
  assert.equal(after.pools.flow.accounts[0].credits, 1047);
  assert.equal(after.pools.flowmusic.accounts[0].credits, 10520);
});
