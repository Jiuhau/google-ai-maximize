import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
const exec = promisify(execFile);
const requestOptions = { timeout: 5000 };
// Listed whatever the pool and tool switches say.
const lookups = ['task.get', 'quota.status', 'account.login', 'assistant.guide', 'quota.estimate',
  'quota.usage', 'task.search', 'artifact.manage', 'workflow.run'];

async function waitFor(description, read, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

test('CLI and MCP share tasks, artifacts and tool preferences', { timeout: 60000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-interop-'));
  const env = { ...process.env, GAM_HOME: home, GAM_LOGIN_REHEARSAL: '1' };
  const clients = new Set();
  const server = spawn(process.execPath, [main, 'serve'], {
    env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let launchError;
  let stderr = '';
  server.on('error', error => { launchError = error; });
  server.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const serverClosed = new Promise(resolve => server.once('close', resolve));

  t.after(async () => {
    try {
      await Promise.all([...clients].map(client => client.close()));
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
      await serverClosed;
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const connection = await waitFor('connection.json', async () => {
    if (launchError) throw launchError;
    assert.equal(server.exitCode, null, stderr);
    assert.equal(server.signalCode, null, stderr);
    try {
      return JSON.parse(await readFile(path.join(home, 'connection.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  // Includes the service's module loading, which can exceed 10 s on a busy machine.
  }, 30000);
  assert.match(connection.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(typeof connection.token, 'string');
  assert.ok(connection.token.length > 0);

  async function cli(...args) {
    const { stdout, stderr } = await exec(process.execPath, [main, ...args], {
      env, windowsHide: true, timeout: 5000, encoding: 'utf8',
    });
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  }

  async function connect() {
    const client = new Client({ name: 'gam-interop-test', version: '1.0.0' });
    clients.add(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.url + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
    }), requestOptions);
    return client;
  }

  async function toolNames(client) {
    const response = await client.listTools(undefined, requestOptions);
    return response.tools.map(tool => tool.name);
  }

  const first = await connect();
  const initial = await toolNames(first);
  assert.equal(initial.length, 39);
  assert.equal(new Set(initial).size, 39);
  for (const name of ['gemini.chat', 'flow.image', 'flowmusic.song', 'aistudio.generate', 'aimode.search', 'notebook.manage', 'notebook.sources', 'notebook.ask', 'notebook.studio', ...lookups]) {
    assert.ok(initial.includes(name), name);
  }
  assert.ok(!initial.includes('gemini.podcast'));
  assert.deepEqual((await first.listPrompts()).prompts.map(p => p.name), ['login']);
  const httpPrompt = (await first.getPrompt({ name: 'login' })).messages[0].content.text;
  assert.match(httpPrompt, /\baccount\.login\b/);
  assert.doesNotMatch(httpPrompt, /\baccount_login\b/);
  const bridge = new Client({ name: 'gam-interop-stdio', version: '1' });
  clients.add(bridge);
  await bridge.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url))], env }), requestOptions);
  assert.deepEqual((await toolNames(bridge)).sort(), initial.map(name => name.replaceAll('.', '_')).sort());
  const stdioPrompt = (await bridge.getPrompt({ name: 'login' })).messages[0].content.text;
  assert.equal(stdioPrompt, httpPrompt.replace('account.login', 'account_login'));
  const rehearsal = await bridge.callTool({ name: 'account_login', arguments: {} });
  assert.equal(rehearsal.content[0].text, '演练模式，未打开登录窗口。本机账号名为 personal。');
  await bridge.close();
  clients.delete(bridge);
  const login = await first.callTool({ name: 'account.login', arguments: {} });
  assert.equal(login.content[0].text, '演练模式，未打开登录窗口。本机账号名为 personal。');
  for (const name of ['gemini.chat', 'flow.image', 'flowmusic.song', 'aistudio.generate', 'aimode.search', 'notebook.ask']) {
    const empty = await first.callTool({ name, arguments: {} });
    assert.equal(empty.isError, true);
    assert.match(empty.content[0].text, /^还没登录 Google/);
  }
  const blocked = await first.callTool({ name: 'gemini.chat', arguments: { operation: 'new', prompt: 'hello', requestId: 'first' } });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.content[0].text, '还没登录 Google：跟我说「登录」，或在本机运行 gmax login');
  await cli('pool', 'flow', 'off');
  assert.ok(!(await toolNames(first)).includes('flow.image'));
  await cli('pool', 'flow', 'on');

  const text = '跨接口验证 — Hello 👋';
  const call = await first.callTool({
    name: 'test.echo', arguments: { text, delayMs: 1500, writeFile: true },
  }, undefined, requestOptions);
  assert.notEqual(call.isError, true);
  assert.equal(call.content.length, 1);
  assert.equal(call.content[0].type, 'text');
  const submitted = JSON.parse(call.content[0].text);
  assert.equal(typeof submitted.id, 'string');
  assert.equal(submitted.tool, 'test.echo');
  assert.equal(submitted.status, 'queued');
  await first.close();
  clients.delete(first);

  const completed = await waitFor('task completion through CLI', async () => {
    const task = await cli('get', submitted.id);
    assert.equal(task.id, submitted.id);
    if (['queued', 'running'].includes(task.status)) return undefined;
    assert.equal(task.status, 'succeeded', JSON.stringify(task));
    return task;
  });
  assert.equal(completed.result.text, text);
  assert.equal(await readFile(completed.result.artifact, 'utf8'), text);

  const second = await connect();
  const uri = `tasks:///${submitted.id}`;
  const resource = await second.readResource({ uri }, requestOptions);
  assert.equal(resource.contents.length, 1);
  assert.equal(resource.contents[0].uri, uri);
  assert.equal(resource.contents[0].mimeType, 'application/json');
  assert.deepEqual(JSON.parse(resource.contents[0].text), completed);
  const looked = await second.callTool({ name: 'task.get', arguments: { id: submitted.id } }, undefined, requestOptions);
  assert.equal(looked.content[0].text, resource.contents[0].text);

  async function assertUnavailable() {
    assert.deepEqual(await toolNames(second), initial.filter(name => name !== 'test.echo'));
    await assert.rejects(cli('run', 'test.echo', JSON.stringify({ text: 'disabled' })), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /^Tool unavailable\s*$/);
      return true;
    });
    await assert.rejects(second.callTool({
      name: 'test.echo', arguments: { text: 'disabled' },
    }, undefined, requestOptions), {
      code: ErrorCode.InvalidParams,
      message: /Tool unavailable: test\.echo/,
    });
  }

  await cli('pool', 'test', 'off');
  await assertUnavailable();
  await cli('pool', 'test', 'on');
  assert.deepEqual(await toolNames(second), initial);

  await cli('tool', 'test.echo', 'off');
  await assertUnavailable();
  await cli('pool', 'test', 'off');
  await cli('pool', 'test', 'on');
  await assertUnavailable();
  const preferences = await cli('tools');
  assert.equal(preferences.pools.find(pool => pool.id === 'test').enabled, true);
  const echo = preferences.tools.find(tool => tool.id === 'test.echo');
  assert.equal(echo.enabled, false);
  assert.equal(echo.effective, false);

  await cli('tool', 'test.echo', 'on');
  assert.deepEqual(await toolNames(second), initial);
  const listed = await cli('list');
  assert.deepEqual(listed.tasks.map(({ id, tool, status }) => ({ id, tool, status })),
    [{ id: completed.id, tool: 'test.echo', status: 'succeeded' }]);
  assert.deepEqual(await cli('get', completed.id), completed);
});
