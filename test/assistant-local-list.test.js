import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHandler } from '../src/http.js';
import { loginTool } from '../src/login-tool.js';
import { createMcpHandler } from '../src/mcp.js';
import { createQueries } from '../src/queries.js';
import { handshake } from '../src/setup-clients.js';
import { runBridge } from '../src/stdio.js';
import { echoTool } from '../src/tools/echo.js';

const local = { _meta: { 'gam/localList': true } };

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-local-list-'));
  const token = randomBytes(32).toString('hex');
  const state = { catalogs: 0, calls: 0, visible: true, requests: [] };
  function unexpected() {
    state.calls++;
    throw Error('unexpected tool or account access');
  }
  const queries = createQueries({ home, getTask: unexpected, store: { describe: unexpected },
    gemini: { readQuota: unexpected, describe: unexpected }, logins: { list: unexpected } });
  queries.tools.push(loginTool(home, { open: unexpected }));
  const mcp = createMcpHandler({
    listTools() {
      state.catalogs++;
      return state.visible ? [echoTool] : [];
    },
    submit: unexpected, getTask: unexpected, queries,
  });
  const server = createServer(createHandler({ token, mcp(req, res, body) {
    if (body.method === 'tools/list') state.requests.push(body.params);
    return mcp(req, res, body);
  } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    queries.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'connection.json'), JSON.stringify({ url, token }));
  return { home, state, token, url, queries };
}

test('HTTP advertises a strict opt-in list of registered local tools only', async t => {
  const { url, token, state, queries } = await fixture(t);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'),
    { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
  try {
    assert.deepEqual(client.getServerCapabilities().experimental['gam/localList'], {});
    const { tools } = await client.listTools(local);
    assert.deepEqual(tools.map(tool => tool.name), queries.tools.map(tool => tool.name));
    assert.equal(state.catalogs, 0);
    assert.deepEqual(tools.find(tool => tool.name === 'task.get').inputSchema.required, ['id']);
    const normal = await client.listTools({ _meta: { 'gam/localList': 'true' } });
    assert.equal(normal.tools[0].name, 'test.echo');
    assert.deepEqual(normal.tools.slice(1), tools);
    assert.equal(state.catalogs, 1);
    assert.equal(state.calls, 0);
  } finally { await client.close(); }
});

test('installer handshake verifies the real bridge with empty and populated account files', async t => {
  const { home, state, queries } = await fixture(t);
  for (const accounts of [[], [{ id: 'example', enabled: true, transport: 'gemini-webapi', identity: 'a'.repeat(64) }]]) {
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
    assert.equal(await handshake(home), true);
  }
  queries.tools.pop();
  assert.equal(await handshake(home), false);
  assert.deepEqual(state.requests, [local, local, local]);
  assert.equal(state.catalogs, 0);
  assert.equal(state.calls, 0);
});

test('diagnostics do not start polling or change the ordinary discovery fingerprint', async t => {
  const { home, state } = await fixture(t);
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  let polls = 0;
  const running = runBridge({ home, input, output, pollDelay: () => { polls++; return 60000; } });
  const notifications = [];
  let id = 0;
  async function rpc(method, params) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    while (true) {
      const reply = JSON.parse((await replies.next()).value);
      if (reply.method) { notifications.push(reply.method); continue; }
      assert.equal(reply.id, id);
      assert.ok(!reply.error);
      return reply.result;
    }
  }
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'test', version: '1' } });
    assert.deepEqual(init.capabilities.experimental['gam/localList'], {});
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const diagnostic = await rpc('tools/list', local);
    assert.deepEqual(diagnostic.tools.map(t => t.name), ['task_get', 'quota_status', 'account_login']);
    await rpc('ping');
    assert.equal(polls, 0);
    assert.equal(state.catalogs, 0);
    const first = await rpc('tools/list');
    assert.ok(first.tools.some(t => t.name === 'test_echo'));
    assert.deepEqual(await rpc('tools/list', local), diagnostic);
    assert.deepEqual(await rpc('tools/list'), first);
    assert.deepEqual(notifications, []);
    state.visible = false;
    await rpc('tools/list', local);
    assert.deepEqual(notifications, []);
    await rpc('tools/list');
    assert.deepEqual(notifications, ['notifications/tools/list_changed']);
    assert.equal(state.catalogs, 3);
    assert.ok(polls > 0);
    assert.equal(state.calls, 0);
  } finally {
    input.end();
    await running;
    lines.close();
  }
});
