import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const supervisor = fileURLToPath(new URL('../scripts/autostart/supervise.mjs', import.meta.url));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(description, check) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await delay(100)) {
    const value = await check();
    if (value) return value;
  }
  assert.fail('Timed out waiting for ' + description);
}

test('the supervisor restarts a dead service and takes it down when it stops', { timeout: 90_000 }, async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'gam-autostart-'));
  const child = spawn(process.execPath, [supervisor],
    { env: { ...process.env, GAM_HOME: home }, stdio: 'ignore', windowsHide: true });
  const pids = async () => [...(await readFile(join(home, 'logs', 'serve.log'), 'utf8').catch(() => ''))
    .matchAll(/service started, pid (\d+)/g)].map(match => Number(match[1]));
  const token = async previous => {
    try {
      const value = JSON.parse(await readFile(join(home, 'connection.json'), 'utf8')).token;
      return value !== previous && value;
    } catch { return false; }
  };
  t.after(async () => {
    child.kill('SIGKILL');
    for (const pid of await pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const first = await until('the first start', () => token());
  const [pid] = await pids();
  process.kill(pid, 'SIGKILL');
  await until('a restart', () => token(first));
  const second = (await pids())[1];
  assert.ok(alive(second));

  child.kill('SIGKILL');
  await until('the service to stop with its supervisor', () => !alive(second));
});
