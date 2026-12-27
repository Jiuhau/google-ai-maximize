import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exampleInput, helpText, operationsFor, renderMarkdown, suggestTool, toolNames } from '../src/cli-help.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';
import { echoTool } from '../src/tools/echo.js';
import { createStudioTools } from '../src/aistudio.js';
import { createAiModeTools } from '../src/aimode.js';
import { createFlowMusicTools } from '../src/flowmusic.js';
import { createNotebookTools } from '../src/notebook.js';
import { createFlowTools } from '../src/flow.js';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
const token = 'test-secret-credential';

async function invoke(home, argv, input = '', flags = []) {
  const child = spawn(process.execPath, [...flags, main, ...argv], {
    env: { ...process.env, GAM_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

// A service that only records what was submitted; `script` answers successive task reads.
async function fakeService(t, { script = [], tasks = [], submitted = { id: 't1', status: 'queued' } } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-cli-ux-'));
  const posts = [];
  const server = createServer(async (req, res) => {
    let data = '';
    req.setEncoding('utf8');
    for await (const chunk of req) data += chunk;
    let status = 200;
    let body;
    if (req.method === 'POST' && req.url === '/tasks') {
      posts.push(JSON.parse(data));
      body = submitted;
    } else if (req.url === '/tasks') body = { tasks };
    else if (req.url === '/tasks/t1') body = script.length > 1 ? script.shift() : script[0];
    else [status, body] = [404, { error: 'Task not found' }];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(path.join(home, 'connection.json'),
    JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token }));
  return { home, posts };
}

const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const json = JSON.stringify({ text: '你好' });

test('input from stdin or a file may carry a byte order mark or be UTF-16', async t => {
  const { home, posts } = await fakeService(t, { submitted: { id: 't1' } });
  const utf8 = path.join(home, 'utf8.json');
  const utf16 = path.join(home, 'utf16.json');
  await writeFile(utf8, Buffer.concat([bom, Buffer.from(json + '\r\n')]));
  await writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]));
  for (const [argv, input] of [
    [['run', 'test.echo', '-'], Buffer.concat([bom, Buffer.from(json + '\r\n')])],
    [['run', 'test.echo', '--input', utf8]],
    [['run', 'test.echo', '--input', utf16]],
  ]) {
    const result = await invoke(home, argv, input);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(posts.at(-1).input, { text: '你好' });
  }
});

test('damaged text is refused before anything is submitted', async t => {
  const { home, posts } = await fakeService(t, { submitted: { id: 't1' } });
  const gbk = path.join(home, 'gbk.json');
  await writeFile(gbk, Buffer.from([0x7b, 0x22, 0x74, 0x22, 0x3a, 0x22, 0xc4, 0xe3, 0x22, 0x7d]));
  for (const [argv, input] of [
    [['run', 'test.echo', '-'], '{"text":"??"}'],
    [['run', 'test.echo', '-'], '{"text":"????? GPT"}'],
    [['run', 'test.echo', '-'], '{"text":"?? GPT"}'],
    [['run', 'test.echo', '-'], '{"text":"a\uFFFDb"}'],
    [['run', 'test.echo', '{"text":"a\uFFFDb"}']],
    [['run', 'test.echo', '--input', gbk]],
  ]) {
    const result = await invoke(home, argv, input);
    assert.equal(result.code, 1, argv.join(' ') + input);
    assert.match(result.stderr, /没有提交/);
    assert.match(result.stderr, /\$OutputEncoding/);
  }
  assert.equal(posts.length, 0);

  // Ordinary question marks, intact Chinese beside them, or an explicit override all pass.
  for (const [argv, input] of [
    [['run', 'test.echo', '-'], '{"text":"a ?? b, really??"}'],
    [['run', 'test.echo', '-'], '{"text":"什么????"}'],
    [['run', 'test.echo', '-', '--keep-question-marks'], '{"text":"???"}'],
    [['run', 'test.echo', '{"text":"???"}']],
    // Chinese sent as \u escapes is ASCII on the wire but was not damaged.
    [['run', 'test.echo', '-'], '{"text":"\\u4ec0???"}'],
  ]) {
    const result = await invoke(home, argv, input);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(posts.length, 5);
});

test('mistakes are explained: tool name, JSON position, split arguments, task number', async t => {
  const { home, posts } = await fakeService(t);
  const cases = [
    [['run', 'gemini.chatt', '{}'], /是不是 gemini\.chat？/],
    [['tool', 'gemini_video', 'on'], /是不是 gemini\.video？/],
    [['run', 'test.echo', '{"text":"a",}'], /第 1 行第 13 列/],
    [['run', 'test.echo', '{\n "text" "a"}'], /第 2 行第 9 列/],
    [['run', 'test.echo', '{"text":"a"'], /不完整/],
    [['run', 'test.echo', '{text:a}'], /去掉双引号/],
    [['run', 'test.echo', '{text:a', 'b}'], /拆成了好几段/],
    [['get', 'nope'], /Task not found：没有任务号 nope.*list/],
    [['cancel', 'nope'], /没有任务号 nope/],
    [['list', '--status', 'done'], /queued \/ running/],
    [['run', 'test.echo', '{}', '--timeout', '5'], /--wait/],
  ];
  for (const [argv, expected] of cases) {
    const result = await invoke(home, argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, expected);
  }
  assert.equal(posts.length, 0);
});

test('a task that finishes at once is printed finished; --wait follows a longer one', async t => {
  const queued = { id: 't1', status: 'queued', queueReason: '账号 a 正在执行任务 x' };
  const done = { id: 't1', status: 'succeeded', result: { text: 'ok' } };
  const quick = await fakeService(t, { script: [done] });
  const immediate = await invoke(quick.home, ['run', 'test.echo', '{"text":"ok"}']);
  assert.equal(immediate.code, 0, immediate.stderr);
  assert.deepEqual(JSON.parse(immediate.stdout), done);

  // Behind another task: the number comes back at once, with the reason.
  const blocked = await fakeService(t, { submitted: queued, script: [done] });
  const returned = await invoke(blocked.home, ['run', 'test.echo', '{"text":"ok"}']);
  assert.deepEqual(JSON.parse(returned.stdout), queued);

  const slow = await fakeService(t, { submitted: queued, script: [queued, { id: 't1', status: 'running' }, done] });
  const waited = await invoke(slow.home, ['run', 'test.echo', '{"text":"ok"}', '--wait']);
  assert.equal(waited.code, 0, waited.stderr);
  assert.deepEqual(JSON.parse(waited.stdout), done);
  assert.match(waited.stderr, /排队中：账号 a 正在执行任务 x/);

  const stuck = await fakeService(t, { script: [{ id: 't1', status: 'running' }] });
  const late = await invoke(stuck.home, ['get', 't1', '--wait', '--timeout', '0.5']);
  assert.equal(late.code, 2);
  assert.equal(JSON.parse(late.stdout).status, 'running');
  assert.match(late.stderr, /任务没有取消/);

  const failed = await fakeService(t, { script: [{ id: 't1', status: 'failed', error: 'no' }] });
  const failure = await invoke(failed.home, ['get', 't1', '--wait']);
  assert.equal(failure.code, 1);
  assert.equal(JSON.parse(failure.stdout).status, 'failed');
});

test('list shows the latest 20 summaries, filtered on request', async t => {
  const tasks = Array.from({ length: 25 }, (_, i) => ({
    id: 'id' + i, tool: i % 2 ? 'gemini.chat' : 'test.echo', status: i < 3 ? 'failed' : 'succeeded',
    accountId: 'a', input: { operation: 'new', prompt: 'private words' }, createdAt: '2026-12-22T01:02:03.000Z',
    result: { text: 'long' },
  }));
  const { home } = await fakeService(t, { tasks });
  const read = async (...argv) => {
    const result = await invoke(home, ['list', ...argv]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const latest = await read();
  assert.equal(latest.shown, 20);
  assert.equal(latest.matched, 25);
  assert.match(latest.hint, /--all/);
  assert.deepEqual(Object.keys(latest.tasks[0]), ['id', 'tool', 'operation', 'account', 'status', 'time']);
  assert.equal((await read('--all')).shown, 25);
  assert.equal((await read('--status', 'failed')).matched, 3);
  assert.equal((await read('--tool', 'gemini.chat', '--status', 'failed')).matched, 1);
  assert.deepEqual((await read('--status', 'queued')).tasks, []);
});

test('every example fits its contract, and the field page is current', async () => {
  for (const name of toolNames) {
    for (const item of operationsFor(name)) {
      const input = exampleInput(name, item.name);
      assert.equal(Boolean(input), item.supported, name + ' ' + item.name);
      if (!input) continue;
      const local = [echoTool, ...createStudioTools(), ...createAiModeTools(), ...createFlowMusicTools(),
        ...createNotebookTools(), ...createFlowTools(undefined, { dedicated: () => false })].find(tool => tool.name === name);
      const schema = local ? local.inputSchema
        : definitions.find(def => def.name === name).schemaFor([item.name], { direct: [item.name] });
      const parsed = schema.safeParse(input);
      assert.ok(parsed.success, name + ' ' + item.name + ' ' + parsed.error?.message);
    }
    assert.match(helpText(name), new RegExp(name.replace('.', '\\.')));
  }
  assert.match(helpText('gemini.canvas', 'create'), /kind（只能是 document \/ code \/ app）/);
  assert.match(helpText('gemini.schedule', 'list'), /必填：\s+accountId/);
  assert.match(helpText('gemini.video', 'get'), /result\.videoId/);
  assert.equal(suggestTool('chat'), 'gemini.chat');
  assert.equal(suggestTool('nonsense'), undefined);
  const page = await readFile(new URL('../docs/cli-tools.md', import.meta.url), 'utf8');
  assert.equal(page.replaceAll('\r\n', '\n'), renderMarkdown(), '运行 node src/cli-help.js 重新生成 docs/cli-tools.md');
});

test('help and run --help print field tables without a running service', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-cli-help-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const argv of [['help', 'gemini.image'], ['run', 'gemini.image', '--help'], ['help', 'image']]) {
    const result = await invoke(home, argv);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^gemini\.image：/);
    assert.match(result.stdout, /操作 generate/);
  }
  const unknown = await invoke(home, ['help', 'gemini.chat', 'nope']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /可用操作：new、continue/);
});

test('a queued task says which task holds its account, to HTTP, CLI and MCP readers', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-queue-'));
  const gates = [];
  const tool = { ...echoTool, name: 'gemini.chat', pool: 'gemini',
    execute: () => new Promise(resolve => gates.push(resolve)) };
  const store = createStore(path.join(home, 'tasks.sqlite'), [tool]);
  const tasks = createTasks(store, home, {
    availableTools: async () => [tool],
    prepare: async () => ({ accountId: 'alpha' }),
  });
  t.after(async () => {
    tasks.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  const turn = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

  const first = await tasks.submit('gemini.chat', { text: 'a' });
  await turn();
  const second = await tasks.submit('gemini.chat', { text: 'b' });
  const third = await tasks.submit('gemini.chat', { text: 'c', requestId: 'third' });
  assert.equal(tasks.getTask(first.id).queueReason, undefined);
  assert.equal(second.queueReason, `账号 alpha 正在执行任务 ${first.id}（gemini.chat）。`);
  assert.match(third.queueReason, /还有 1 个任务排在本任务前面/);
  assert.match(tasks.list().find(task => task.id === third.id).queueReason, new RegExp(first.id));
  assert.match((await tasks.submit('gemini.chat', { text: 'c', requestId: 'third' })).queueReason, new RegExp(first.id));
  assert.equal(store.get(third.id).queueReason, undefined);

  gates[0]({ text: 'done' });
  await turn();
  assert.equal(tasks.getTask(second.id).status, 'running');
  assert.equal(tasks.getTask(second.id).queueReason, undefined);
  assert.match(tasks.getTask(third.id).queueReason, new RegExp(second.id));
  assert.equal(tasks.cancel(third.id).queueReason, undefined);
  assert.equal(store.get(third.id).queueReason, undefined);
});

test('local account commands omit only the SQLite warning and doctor explains the saved session', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-local-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = 'fake-a';
  await writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id, enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' },
  ] }));
  await writeFile(path.join(home, 'aimode.json'), JSON.stringify({ accountIds: [id] }));
  await writeFile(path.join(home, 'login-alerts.json'), JSON.stringify([
    { accountId: id, pool: 'aimode', state: 'refreshNeeded', checkedAt: new Date().toISOString() },
  ]));
  const db = createStore(path.join(home, 'tasks.sqlite'), []);
  db.close();
  for (const args of [['accounts'], ['alias', id, '示例甲'], ['doctor']]) {
    const result = await invoke(home, args, '', ['--import=data:text/javascript,process.emitWarning("example","ExperimentalWarning")']);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /ExperimentalWarning: example/);
    assert.doesNotMatch(result.stderr, /SQLite is an experimental feature/);
    if (args[0] === 'doctor') {
      assert.match(result.stdout, /示例甲 · AI Mode · 本机保存的会话需要刷新/);
      assert.doesNotMatch(result.stdout, /AI Mode · .*当前可用性未知/);
    }
  }
});
