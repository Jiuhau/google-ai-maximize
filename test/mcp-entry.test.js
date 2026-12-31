import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createStore } from '../src/store.js';
import { forward, readConnection, runBridge } from '../src/stdio.js';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'entry-'));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, GAM_HOME: home,
    LOCALAPPDATA: home, USERPROFILE: home, HOME: home, APPDATA: home };
  return { env, cleanup };
}

const cli = (env, args, setup = '') => spawnSync(process.execPath, [
  '--input-type=module', '-e', setup + ';process.argv.splice(1,0,"main"); await import("./src/main.js");', '--', ...args,
], { env, windowsHide: true, encoding: 'utf8', timeout: 10000 });

test('first steps are terminal-only, repairs require a single known target', async t => {
  const { env } = await fixture(t);
  for (const args of [[], ['--help']]) {
    assert.match(JSON.parse(cli(env, args).stdout).usage, /run <tool>/);
    const human = cli(env, args, 'Object.defineProperty(process.stdout,"isTTY",{value:true})');
    assert.equal(human.status, 0);
    assert.match(human.stdout, /登录状态.*gmax login.*gmax doctor/s);
  }
  // Exercise the real repair dispatch without launching any setup program.
  const mock = `
    import children from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    children.spawnSync = (_, args) => {
      if (['-Fix', '--fix'].includes(args.at(-2))) console.log('requested ' + args.at(-1));
      return { status: 1 };
    };
    syncBuiltinESMExports();
  `;
  for (const args of [['--fix'], ['--fix', 'all'], ['--fix', 'service', 'codex']]) {
    const invalid = cli(env, ['doctor', ...args], mock);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Usage/);
  }
  const fixed = cli(env, ['doctor', '--fix', 'environment'], mock.replace('status: 1', 'status: 0'));
  assert.equal(fixed.status, 0);
  assert.match(fixed.stdout, /requested environment.*gmax doctor/s);
  const readonly = cli(env, ['doctor'], mock);
  assert.equal(readonly.status, 0);
  assert.doesNotMatch(readonly.stdout, /requested/);
  for (const target of ['service', 'environment', 'claude', 'codex', 'cursor']) {
    const result = cli(env, ['doctor', '--fix', target], mock);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), 'requested ' + target);
  }
  await writeFile(join(env.GAM_HOME, 'connection.json'), '{}');
  assert.match(cli(env, ['status']).stderr, /gmax doctor/);
});

async function serve(cleanup, env, supervised = false) {
  // A process message allows graceful shutdown on Windows, where kill would skip finally.
  const child = spawn(process.execPath, ['--input-type=module', '-e', [
    'process.argv.push("main","serve");',
    supervised ? 'process.argv.push("--supervised");' : '',
    'process.once("message", () => process.emit("SIGTERM"));',
    'try { await import("./src/main.js"); } finally { process.disconnect(); }',
  ].join('\n')], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  cleanup.defer(async () => {
    if (child.exitCode === null) child.kill();
    await closed;
  });
  const timeout = setTimeout(() => child.kill(), 30000);
  child.once('close', () => clearTimeout(timeout));
  let log = '';
  const ready = new Promise(resolve => child.stderr.setEncoding('utf8').on('data', chunk => {
    log += chunk;
    if (log.includes('已就绪')) resolve(true);
  }));
  assert.equal(await Promise.race([ready, closed]), true, log);
  const stop = async () => {
    child.send('stop');
    assert.equal((await closed)[0], 0, log);
  };
  return { pid: child.pid, stop };
}

test('both MCP transports expose the same local features and share task replay after restart', async t => {
  const { env, cleanup } = await fixture(t);
  const home = env.GAM_HOME;
  const taskId = '00000000-0000-4000-8000-000000000001';
  const directory = join(home, 'artifacts', taskId);
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'example.txt');
  await writeFile(path, 'moon');
  const db = createStore(join(home, 'tasks.sqlite'), []);
  try {
    db.save({ id: taskId, createdAt: new Date().toISOString(), status: 'succeeded',
      tool: 'notebook.studio', accountId: 'demo', input: { operation: 'report', notebookId: 'example', instructions: 'moon' },
      notebookFetch: { identity: 'hidden-example' },
      result: { notebookId: 'example', artifacts: [{ filename: 'example.txt', path, sizeBytes: 4, mimeType: 'text/plain' }] } });
  } finally { db.close(); }
  const { stop } = await serve(cleanup, env);
  if (process.platform === 'win32') {
    const isolated = { ...env };
    for (const key of Object.keys(isolated)) if (key.toUpperCase() === 'PATH') delete isolated[key];
    isolated.PATH = [resolve('bin'), dirname(process.execPath)].join(';');
    const check = spawnSync(join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/c', 'gmax status'],
      { cwd: home, env: isolated, windowsHide: true, encoding: 'utf8', timeout: 10000 });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(JSON.parse(check.stdout).status, 'ok');
  }
  const connection = await readConnection(join(home, 'connection.json'));
  const message = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
  const call = (id, name, input) => message(id, 'tools/call', { name, arguments: input });
  const list = message(1, 'tools/list');
  const echo = { requestId: 'example-entry', text: 'example' };
  const { tools } = (await forward(connection, list)).result;
  const names = tools.map(tool => tool.name);
  assert.ok(!names.includes('gemini.podcast'));
  const inputs = {
    'assistant.guide': { action: 'status' },
    'quota.estimate': { tool: 'flow.video', durationSeconds: 5, resolution: '720p' },
    'quota.usage': {},
    'quota.status': { noBrowser: true, pool: 'notebook' },
    'task.get': { id: taskId },
    'task.search': { keyword: 'moon' },
    'artifact.manage': { action: 'preview', taskId },
    'workflow.run': { action: 'plan', name: 'example', accountId: 'demo', title: 'example',
      topic: 'example', research: 'fast', outputs: ['report'] },
    'test.echo': echo,
  };
  const requests = [list];
  let echoId;
  let original;
  for (const [name, input] of Object.entries(inputs)) {
    assert.ok(names.includes(name), name);
    const id = requests.length + 1;
    const reply = await forward(connection, call(id, name, input));
    assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
    assert.doesNotMatch(JSON.stringify(reply), /hidden-example|notebookFetch/);
    const value = JSON.parse(reply.result.content[0].text);
    if (name === 'assistant.guide') assert.equal(value.pools.length, 6);
    if (name === 'task.search') assert.equal(value.items[0].taskId, taskId);
    if (name === 'artifact.manage') assert.equal(value.excerpt, 'moon');
    if (name === 'test.echo') {
      original = value.id;
      echoId = id;
    }
    requests.push(call(id, name.replaceAll('.', '_'), input));
  }
  assert.ok(original);
  requests.push(call(100, 'assistant_guide', { action: 'guide', tool: 'task_get' }));
  requests.push(call(101, 'assistant_guide', { action: 'recommend', intent: 'image', maxCredits: 0 }));
  const replies = new Map();
  await runBridge({ home, input: Readable.from(requests.map(r => JSON.stringify(r) + '\n')),
    output: { write(line) {
      const reply = JSON.parse(line);
      replies.set(reply.id, reply);
      return true;
    } } });
  assert.deepEqual(replies.get(1).result.tools.map(tool => tool.name).sort(),
    names.map(name => name.replaceAll('.', '_')).sort());
  for (const { id } of requests.slice(1)) {
    const reply = replies.get(id);
    assert.ok(reply?.result && !reply.result.isError, JSON.stringify(reply));
  }
  assert.equal(JSON.parse(replies.get(echoId).result.content[0].text).id, original);
  assert.equal(JSON.parse(replies.get(100).result.content[0].text).tool, 'task_get');
  assert.equal(JSON.parse(replies.get(101).result.content[0].text).recommendation, null);
  assert.equal(cli(env, ['tool', 'test.echo', 'off']).status, 0);
  await stop();
  const { stop: shutdown } = await serve(cleanup, env);
  const restarted = await readConnection(join(home, 'connection.json'));
  assert.ok(!(await forward(restarted, list)).result.tools.some(t => t.name === 'test.echo'));
  const replay = await forward(restarted, call(10, 'test.echo', echo));
  assert.equal(JSON.parse(replay.result.content[0].text).id, original);
  const blocked = await forward(restarted, call(11, 'test.echo', { ...echo, requestId: 'example-new' }));
  assert.ok(blocked.error || blocked.result.isError);
  await shutdown();
});

test('only an authenticated idle supervised instance pauses admission for its own installer', async t => {
  const { env, cleanup } = await fixture(t);
  async function service(supervised) {
    const { pid, stop } = await serve(cleanup, env, supervised);
    const { port, token } = await readConnection(join(env.GAM_HOME, 'connection.json'));
    const url = 'http://127.0.0.1:' + port;
    const post = (path, data, extra) => fetch(url + path, {
      method: 'POST', body: JSON.stringify(data), redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...extra },
    });
    return { pid, stop, post, drain: (body = { pid }, extra) => post('/maintenance/drain', body, extra) };
  }
  const manual = await service(false);
  assert.equal((await manual.drain()).status, 404);
  await manual.stop();
  const { pid, stop, post, drain } = await service(true);
  assert.equal((await drain(undefined, { authorization: 'Bearer example' })).status, 401);
  assert.equal((await drain(undefined, { origin: 'null' })).status, 403);
  assert.equal((await drain({ pid: pid + 1 })).status, 409);
  assert.equal((await drain({ pid, force: true })).status, 400);
  const input = { tool: 'test.echo', input: { text: 'example', delayMs: 60000 } };
  const task = await (await post('/tasks', input)).json();
  assert.ok(task.id);
  assert.equal((await drain()).status, 409);
  assert.equal((await post('/tasks/' + task.id + '/cancel', {})).status, 200);
  const result = await drain();
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { drained: true, pid });
  assert.equal((await drain()).status, 409);
  assert.equal((await post('/tasks', input)).status, 503);
  assert.equal((await post('/mcp', {})).status, 503);
  await stop();
});
