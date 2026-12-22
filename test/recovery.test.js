import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
// A new service process spends its startup loading modules. That took over 10 s with three
// full test runs sharing the machine, so waits that include a startup get a longer limit.
const startupMs = 30000;

async function waitFor(description, check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

function startService(home) {
  const child = spawn(process.execPath, ['src/main.js', 'serve'], {
    cwd: root,
    env: { ...process.env, GAM_HOME: home },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const service = { child, closed: false, stderr: '' };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    service.stderr = (service.stderr + chunk).slice(-4000);
  });
  child.on('error', error => { service.error = error; });
  child.on('close', (code, signal) => {
    Object.assign(service, { closed: true, code, signal });
  });
  return service;
}

async function stopService(service) {
  if (!service.closed && service.child.pid) service.child.kill('SIGKILL');
  await waitFor('service process exit', () => service.closed);
}

function request(connection, route, { method = 'GET', body, headers = {}, authenticated = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const started = Date.now();
    const req = http.request(new URL(route, connection.url), {
      method,
      agent: false,
      signal: AbortSignal.timeout(3000),
      headers: {
        ...(authenticated ? { Authorization: `Bearer ${connection.token}` } : {}),
        ...(payload === undefined ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        }),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', error => reject(new Error(`${method} ${route} failed after ${Date.now() - started} ms: ${error.message}`, { cause: error })));
    req.end(payload);
  });
}

async function connectionFor(home, service, previousToken) {
  return waitFor('fresh connection.json', async () => {
    assert.ifError(service.error);
    assert.ok(!service.closed, `Service exited early: ${service.stderr}`);
    let connection;
    try {
      connection = JSON.parse(await readFile(path.join(home, 'connection.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
    if (connection.token === previousToken) return false;
    assert.match(connection.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(typeof connection.token, 'string');
    assert.ok(connection.token.length > 0);
    const result = await request(connection, '/status');
    assert.equal(result.status, 200);
    return connection;
  }, startupMs);
}

test('HTTP security, idempotency, cancellation and crash recovery', { timeout: 120000 }, async t => {
  const home = await mkdtemp(path.join(await realpath(os.tmpdir()), 'gam-recovery-'));
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(stopService));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const service = startService(home);
  services.push(service);
  let connection = await connectionFor(home, service);

  async function api(route, options, expected = 200) {
    const result = await request(connection, route, options);
    assert.equal(result.status, expected, `${options?.method ?? 'GET'} ${route}`);
    return result.body;
  }

  function submit(input, expected = 200) {
    return api('/tasks', { method: 'POST', body: { tool: 'test.echo', input } }, expected);
  }

  function task(id) {
    return api(`/tasks/${encodeURIComponent(id)}`);
  }

  function waitForStatus(id, status) {
    return waitFor(`task ${id} to become ${status}`, async () => {
      const current = await task(id);
      return current.status === status && current;
    });
  }

  // The second process must exit without replacing the active connection.
  const competitor = startService(home);
  services.push(competitor);
  await waitFor('competing service to exit', () => competitor.closed, startupMs);
  assert.ifError(competitor.error);
  assert.equal(typeof competitor.code, 'number');
  assert.notEqual(competitor.code, 0);
  const unchanged = JSON.parse(await readFile(path.join(home, 'connection.json'), 'utf8'));
  assert.equal(unchanged.url, connection.url);
  assert.ok(unchanged.token === connection.token, 'Competing service replaced the token');
  assert.deepEqual(await api('/status'), { status: 'ok' });

  await api('/status', { authenticated: false }, 401);
  await api('/status', { headers: { Authorization: 'Bearer invalid' } }, 401);
  await api('/status', { headers: { Host: 'example.invalid' } }, 403);
  await api('/status', { headers: { Origin: 'https://example.invalid' } }, 403);
  assert.deepEqual(await api('/status', { headers: { Origin: connection.url } }), { status: 'ok' });

  const input = { text: '恢复测试', requestId: 'dedup', writeFile: true };
  const [first, duplicate] = await Promise.all([submit(input), submit(input)]);
  assert.ok(first.id);
  assert.equal(duplicate.id, first.id);
  await submit({ ...input, text: 'different' }, 409);
  const completed = await waitForStatus(first.id, 'succeeded');
  assert.equal(completed.result.text, input.text);
  const artifact = path.join(home, 'artifacts', first.id, 'echo.txt');
  assert.equal(path.resolve(completed.result.artifact), artifact);
  assert.equal(await readFile(artifact, 'utf8'), input.text);

  // The public echo schema accepts a boolean switch only, with no caller-supplied output path.
  await submit({ text: 'bad', writeFile: '../escape.txt' }, 400);
  await submit({ text: 'bad', writeFile: true, artifactPath: path.join(home, 'escape.txt') }, 400);
  await submit({ text: 'bad', writeFile: true, fileName: '..\\escape.txt' }, 400);
  assert.deepEqual((await api('/tasks')).tasks.map(item => item.id), [first.id]);
  await assert.rejects(readFile(path.join(home, 'escape.txt')), { code: 'ENOENT' });

  const cancelled = await submit({ text: 'cancel', delayMs: 60000, writeFile: true });
  await waitForStatus(cancelled.id, 'running');
  const cancellation = await api(`/tasks/${cancelled.id}/cancel`, { method: 'POST' });
  assert.equal(cancellation.status, 'cancelled');
  assert.equal((await task(cancelled.id)).status, 'cancelled');

  const ongoing = await submit({ text: 'crash', delayMs: 60000, writeFile: true, requestId: 'crash' });
  await waitForStatus(ongoing.id, 'running');
  await api('/tools/test.echo', { method: 'PUT', body: { enabled: false } });
  await api('/pools/test', { method: 'PUT', body: { enabled: false } });
  assert.equal((await task(ongoing.id)).status, 'running');

  // Kill the service abruptly and retain only the isolated data directory for restart.
  await stopService(service);
  const restarted = startService(home);
  services.push(restarted);
  connection = await connectionFor(home, restarted, connection.token);
  assert.equal((await task(ongoing.id)).status, 'interrupted');
  assert.equal((await task(cancelled.id)).status, 'cancelled');
  assert.equal((await task(first.id)).status, 'succeeded');
  assert.equal(await readFile(artifact, 'utf8'), input.text);
  for (const id of [cancelled.id, ongoing.id]) {
    await assert.rejects(readFile(path.join(home, 'artifacts', id, 'echo.txt')), { code: 'ENOENT' });
  }

  const preferences = await api('/tools');
  assert.equal(preferences.pools.find(pool => pool.id === 'test').enabled, false);
  const echo = preferences.tools.find(tool => tool.id === 'test.echo');
  assert.equal(echo.enabled, false);
  assert.equal(echo.effective, false);
  await submit({ text: 'disabled' }, 404);
  await api('/pools/test', { method: 'PUT', body: { enabled: true } });
  const restoredPool = await api('/tools');
  assert.equal(restoredPool.pools.find(pool => pool.id === 'test').enabled, true);
  assert.equal(restoredPool.tools.find(tool => tool.id === 'test.echo').effective, false);
  await submit({ text: 'still disabled' }, 404);
  await api('/tools/test.echo', { method: 'PUT', body: { enabled: true } });
  assert.equal((await api('/tools')).tools.find(tool => tool.id === 'test.echo').effective, true);
  assert.equal((await submit(input)).id, first.id);
  assert.equal((await submit(ongoing.input)).status, 'interrupted');
  await submit({ ...input, text: 'different again' }, 409);
  assert.equal((await api('/tasks')).tasks.length, 3);
});
