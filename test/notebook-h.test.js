import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNotebookTools } from '../src/notebook.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { createMcpHandler } from '../src/mcp.js';
import { onboarding } from '../src/login-tool.js';

const python = process.env.GAM_DIRECT_PYTHON || join(import.meta.dirname, '../direct/.venv/Scripts/python.exe');
const book = { accountId: 'example', notebookId: 'test-book' };
const sourceIds = ['00000000-0000-0000-0000-000000000001'];

function service(t, spawnProcess) {
  const home = mkdtempSync(join(tmpdir(), 'nb-h-'));
  const bind = digit => writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: book.accountId, identity: digit.repeat(64), enabled: true, transport: 'gemini-webapi' },
  ] }));
  bind('a');
  const gemini = { dedicated: () => true, occupy: (_, work) => work() };
  const tools = createNotebookTools(home, gemini, { spawnProcess });
  const store = createStore(':memory:', tools);
  const access = onboarding(home, store);
  const tasks = createTasks(store, home, gemini, access);
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return { tasks, access, bind, tools, store };
}

test('Notebook MCP tasks through SDK 0.8.7 to simulated HTTP, including read-only legacy tables', {
  skip: !existsSync(python) && 'Set GAM_DIRECT_PYTHON to the pinned environment', timeout: 120000,
}, async t => {
  const calls = [];
  const { tasks, access, store } = service(t, (exe, args, opts) => {
    const child = spawn(exe, ['-I', '-B', join(import.meta.dirname, 'notebook-h-wire.py')], opts);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (line, ...rest) => {
      calls.push(JSON.parse(line).action);
      return end(line, ...rest);
    };
    return child;
  });
  const mcp = createMcpHandler({ listTools: access.catalog, submit: tasks.submit, getTask: tasks.getTask });
  const token = randomUUID();
  const server = createServer(createHandler({ store, tasks, mcp, token }));
  await listenLoopback(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  async function run(name, params) {
    const input = { ...book, ...params, requestId: 'example-' + (params.operation ?? 'ask') };
    const tool = 'notebook.' + name;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: input } }),
    });
    const { result, error } = await response.json();
    assert.ok(result && !result.isError, JSON.stringify(error ?? result));
    const { id } = JSON.parse(result.content[0].text);
    let row;
    do { await delay(20); row = tasks.getTask(id); } while (['queued', 'running'].includes(row.status));
    assert.equal(row.status, 'succeeded', row.error);
    assert.equal((await tasks.submit(tool, input)).id, id);
    return row.result;
  }
  const ask = await run('ask', { question: 'Example?', outputFormat: 'csv', sourceIds });
  assert.equal(ask.table.ok, true, JSON.stringify(ask));
  assert.equal(readFileSync(ask.artifacts[0].path, 'utf8'), '\ufeff"地区","数值","引用"\r\n"East","128","[1]"\r\n');
  const started = await run('sources', { operation: 'researchStart', mode: 'fast', query: 'example topic' });
  const researchId = started.researchId;
  const status = await run('sources', { operation: 'researchStatus', researchId });
  assert.equal(status.status, 'completed');
  const imported = await run('sources', { operation: 'researchImport', researchId, resultIds: [status.results[0].resultId] });
  assert.deepEqual(imported.sourceIds, ['example-added']);
  const revised = await run('studio', { operation: 'reviseSlide', page: 2, instructions: 'Example',
    artifactId: 'deck', format: 'pptx', waitSeconds: 3 });
  assert.equal(revised.artifactId, 'revised');
  assert.equal(revised.artifacts[0].filename, 'slides.pptx');
  const quiz = await run('studio', { operation: 'quiz', sourceIds });
  assert.equal(JSON.parse(readFileSync(quiz.artifacts[0].path)).questions[0].answerOptions[0].text, '4');
  const cards = await run('studio', { operation: 'flashcards', sourceIds });
  assert.deepEqual(JSON.parse(readFileSync(cards.artifacts[0].path)).cards, [{ front: '2+2?', back: '4' }]);
  const batch = await run('studio', { operation: 'downloadAll', limit: 3 });
  assert.equal(batch.downloaded, 3, JSON.stringify(batch.items));
  assert.equal(readFileSync(batch.artifacts[2].path, 'utf8'), '\ufeff"name","value"\r\n"a,b","\'=1+2"\r\n');
  assert.deepEqual(calls, ['ask', 'researchStart', 'researchStatus', 'researchImport', 'studioReviseSlide',
    'studioQuiz', 'studioFlashcards', 'studioList', 'studioGet', 'studioGet', 'studioGet']);
});
