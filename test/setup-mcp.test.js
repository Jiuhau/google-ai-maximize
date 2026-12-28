import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { clients, handshake, root } from '../src/setup-clients.js';
import { prepare } from '../src/setup-update.js';
import { diagnose, repair } from '../src/doctor.js';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'gam-setup-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const env = { USERPROFILE: base, LOCALAPPDATA: base, SystemRoot: process.env.SystemRoot,
    TEMP: base, TMP: base, GAM_HOME: home, PATH: join(root, 'bin') };
  for (const name of ['.cursor', '.codex', '.claude', 'home']) mkdirSync(join(base, name));
  const python = process.env.PYTHON_EXAMPLE || spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3',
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
  assert.ok(read('install').every(r => r.state === 'stale'));
  assert.equal(read('repair', 'cursor')[0].state, 'changed');
  assert.deepEqual(read('inspect').map(r => r.state), ['stale', 'stale', 'ready']);
  assert.equal(read('repair', 'codex')[0].state, 'changed');
  assert.equal(read('repair', 'claude')[0].state, 'changed');
});

test('doctor checks only the trusted bridge initialize and a local heartbeat', async t => {
  const { read, env, home, python, base } = fixture(t);
  const chrome = join(base, 'Google', 'Chrome', 'Application');
  mkdirSync(chrome, { recursive: true });
  writeFileSync(join(chrome, 'chrome.exe'), '');
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = body && JSON.parse(body).method;
    calls.push(method || req.url);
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
  assert.deepEqual(calls, ['/status', '/status', 'initialize']);
  writeFileSync(join(home, 'connection.json'), '{}');
  assert.equal(await handshake(home, env), false);
  assert.match((await diagnose(home, opt))[0], /--fix service/);
  assert.match((await diagnose(home, { env: { ...env, PATH: '' }, python: 'absent' }))[0], /install.cmd -Fix environment/);
});

test('repair rejects unknown targets and propagates errors without exposing output', async () => {
  await assert.rejects(repair('example', 'all', { run: assert.fail }), /未知/);
  for (const target of ['cursor', 'service', 'environment', 'claude', 'codex']) {
    let args;
    await assert.rejects(repair('example', target, { run: (_, argv) => {
      args = argv;
      return { status: 1, stderr: 'private' };
    } }), /修复未完成/);
    assert.deepEqual(args.slice(-2), ['-Fix', target]);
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
