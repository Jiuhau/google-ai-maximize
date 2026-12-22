import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { createGemini } from '../src/gemini/index.js';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { createMcpHandler } from '../src/mcp.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const agent = 'gemini.agent';
const testDir = fileURLToPath(new URL('.', import.meta.url));
const options = { timeout: 5000 };

async function fixture(t) {
  const home = await mkdtemp(path.join(testDir, '.errors-fixture-'));
  const account = {
    id: 'first',
    browser: 'fixture-first',
    identity: createHash('sha256').update('fixture-first').digest('hex'),
    enabled: true,
    verified: { [agent]: ['status'] },
  };
  const executions = [];
  const provider = {
    async probe() {
      return {
        identity: account.identity,
        paidFallbackDisabled: true,
        windows: [{ kind: '5h', remainingPercent: 80 }, { kind: 'week', remainingPercent: 80 }],
        capabilities: { [agent]: ['status'] },
        model: 'fixture-model',
      };
    },
    async execute() { executions.push(true); },
    async close() {},
  };
  await writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const gemini = createGemini(home, provider);
  const store = createStore(path.join(home, 'tasks.sqlite'), gemini.tools);
  const tasks = createTasks(store, home, gemini);
  const token = randomBytes(32).toString('hex');
  const mcp = createMcpHandler({ listTools: tasks.listTools, submit: tasks.submit, getTask: tasks.getTask });
  const server = http.createServer(createHandler({ store, tasks, mcp, token }));
  await listenLoopback(server);
  const client = new Client({ name: 'tool-errors-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await tasks.close();
    await gemini.close();
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await client.connect(new StreamableHTTPClientTransport(
    new URL('http://127.0.0.1:' + server.address().port + '/mcp'),
    { requestInit: { headers: { Authorization: 'Bearer ' + token } } },
  ), options);

  // Returns the message an MCP caller sees; nothing may be recorded or sent.
  async function refusal(args) {
    let message;
    try {
      const result = await client.callTool({ name: agent, arguments: args }, undefined, options);
      assert.equal(result.isError, true, JSON.stringify(result));
      message = result.content[0].text;
    } catch (error) {
      assert.equal(error.code, ErrorCode.InvalidParams, String(error));
      message = error.message;
    }
    assert.deepEqual(await store.list(), []);
    assert.equal(executions.length, 0);
    return message;
  }

  return { tasks, store, refusal };
}

test('a listed tool explains bad parameters instead of claiming to be unavailable', async t => {
  const { tasks, refusal } = await fixture(t);
  assert.deepEqual((await tasks.listTools()).map(tool => tool.name), [agent]);

  const cases = [
    [{ operation: 'status' }, [/缺少必填字段 agentId/]],
    [{ operation: 'status', agentId: '' }, [/agentId/]],
    [{ operation: 'status', agentId: 'private-guess' }, [/agentId/, /找不到/]],
    [{ operation: 'status', agentId: 'private-guess', accountId: 'first' }, [/accountId/]],
    [{ operation: 'get', agentId: 'private-guess' }, [/get 操作当前没有开放/, /可用操作：status/]],
    [{ operation: 'list' }, [/operation/, /start/, /当前可用操作：status/]],
    [{}, [/operation/, /当前可用操作：status/]],
    [{ operation: 'status', agentId: 'x', taskId: 'private-guess' }, [/不接受字段 taskId/]],
  ];
  for (const [args, expected] of cases) {
    const message = await refusal(args);
    assert.doesNotMatch(message, /Tool unavailable/, JSON.stringify(args));
    assert.match(message, /remoteState=notStarted/);
    assert.doesNotMatch(message, /private-guess/);
    for (const pattern of expected) assert.match(message, pattern, JSON.stringify(args));
  }
  await assert.rejects(tasks.submit(agent, { operation: 'get', agentId: 'x' }),
    { statusCode: 404, remoteState: 'notStarted' });
});

test('a tool that really is unavailable keeps saying so', async t => {
  const { tasks, store, refusal } = await fixture(t);
  tasks.setEnabled('tool', agent, false);
  assert.equal(store.isToolEnabled(store.getTool(agent)), false);
  assert.match(await refusal({ operation: 'status', agentId: 'x' }), /Tool unavailable: gemini\.agent$/);
});
