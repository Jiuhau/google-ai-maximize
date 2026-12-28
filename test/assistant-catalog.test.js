import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHandler } from '../src/http.js';
import { createMcpHandler } from '../src/mcp.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGemini } from '../src/gemini/index.js';
import { createStore } from '../src/store.js';
import { echoTool } from '../src/tools/echo.js';
import { createStudioTools } from '../src/aistudio.js';
import { createAiModeTools } from '../src/aimode.js';
import { createFlowTools } from '../src/flow.js';
import { createFlowMusicTools } from '../src/flowmusic.js';
import { createNotebookTools } from '../src/notebook.js';
import { createQueries } from '../src/queries.js';
import { loginTool, onboarding } from '../src/login-tool.js';
import { makeHistory } from '../src/history.js';
import { makeWorkflow } from '../src/workflow.js';
import { makeQuotaInsights } from '../src/quota-insights.js';
import { makeAssistant } from '../src/assistant.js';

test('both transports agree on all 39 schemas, guide examples and read-only first steps', async t => {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const home = mkdtempSync(join(tmpdir(), 'gam-guide-catalog-'));
  cleanup.defer(() => rmSync(home, { recursive: true, force: true }));
  let calls = 0;
  function unexpected() { calls++; throw Error('unexpected side effect'); }
  const gemini = createGemini(home, { probe: unexpected, execute: unexpected });
  cleanup.defer(() => gemini.close());
  const store = createStore(':memory:', [echoTool, ...gemini.tools,
    ...[createStudioTools, createAiModeTools, createFlowMusicTools, createFlowTools, createNotebookTools]
      .flatMap(create => create(home, gemini, { spawnProcess: unexpected }))]);
  cleanup.defer(() => store.close());
  const access = onboarding(home, store);
  const queries = createQueries({ home, store, gemini, getTask: unexpected });
  cleanup.defer(() => queries.close());
  queries.tools.push(loginTool(home, { open: unexpected }));
  const env = { home, store, gemini, access, queries, tasks: { submit: unexpected }, readQuota: unexpected };
  for (const make of [makeQuotaInsights, makeHistory, makeWorkflow, makeAssistant]) {
    const feature = make(env);
    cleanup.defer(() => feature.close?.());
    queries.tools.push(...feature.tools);
  }
  const tools = [...access.catalog(), ...queries.tools];
  const token = randomBytes(32).toString('hex');
  const server = createServer(createHandler({ token, mcp: createMcpHandler({
    listTools: access.catalog, queries, submit: unexpected, getTask: unexpected,
  }) }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.defer(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'connection.json'), JSON.stringify({ url, token }));
  assert.equal(new Set(tools.map(tool => tool.name)).size, 39);
  const http = new Map();
  function compare(key, value, stdio) {
    if (!stdio) return http.set(key, value);
    // For the real catalog the only differences allowed are registered tool names.
    let expected = JSON.stringify(http.get(key));
    for (const { name } of tools) expected = expected.replaceAll(name, name.replaceAll('.', '_'));
    assert.deepEqual(value, JSON.parse(expected), key);
  }
  for (const stdio of [false, true]) {
    const client = new Client({ name: 'offline-guide', version: '1' });
    const exposed = name => stdio ? name.replaceAll('.', '_') : name;
    try {
      await client.connect(stdio ? new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url))], env: { GAM_HOME: home } })
        : new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
      compare('instructions', client.getInstructions(), stdio);
      const catalog = (await client.listTools()).tools;
      compare('catalog including schemas', catalog, stdio);
      const names = catalog.map(tool => tool.name);
      assert.match(catalog.find(t => t.name === exposed('flowmusic.song')).description, /flowmusic\.app/);
      const description = catalog.find(t => t.name === exposed('assistant.guide')).description;
      const examples = [...description.matchAll(/\{"action":[^{}]+\}/g)].map(m => JSON.parse(m[0]));
      assert.deepEqual(examples, [
        { action: 'recommend', intent: 'image' }, { action: 'guide', tool: exposed('task.get') },
      ]);
      for (const args of examples) {
        const result = await client.callTool({ name: exposed('assistant.guide'), arguments: args });
        assert.ok(!result.isError);
        const data = JSON.parse(result.content[0].text);
        if (args.action === 'guide') assert.equal(data.tool, args.tool);
        else assert.equal(data.recommendation, null); // No accounts in this isolated install.
      }
      assert.deepEqual(names, tools.map(t => exposed(t.name)));
      for (const { name, inputSchema } of tools) {
        const reply = await client.callTool({ name: exposed('assistant.guide'),
          arguments: { action: 'guide', tool: exposed(name) } });
        assert.ok(!reply.isError, name);
        const info = JSON.parse(reply.content[0].text);
        compare(name, info, stdio);
        if (name === 'flowmusic.song') assert.match(info.description, /flowmusic\.app/);
        assert.equal(info.tool, exposed(name));
        for (const key of ['description', 'usage', 'constraints']) assert.ok(info[key]?.trim(), name + ' ' + key);
        assert.notEqual(info.usage, '用量未知。', name);
        assert.ok(info.examples.length, name);
        if (name === 'task.get') assert.match(info.examples[0].id, /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/);
        for (const args of info.examples) {
          assert.ok(inputSchema.safeParse(args).success, name);
          if (args.tool) assert.ok(names.includes(args.tool), args.tool);
        }
      }
      if (stdio) {
        const guide = queries.tools.find(t => t.name === 'assistant.guide');
        const unchanged = 'flowmusic.app cdn.flowmusic.app task.get.example.org https://example.org/task.get?q=flow.video task.get.json docs/task.get';
        const data = { accountId: 'task.get', displayName: 'gemini.chat', prompt: '用 task.get', filename: 'flow.video' };
        const sample = { description: '用 task.get ' + unchanged, next: '查 quota.status',
          examples: [{ tool: 'flow.video', ...data }], pools: [{ accounts: [data] }],
          inputSchema: { description: '用 task.get ' + unchanged, default: 'task.get' } };
        const original = guide.call;
        try {
          guide.call = () => ({ content: [{ type: 'text', text: JSON.stringify(sample) }] });
          const result = await client.callTool({ name: 'assistant_guide', arguments: {} });
          assert.deepEqual(JSON.parse(result.content[0].text), {
            description: '用 task_get ' + unchanged, next: '查 quota_status',
            examples: [{ tool: 'flow_video', ...data }], pools: [{ accounts: [data] }],
            inputSchema: { description: '用 task_get ' + unchanged, default: 'task.get' },
          });
        } finally { guide.call = original; }
      }
    } finally { await client.close(); }
  }
  assert.equal(calls, 0);
  assert.deepEqual(store.list(), []);
});
