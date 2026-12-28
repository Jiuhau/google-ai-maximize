import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { makeHistory } from '../src/history.js';
import { createMcpHandler } from '../src/mcp.js';
import { onboarding } from '../src/login-tool.js';
import { createNotebookTools } from '../src/notebook.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');

const researchWorker = join(import.meta.dirname, '../direct/notebook_research_e2e.py');

function historyTest(name, research, run) {
  test(name, { skip: !existsSync(python) || research && !existsSync(researchWorker), timeout: 60000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'history-test-'));
    const home = mkdtempSync(join(root, 'home-'));
    const accountId = research ? 'fake-a' : 'fake-b';
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
      { id: accountId, displayName: '示例乙', identity: (research ? 'a' : 'b').repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    const gemini = { dedicated: () => true, occupy: (_, run) => run() };
    const calls = [];
    const tools = createNotebookTools(home, gemini, { spawnProcess(exe, args, opts) {
      assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
      assert.match(args[2], /notebook_worker\.py$/);
      const worker = research ? [researchWorker] : [args[2].replace(/worker\.py$/, 'e2e.py'), 'normal'];
      const child = spawn(exe, ['-I', '-B', ...worker], opts);
      const end = child.stdin.end.bind(child.stdin);
      child.stdin.end = (line, ...rest) => {
        calls.push(JSON.parse(line));
        return end(line, ...rest);
      };
      return child;
    } });
    const store = createStore(join(home, 'test.sqlite'), tools);
    const tasks = createTasks(store, home, gemini, onboarding(home, store));
    const queries = makeHistory({ home, store, tasks });
    const handler = createMcpHandler({ ...tasks, listTools: async () => [], queries });
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      await handler(req, res, JSON.parse(body));
    });
    t.after(() => {
      server.close();
      server.closeAllConnections();
      queries.close();
      tasks.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function rpc(method, params) {
      const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const { result, error } = await response.json();
      assert.equal(error, undefined);
      return result;
    }
    async function call(name, input) {
      const r = await rpc('tools/call', { name, arguments: input });
      assert.ok(!r.isError, r.content[0].text);
      return JSON.parse(r.content[0].text);
    }
    const names = (await rpc('tools/list', {})).tools.map(t => t.name);
    assert.ok(names.includes('task.search') && names.includes('artifact.manage'));
    await run({ accountId, calls, store, tasks, home, root, call, rpc });
  });
}

historyTest('MCP history → same Notebook get → SDK with simulated HTTP → preview and export', false,
  async ({ accountId, calls, store, tasks, home, root, call, rpc }) => {
    const id = randomUUID();
    const notebookId = 'test-book';
    const artifactId = 'deck';
    const createdAt = new Date().toISOString();
    const record = { id, tool: 'notebook.studio', accountId, status: 'failed', remoteState: 'completed', createdAt,
      input: { accountId, operation: 'slides', notebookId, instructions: '示例秘密' },
      progress: { accountId, notebookId, artifactId, ready: true } };
    store.save({ ...record, status: 'queued' });
    store.save({ ...record, status: 'running' });
    store.save(record);
    const found = await call('task.search', { keyword: '示例', type: '幻灯片', account: '示例乙', status: 'completed' });
    assert.equal(found.total, 1);
    assert.equal(found.items[0].recoverable, true);
    assert.doesNotMatch(JSON.stringify(found), /秘密/);
    assert.deepEqual(found.items[0].resume, { accountId, notebookId, artifactId });
    const get = { action: 'recover', taskId: id, requestId: 'example-fetch' };
    const { taskId } = await call('artifact.manage', get);
    assert.equal((await call('artifact.manage', get)).taskId, taskId);
    let row;
    do {
      await delay(30);
      row = tasks.getTask(taskId);
    } while (['queued', 'running'].includes(row.status));
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'studioGet');
    assert.equal(calls[0].accountId, accountId);
    assert.equal(calls[0].notebookId, notebookId);
    assert.equal(calls[0].artifactId, artifactId);
    const preview = await call('artifact.manage', { action: 'preview', taskId });
    assert.equal(preview.mimeType, 'application/pdf');
    assert.equal(preview.metadataOnly, true);
    const result = await call('artifact.manage', { action: 'export', taskIds: [taskId], directory: root });
    assert.ok(existsSync(result.items[0].path));
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
      { id: accountId, identity: 'c'.repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    const rebound = (await call('task.search', { taskId: id })).items[0];
    assert.equal(rebound.recoverable, false);
    assert.deepEqual(rebound.resume, {});
    const denied = await rpc('tools/call', { name: 'artifact.manage', arguments: { ...get, requestId: 'other' } });
    assert.equal(denied.isError, true);
    assert.equal(calls.length, 1);
  });

historyTest('MCP Notebook research → SDK with simulated HTTP → search by type and operation', true,
  async ({ accountId, calls, tasks, call }) => {
    const notebookId = 'test-book';
    async function finish(operation, fields) {
      const { id } = await call('notebook.sources', { accountId, notebookId, operation, ...fields,
        requestId: 'example-' + operation });
      let row;
      do {
        await delay(30);
        row = tasks.getTask(id);
      } while (['queued', 'running'].includes(row.status));
      assert.equal(row.status, 'succeeded', row.error);
      return row.result;
    }
    const { researchId } = await finish('researchStart', { mode: 'fast', query: 'example topic' });
    const status = await finish('researchStatus', { researchId });
    for (const type of ['研究', 'Research']) {
      const found = await call('task.search', { type });
      assert.equal(found.total, 2);
      assert.ok(found.items.every(row => row.resume.researchId === researchId));
      assert.deepEqual(found.items.map(row => row.operation), ['researchStatus', 'researchStart']);
    }
    assert.equal((await call('task.search', { type: 'researchStatus' })).total, 1);
    const imported = await finish('researchImport', { researchId, resultIds: [status.results[0].resultId] });
    const all = await call('task.search', { type: '研究' });
    assert.equal(all.total, 3);
    assert.deepEqual(all.items[0].resume.sourceIds, imported.sourceIds);
    assert.equal(calls.length, 3);
  });
