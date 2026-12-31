import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dataHome, ignoredHome } from '../src/data-home.js';
import { localData, venvPython } from '../src/platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'gam-home-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  // Each system keeps local data somewhere else under the user's own directory.
  const env = { ...process.env, LOCALAPPDATA: base, HOME: base };
  delete env.GAM_HOME;
  delete env.XDG_DATA_HOME;
  const local = localData(env);
  const service = join(local, 'Google AI Maximize Direct');
  const legacy = join(local, 'Google AI Maximize');
  const enrol = (home, name = 'accounts.json') => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, name), '[]');
  };
  return { base, env, service, legacy, enrol };
}

test('one data directory is chosen, and GAM_HOME always wins', t => {
  const { base, env, service, legacy, enrol } = fixture(t);
  assert.equal(dataHome(env), service);
  // Echo records alone do not keep a new user on the old default.
  enrol(legacy, 'tasks.sqlite');
  assert.equal(dataHome(env), service);
  enrol(legacy);
  assert.equal(dataHome(env), legacy);
  assert.equal(ignoredHome(env), undefined);
  enrol(service, 'direct');
  assert.equal(dataHome(env), service);
  assert.equal(ignoredHome(env), legacy);
  const own = join(base, 'own');
  assert.equal(dataHome({ ...env, GAM_HOME: own }), own);
  assert.equal(ignoredHome({ ...env, GAM_HOME: own }), undefined);
});

const python = [venvPython(root), venvPython(join(root, '../..'))].find(existsSync)
  ?? (process.platform === 'win32' ? 'python' : 'python3');

test('the Python entry points follow the same rule', t => {
  const { env, service, legacy, enrol } = fixture(t);
  const ask = () => {
    const result = spawnSync(python, ['-I', '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); from vault import default_home; sys.stdout.buffer.write(default_home().encode())',
      join(root, 'direct')], { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.equal(ask(), service);
  enrol(legacy);
  assert.equal(ask(), legacy);
  enrol(service);
  assert.equal(ask(), service);
});

test('without GAM_HOME the service and the command line meet in the same directory', { timeout: 60_000 }, async t => {
  let server;
  // Registered before the fixture: the service must be gone before its directory is removed.
  t.after(async () => {
    if (!server) return;
    const closed = new Promise(resolve => server.once('close', resolve));
    if (server.kill('SIGKILL')) await closed;
  });
  const { env, service, legacy } = fixture(t);
  server = spawn(process.execPath, ['src/main.js', 'serve'], { cwd: root, env, stdio: 'ignore', windowsHide: true });
  for (const deadline = Date.now() + 30_000; !existsSync(join(service, 'connection.json')); await delay(100)) {
    assert.ok(Date.now() < deadline, 'service did not start');
  }
  const status = spawnSync(process.execPath, ['src/main.js', 'status'], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).connectionFile, join(service, 'connection.json'));
  assert.equal(existsSync(legacy), false);
});
