import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLogin } from '../src/login-cli.js';
import { acceptLoginHandoff, handoffLogin, loginTool, withLoginLock } from '../src/login-tool.js';

const windows = { skip: process.platform !== 'win32' };
const exclusive = `
  $ErrorActionPreference = 'Stop'
  try {
    $handle = [IO.File]::Open((Join-Path $env:GAM_HOME 'mcp-maintenance.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  } catch [IO.IOException] { exit 9 }
`;

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-maintenance-'));
  const previous = process.env.GAM_HOME;
  process.env.GAM_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.GAM_HOME;
    else process.env.GAM_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

const shell = () => join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const command = code => ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(exclusive + code, 'utf16le').toString('base64')];
const probe = () => spawnSync(shell(), command('$handle.Dispose()'), { timeout: 10000, windowsHide: true }).status;

test('exclusive update blocks CLI and service before any login, including account selection', windows, async t => {
  const home = setup(t);
  const owner = spawn(shell(), command("[Console]::WriteLine('held'); [void][Console]::ReadLine(); $handle.Dispose()"),
    { windowsHide: true, timeout: 15000 });
  const done = once(owner, 'close');
  try {
    const [line] = await once(owner.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.match(line.toString(), /held/);
    let opened = false;
    const result = await loginTool(home, { open: async () => { opened = true; } }).call({});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /维护中.*稍后/);
    assert.equal(opened, false);
    // Even with a broken lock, invalid input cannot launch or forward a real login.
    await assert.rejects(runLogin(['CON']), /维护中.*稍后/);
  } finally {
    owner.stdin.end('\n');
    await done;
  }
  assert.equal(probe(), 0);
});

test('launch transfers the shared handle without a gap and errors release it', windows, async t => {
  const home = setup(t);
  const release = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  let child;
  const tool = loginTool(home, { open: async () => {
    assert.equal(probe(), 9);
    await handoffLogin(async token => {
      child = withLoginLock(home, async () => {
        await acceptLoginHandoff(token);
        accepted.resolve();
        await release.promise;
      });
      child.catch(accepted.reject);
    });
  } });
  try {
    assert.equal((await tool.call({})).isError, undefined);
    await accepted.promise;
    assert.equal(probe(), 9);
    await assert.rejects(withLoginLock(home, async () => { throw Error('fixture'); }), /fixture/);
  } finally {
    release.resolve();
    await child;
  }
  assert.equal(probe(), 0);
  const file = join(home, 'mcp-maintenance.lock');
  assert.equal(statSync(file).size, 0);
  writeFileSync(file, 'fixture');
  await assert.rejects(withLoginLock(home, assert.fail), /维护中/);
  assert.equal(statSync(file).size, 7);
});
