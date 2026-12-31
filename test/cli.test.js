import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installer } from '../src/platform.js';

const token = 'test-secret-credential';
const cliUrl = new URL('../src/cli.js', import.meta.url).href;
const entry = `import { runCli } from ${JSON.stringify(cliUrl)};
try { await runCli(process.argv.slice(1)); }
catch (error) { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; }`;

async function invoke(home, argv, input = '') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', entry, '--', ...argv], {
    env: { ...process.env, GAM_HOME: home },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

test('CLI maps commands, reads stdin and handles failures safely', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'gam-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const connectionFile = path.join(home, 'connection.json');
  let requests = [];
  const server = createServer(async (req, res) => {
    let data = '';
    req.setEncoding('utf8');
    for await (const chunk of req) data += chunk;
    requests.push({
      method: req.method,
      path: req.url,
      auth: req.headers.authorization,
      body: data ? JSON.parse(data) : undefined,
    });
    if (req.url === '/tasks/redirect') {
      res.writeHead(302, { Location: '/tasks/leak' }).end();
      return;
    }
    if (req.url === '/tasks/fail') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'failure ' + token }));
      return;
    }
    if (req.url === '/tasks/failed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'failed', status: 'failed', error: 'task failure' }));
      return;
    }
    if (req.url === '/tasks/invalid') {
      res.end('not JSON');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/tasks' && req.method === 'GET') {
      res.end(JSON.stringify({ tasks: [{ id: token, tool: 'test.echo', status: 'succeeded', input: {} }] }));
      return;
    }
    res.end(JSON.stringify({ ok: true, echoedCredential: token }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  await writeFile(connectionFile, JSON.stringify({ url, token }));

  await writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: 'fake-a', displayName: '示例甲', enabled: true, transport: 'gemini-webapi', identity: '1'.repeat(64) },
  ] }));
  await writeFile(path.join(home, 'login-alerts.json'), JSON.stringify([
    { pool: 'flow', accountId: 'fake-a', state: 'unknown', checkedAt: new Date().toISOString() },
  ]));

  const cases = [
    [['tools'], 'GET', '/tools'],
    [['pool', 'p', 'on'], 'PUT', '/pools/p', { enabled: true }],
    [['tool', 'test.echo', 'off'], 'PUT', '/tools/test.echo', { enabled: false }],
    [['run', 'test.echo', '{"text":"hello"}'], 'POST', '/tasks', { tool: 'test.echo', input: { text: 'hello' } }],
    [['run', 'test.echo', '-'], 'POST', '/tasks', { tool: 'test.echo', input: { text: '中文' } }, '{"text":"中文"}'],
    [['get', 'a/b'], 'GET', '/tasks/a%2Fb'],
    [['list'], 'GET', '/tasks'],
    [['cancel', '123'], 'POST', '/tasks/123/cancel'],
    [['status'], 'GET', '/status'],
  ];

  for (const [argv, method, endpoint, body, input] of cases) {
    const result = await invoke(home, argv, input);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    const parsed = JSON.parse(result.stdout);
    if (argv[0] === 'list') {
      assert.equal(parsed.tasks[0].id, '[redacted]');
    } else {
      assert.equal(parsed.ok, true);
      assert.equal(parsed.echoedCredential, '[redacted]');
    }
    assert.deepEqual(requests.at(-1), {
      method, path: endpoint, auth: 'Bearer ' + token, body,
    });
    if (argv[0] === 'status') {
      assert.equal(parsed.mcpUrl, url + '/mcp');
      assert.equal(parsed.connectionFile, connectionFile);
      assert.equal(parsed.accounts[0].displayName, '示例甲');
      assert.equal(parsed.loginNotices[0].accountId, parsed.accounts[0].id);
      assert.equal(parsed.loginNotices[0].displayName, '示例甲');
      assert.equal(parsed.loginNotices[0].pool, 'flow');
      assert.equal(parsed.loginNotices[0].state, 'unknown');
    }
  }

  const failure = await invoke(home, ['get', 'fail']);
  assert.equal(failure.code, 1);
  assert.equal(failure.stdout, '');
  assert.deepEqual(JSON.parse(failure.stderr), { error: 'failure [redacted]' });

  const failedTask = await invoke(home, ['get', 'failed']);
  assert.equal(failedTask.code, 0);
  assert.deepEqual(JSON.parse(failedTask.stdout), { id: 'failed', status: 'failed', error: 'task failure' });

  const invalid = await invoke(home, ['get', 'invalid']);
  assert.equal(invalid.code, 1);
  assert.match(JSON.parse(invalid.stderr).error, /Invalid JSON response/);

  requests = [];
  const redirected = await invoke(home, ['get', 'redirect']);
  assert.equal(redirected.code, 1);
  assert.deepEqual(requests.map(request => request.path), ['/tasks/redirect']);

  requests = [];
  for (const badUrl of [url + '/', url + '\n', url + '/other', url.replace('127.0.0.1', 'localhost')]) {
    await writeFile(connectionFile, JSON.stringify({ url: badUrl, token }));
    const result = await invoke(home, ['tools']);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error, '连接信息无效，请在项目目录运行 ' + installer + ' 重启服务。');
  }
  assert.equal(requests.length, 0);

  const invalidCommand = await invoke(home, ['pool', 'p', 'maybe']);
  assert.equal(invalidCommand.code, 1);
  assert.match(JSON.parse(invalidCommand.stderr).error, /Usage/);

  const invalidJson = await invoke(home, ['run', 'test.echo', '{']);
  assert.equal(invalidJson.code, 1);
  assert.match(JSON.parse(invalidJson.stderr).error, /^Invalid JSON input\.（第 1 行第 2 列附近/);

  const help = await invoke(home, ['--help']);
  assert.equal(help.code, 0);
  assert.match(JSON.parse(help.stdout).usage, /run <tool>/);
});
