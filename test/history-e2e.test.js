import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const studioWorker = join(import.meta.dirname, 'notebook-h-wire.py');

function historyTest(name, fixture, run) {
  test(name, { skip: !existsSync(python) || !!fixture && !existsSync(fixture), timeout: 60000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'history-test-'));
    const home = mkdtempSync(join(root, 'home-'));
    const accountId = fixture === studioWorker ? 'example' : fixture ? 'fake-a' : 'fake-b';
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
      { id: accountId, displayName: '示例乙', identity: (fixture ? 'a' : 'b').repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    const gemini = { dedicated: () => true, occupy: (_, run) => run() };
    const calls = [];
    const tools = createNotebookTools(home, gemini, { spawnProcess(exe, args, opts) {
      assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
      assert.match(args[2], /notebook_worker\.py$/);
      const worker = fixture ? [fixture] : [args[2].replace(/worker\.py$/, 'e2e.py'), 'normal'];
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

historyTest('MCP Notebook research → SDK with simulated HTTP → search by type and operation', researchWorker,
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

historyTest('MCP finds delivered Notebook products and stops when the revision receipt disappears', studioWorker,
  async ({ accountId, tasks, calls, call, rpc, home, store }) => {
    async function submit(tool, fields) {
      const { id } = await call(tool, { accountId, notebookId: 'test-book', requestId: randomUUID(), ...fields });
      let row;
      do {
        await delay(30);
        row = tasks.getTask(id);
      } while (['queued', 'running'].includes(row.status));
      assert.equal(row.status, 'succeeded', row.error);
      return id;
    }
    await submit('notebook.ask', { question: 'Example?', outputFormat: 'csv',
      sourceIds: ['00000000-0000-0000-0000-000000000001'] });
    await submit('notebook.studio', { operation: 'downloadAll', limit: 3 });
    for (const [type, total] of [['表格', 2], ['CSV', 2], ['测验', 1], ['学习卡', 1]]) {
      assert.equal((await call('task.search', { type })).total, total, type);
    }
    const taskId = await submit('notebook.studio', { operation: 'reviseSlide', page: 2, instructions: 'Example',
      artifactId: 'deck', format: 'pptx', waitSeconds: 3 });
    const lookup = async () => (await call('task.search', { type: '单页修订' })).items[0];
    assert.equal((await lookup()).recoverable, true);
    const strict = await call('artifact.manage', { action: 'recover', taskId });
    // The synthetic remote starts fresh for each worker. Check the wire even
    // though the new process no longer has the revised object in its list.
    while (['queued', 'running'].includes(tasks.getTask(strict.taskId).status)) await delay(30);
    assert.equal(store.get(strict.taskId).revisionGet, true);
    const request = calls.at(-1);
    assert.equal(request.action, 'studioGet');
    assert.equal(request.requireRevisionReceipt, true);
    assert.equal(request.expectedKind, 'slides');
    assert.equal(request.artifactId, 'revised');
    assert.equal(request.accountId, accountId);
    const dir = join(home, 'direct', 'studio-receipts');
    renameSync(dir, dir + '-missing');
    assert.equal((await lookup()).recoverable, false);
    const count = calls.length;
    const denied = await rpc('tools/call', { name: 'artifact.manage', arguments: { action: 'recover', taskId } });
    assert.equal(denied.isError, true);
    const retry = await rpc('tools/call', { name: 'artifact.manage', arguments: { action: 'recover', taskId: strict.taskId } });
    assert.equal(retry.isError, true);
    assert.equal(calls.length, count);
  });
