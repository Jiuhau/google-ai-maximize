import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { clients, handshake, root, noUsableRegistration } from '../src/setup-clients.js';
import { drain } from '../src/setup-drain.js';
import { prepare } from '../src/setup-update.js';
import { diagnose, repair } from '../src/doctor.js';
import { installer, installerFix, venvPython, windows } from '../src/platform.js';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'gam-setup-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const env = { USERPROFILE: base, HOME: base, LOCALAPPDATA: base, SystemRoot: process.env.SystemRoot,
    TEMP: base, TMP: base, GAM_HOME: home, PATH: join(root, 'bin') };
  for (const name of ['.cursor', '.codex', '.claude', 'home']) mkdirSync(join(base, name));
  // The project's own interpreter when it is installed: a system one may be too old for the script.
  const python = process.env.PYTHON_EXAMPLE || [venvPython(root)].find(existsSync) || spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3',
    ['-I', '-B', '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout?.trim();
  assert.ok(python);
  return { base, home, env, python, read: (action, target) => clients({ env, action, target, python }) };
}

test('install preserves unrelated JSON and TOML, backs up and remains idempotent', t => {
  const { base, read } = fixture(t);
  const files = [
    ['.claude.json', '{"other":1e-12,"mcpServers":{"example":{"command":"example"}}}'],
    ['.codex/config.toml', '# keep\n[mcp_servers.example]\ncommand = "example"\n'],
    ['.cursor/mcp.json', '{"mcpServers":{"example":{"command":"example"}},"other":9007199254740993}'],
  ];
  for (const [file, text] of files) writeFileSync(join(base, file), text);
  assert.deepEqual(read('install').map(r => r.state), ['changed', 'changed', 'changed']);
  assert.deepEqual(read('install').map(r => r.state), ['ready', 'ready', 'ready']);
  for (const [file, text] of files) {
    const data = readFileSync(join(base, file), 'utf8');
    assert.match(data, /example/);
    assert.match(data, /google_ai_maximize/);
    const backups = readdirSync(base, { recursive: true }).filter(f => f.startsWith(join(file) + '.gam-'));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(base, backups[0]), 'utf8'), text);
  }
  assert.match(readFileSync(join(base, '.cursor/mcp.json'), 'utf8'), /9007199254740993/);
});

test('unknown config, duplicates and custom commands are left intact even on repair', t => {
  const { base, read } = fixture(t);
  for (const [id, file, samples] of [
    ['codex', '.codex/config.toml', ['[broken', 'mcp_servers = []']],
    ['claude', '.claude.json', ['null', '{"mcpServers":false}']],
    ['cursor', '.cursor/mcp.json', ['{', '{"servers":{}}', '{"mcpServers":[]}', '{"mcpServers":{},"mcpServers":{}}',
      '{"mcpServers":{"google_ai_maximize":{"command":"external","args":["private"]}}}']],
  ]) {
    for (const text of samples) {
      const path = join(base, file);
      writeFileSync(path, text);
      const [row] = read('repair', id);
      assert.ok(['unknown', 'custom'].includes(row.state), row.text);
      assert.doesNotMatch(row.text, /private/);
      assert.equal(readFileSync(path, 'utf8'), text);
    }
  }
});

test('stale paths need explicit repair, including when client command is unavailable', t => {
  const { base, read } = fixture(t);
  assert.ok(read('install').every(r => r.state === 'changed'));
  for (const file of ['.claude.json', '.codex/config.toml', '.cursor/mcp.json']) {
    const path = join(base, file);
    writeFileSync(path, readFileSync(path, 'utf8').replace(JSON.stringify(join(root, 'src', 'stdio.js')), JSON.stringify(join(base, 'old', 'src', 'stdio.js'))));
  }
  const stale = read('install');
  assert.ok(stale.every(r => r.state === 'stale'));
  assert.equal(noUsableRegistration(stale), true);
  assert.equal(noUsableRegistration([{ state: 'absent' }]), false);
  assert.equal(read('repair', 'cursor')[0].state, 'changed');
  assert.deepEqual(read('inspect').map(r => r.state), ['stale', 'stale', 'ready']);
  assert.equal(read('repair', 'codex')[0].state, 'changed');
  assert.equal(read('repair', 'claude')[0].state, 'changed');
});

test('doctor checks the local heartbeat, initialization and essential MCP tools', async t => {
  const { read, env, home, python, base } = fixture(t);
  const chrome = windows ? join(base, 'Google', 'Chrome', 'Application')
    : join(base, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS');
  mkdirSync(chrome, { recursive: true });
  writeFileSync(join(chrome, windows ? 'chrome.exe' : 'Google Chrome'), '');
  for (const cmd of windows ? ['node.exe', 'npm.cmd', 'uv.exe'] : ['node', 'npm', 'uv']) writeFileSync(join(base, cmd), '');
  env.PATH += delimiter + base;
  const names = ['account.login', 'task.get'];
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = body && JSON.parse(body).method;
    calls.push(method || req.url);
    if (method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (method === 'tools/list') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: { tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) } }));
      return;
    }
    res.end(JSON.stringify(method ? { jsonrpc: '2.0', id: 1, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'example', version: '1' },
    } } : { status: 'ok' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  writeFileSync(join(home, 'connection.json'), JSON.stringify({
    url: 'http://127.0.0.1:' + server.address().port, token: 'a'.repeat(64),
  }));
  const opt = { env, python };
  const before = await diagnose(home, opt);
  assert.match(before[0], /--fix claude/);
  read('install', 'cursor');
  const result = await diagnose(home, opt);
  assert.match(result.join('\n'), /能握手/);
  assert.equal(result.filter(row => row.includes('优先下一步')).length, 1);
  assert.doesNotMatch(result.join('\n'), /aaaa|127\.0/);
  assert.deepEqual(calls, ['/status', '/status', 'initialize', 'notifications/initialized', 'tools/list']);
  names.pop();
  assert.equal(await handshake(home, env), false);
  writeFileSync(join(home, 'connection.json'), '{}');
  assert.equal(await handshake(home, env), false);
  assert.match((await diagnose(home, opt))[0], /--fix service/);
  assert.match((await diagnose(home, { env: { ...env, PATH: '' }, python: 'absent' }))[0], new RegExp(installerFix('environment').replace(/[.\\]/g, '\\$&')));
});

test('repair rejects unknown targets and propagates errors without exposing output', async () => {
  await assert.rejects(repair('example', 'all', { run: assert.fail }), /未知/);
  for (const target of ['cursor', 'service', 'environment', 'claude', 'codex']) {
    let args;
    await assert.rejects(repair('example', target, { run: (_, argv) => {
      args = argv;
      return { status: 1, stderr: 'private' };
    } }), /修复未完成/);
    assert.deepEqual(args.slice(-2), [windows ? '-Fix' : '--fix', target]);
  }
});

test('instance lock protects active work and recovery, failure restores the old installation', t => {
  const { base, home } = fixture(t);
  const root = join(base, 'installed');
  const stage = join(base, 'stage');
  mkdirSync(root);
  mkdirSync(stage);
  writeFileSync(join(root, 'old'), '');
  writeFileSync(join(stage, 'new'), '');
  writeFileSync(join(home, 'history'), 'example');
  const db = new DatabaseSync(join(home, 'instance-lock.sqlite'));
  db.exec('BEGIN EXCLUSIVE');
  const opts = { root, stage, home, note() {} };
  try {
    assert.throws(() => prepare({ ...opts, run: assert.fail }), /运行/);
    assert.ok(existsSync(join(root, 'old')));
  } finally { db.close(); }
  assert.throws(() => prepare({ ...opts, run() { throw Error(); } }), /安装失败/);
  assert.ok(existsSync(join(root, 'old')));
  mkdirSync(stage);
  writeFileSync(join(stage, 'new'), '');
  prepare({ ...opts, run() { assert.ok(existsSync(join(root, 'new'))); } });
  assert.ok(readdirSync(base).some(dir => dir.startsWith('installed.previous-')));
  assert.equal(readFileSync(join(home, 'history'), 'utf8'), 'example');
});

test('isolated Windows installer simulation', { skip: process.platform !== 'win32' }, t => {
  const { env } = fixture(t);
  const result = spawnSync(join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'test', 'setup-sim.ps1')],
    { env, windowsHide: true, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /simulation passed/);
});

test('drain rejects unknown, pending, recovering, active workflows and wrong PID', async t => {
  const { home, base } = fixture(t);
  for (const [tasks, pending, ack] of [
    [null], [[{ status: 'queued' }]], [[{ status: 'running' }]], [[{ status: 'unrecognized' }]],
    [[{ status: 'interrupted', recovery: { state: 'fetching' } }]], [[], {}],
    [[], { pending: [{}] }], [[], { pending: [], fetching: [{}] }],
    [[], undefined, { code: 409, body: { error: 'workflow busy' } }],
    [[], undefined, { code: 200, body: { drained: true, pid: 2 } }],
    [[], undefined, { code: 404, body: { error: 'Route not found' } }],
  ]) {
    let stopped = false;
    const get = path => path === '/tasks' ? { code: 200, body: { tasks } }
      : path === '/pending' ? { code: 200, body: pending ?? { pending: [] } }
      : ack ?? { code: 200, body: { drained: true, pid: 1 } };
    await assert.rejects(drain({ home, root: base, pid: 1, get, stop() { stopped = true; } }));
    assert.equal(stopped, false);
  }
  await drain({ home, root: base, pid: 3, get: (path, pid) => ({
    code: 200, body: path === '/tasks' ? { tasks: [] } : path === '/pending' ? { pending: [] } : { drained: true, pid },
  }), stop(start) { assert.ok(start <= Date.now()); return true; } }).then(ok => assert.equal(ok, true));
});

test('the drain request has closed its own connection before the service is stopped', async t => {
  // A plain socket that only closes its own half, as the system sees the service do: an HTTP
  // server reports the connection closed whether or not the other side has let go of it.
  const { promise: closed, resolve: close } = Promise.withResolvers();
  const server = createSocketServer({ allowHalfOpen: true }, socket => {
    socket.on('error', close).on('end', close);
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{"drained":true}'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // As in the installer, the process blocks right after the reply: here until it is told to go on.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { readSync } from 'node:fs';
    import { local } from ${JSON.stringify(new URL('../src/setup-drain.js', import.meta.url).href)};
    await local({ port: ${server.address().port}, token: 'example' }, '/maintenance/drain', 1);
    readSync(0, Buffer.alloc(1));
  `], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  t.after(() => { child.kill(); server.close(); });
  const late = new Promise(resolve => setTimeout(resolve, 5000, 'still open').unref());
  assert.notEqual(await Promise.race([closed.then(() => 'closed'), late]), 'still open');
  child.stdin.end('x');
  assert.equal((await once(child, 'exit'))[0], 0);
});

test('legacy admission barrier blocks a racing submission and rechecks recovery before stop', async t => {
  const { home, base } = fixture(t);
  const db = new DatabaseSync(join(home, 'tasks.sqlite'));
  db.exec('CREATE TABLE tasks (data TEXT)');
  const insert = () => db.prepare('INSERT INTO tasks VALUES (?)').run('{"status":"queued"}');
  try {
    for (const busy of [true, false]) {
      let rounds = 0, stopped = false;
      const get = path => {
        if (path === '/maintenance/drain') return { code: 404, body: { error: 'Route not found' } };
        if (path === '/tasks') {
          if (++rounds === 2) assert.throws(insert, /locked/);
          return { code: 200, body: { tasks: [] } };
        }
        return { code: 200, body: { pending: busy && rounds === 2 ? [{}] : [] } };
      };
      const attempt = drain({ home, root: base, pid: 1, get, legacy: () => true,
        stop() { assert.throws(insert, /locked/); stopped = true; } });
      if (busy) await assert.rejects(attempt);
      else await attempt;
      assert.equal(stopped, !busy);
      assert.equal(rounds, 2);
    }
    insert();
  } finally { db.close(); }
});

test('failed service readiness rolls back ZIP and dependency changes under the instance lock', t => {
  const { base, home } = fixture(t);
  const root = join(base, 'release'), stage = join(base, 'download');
  for (const dir of [root, stage]) mkdirSync(dir);
  writeFileSync(join(root, 'old'), '');
  const events = [];
  const opts = { home, root, stage, run() {}, note() {}, verify() {
    events.push('registered');
    const service = new DatabaseSync(join(home, 'instance-lock.sqlite'));
    service.exec('BEGIN EXCLUSIVE');
    service.close();
    throw Error('unhealthy');
  }, deactivate() { events.push('unregister'); } };
  assert.throws(() => prepare(opts), /安装失败/);
  assert.deepEqual(events, ['registered', 'unregister']);
  assert.ok(existsSync(join(root, 'old')));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'node_modules', 'old'), '');
  assert.throws(() => prepare({ ...opts, stage: undefined }), /安装失败/);
  assert.ok(existsSync(join(root, 'node_modules', 'old')));
});

test('fresh failure offers to resume and never claims an old version', t => {
  const { base, home } = fixture(t);
  const root = join(base, 'initial'), stage = join(base, 'source');
  mkdirSync(stage);
  writeFileSync(join(stage, installer), '');
  assert.throws(() => prepare({ home, root, stage, run() { throw Error(); } }), /首次安装.*续装/);
  assert.ok(existsSync(join(root, installer)));
});

test('fast forward keeps the main checkout and linked worktree metadata through health rollback', t => {
  const { base, home } = fixture(t);
  const root = join(base, 'source with spaces'), stage = join(base, 'download');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(base, 'empty'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
  const git = (cwd, ...args) => execFileSync(windows ? 'git.exe' : 'git', ['-C', cwd, ...args], {
    env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  mkdirSync(root);
  git(root, 'init', '-b', 'main');
  writeFileSync(join(root, 'version'), 'old');
  writeFileSync(join(root, '.gitignore'), '.worktrees/\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'sample before');
  const old = git(root, 'rev-parse', 'HEAD');
  git(base, 'clone', '--no-hardlinks', root, stage);
  writeFileSync(join(stage, 'version'), 'new');
  git(stage, 'commit', '-am', 'sample after');
  const linked = join(root, '.worktrees', 'example');
  git(root, 'worktree', 'add', '-b', 'other', linked);
  const opts = { root, stage, home, run() {}, note() {} };
  assert.throws(() => prepare({ ...opts, verify() { throw Error(); } }), /安装失败/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), old);
  assert.equal(readFileSync(join(root, 'version'), 'utf8'), 'old');
  prepare({ ...opts, verify() { assert.equal(readFileSync(join(root, 'version'), 'utf8'), 'new'); } });
  assert.equal(git(root, 'rev-parse', 'HEAD'), git(stage, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(git(linked, 'rev-parse', 'HEAD'), old);
});

test('staged ZIP can move on Windows and recover even when activation exits nonzero', {
  skip: process.platform !== 'win32',
}, t => {
  const { base, env } = fixture(t);
  const dir = join(base, 'release');
  mkdirSync(dir);
  writeFileSync(join(dir, 'previous'), '');
  for (const fail of [true, false]) {
    const stage = dir + '.download-' + crypto.randomUUID();
    mkdirSync(join(stage, 'src'), { recursive: true });
    mkdirSync(join(stage, 'scripts'));
    writeFileSync(join(stage, 'package.json'), '{"type":"module"}');
    for (const file of ['setup-update.js', 'data-home.js', 'platform.js']) {
      copyFileSync(join(root, 'src', file), join(stage, 'src', file));
    }
    writeFileSync(join(stage, 'scripts', 'setup-runtime.ps1'), 'exit 0');
    writeFileSync(join(stage, 'scripts', 'setup.ps1'),
      'param($Fix, $Rollback)\nif ($Rollback) { exit 0 }\nexit ' + (fail ? '1' : '0'));
    const result = spawnSync(process.execPath, [join(stage, 'src', 'setup-update.js'), dir, 'existing'],
      { cwd: base, env, windowsHide: true, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    assert.equal(existsSync(join(dir, 'previous')), fail);
  }
});
