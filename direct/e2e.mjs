import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { venvPython } from '../src/platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
assert.ok(existsSync(python), 'Install direct/.venv, or point GAM_DIRECT_PYTHON at one, before running this test.');
const temporary = mkdtempSync(path.join(root, '.direct-e2e-'));
const project = path.join(temporary, 'project');
const home = path.join(temporary, 'home');
const env = { ...process.env, GAM_HOME: home, GAM_DIRECT_PYTHON: python, PYTHONUTF8: '1' };
let server;

function command(args, input, expected = 0) {
  const result = spawnSync(process.execPath, args, { cwd: project, env, input,
    encoding: 'utf8', windowsHide: true, timeout: 80000 });
  assert.equal(result.status, expected, result.stderr || result.error?.message);
  return expected === 0 ? JSON.parse(result.stdout) : result.stderr;
}
function cli(...args) {
  return command(['src/main.js', ...args]);
}
async function finish(id) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const task = cli('get', id);
    if (!['queued', 'running'].includes(task.status)) {
      assert.equal(task.status, 'succeeded', JSON.stringify(task));
      return task;
    }
    await delay(100);
  }
  assert.fail('Task did not finish within deadline.');
}
function submit(input) {
  return command(['src/main.js', 'run', 'gemini.chat', '-'], JSON.stringify(input));
}

try {
  mkdirSync(project);
  mkdirSync(home);
  // Whole directories, so that new modules need no list here. node_modules is not copied:
  // the project sits inside the repository and Node resolves packages from its parents.
  cpSync(path.join(root, 'package.json'), path.join(project, 'package.json'));
  for (const name of ['src', 'direct']) {
    cpSync(path.join(root, name), path.join(project, name), { recursive: true,
      filter: source => !['.venv', '__pycache__'].includes(path.basename(source)) });
  }
  cpSync(path.join(root, 'direct', 'worker.py'), path.join(project, 'direct', 'worker_impl.py'));
  cpSync(path.join(root, 'direct', 'e2e_wire.py'), path.join(project, 'direct', 'worker.py'));
  const diagnostic = spawnSync(python, ['direct/worker.py'], {
    cwd: project, env, encoding: 'utf8', input: '{"action":"probe","accountId":"alpha"}\n', timeout: 60000,
  });
  assert.equal(diagnostic.status, 0, diagnostic.stderr);
  assert.equal(JSON.parse(diagnostic.stdout).error.code, 'LOGIN_REQUIRED');
  assert.match(command(['src/accounts-cli.js', 'direct-check', 'alpha'], undefined, 1), /LOGIN_REQUIRED/);
  assert.equal(existsSync(path.join(home, 'accounts.json')), false);
  const enrollment = spawnSync(python, ['-I', 'direct/worker.py', '--enroll-fixture'], {
    cwd: project, env, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  assert.equal(enrollment.status, 0, enrollment.stderr);
  const report = command(['src/accounts-cli.js', 'direct-add', 'alpha']);
  assert.equal(report.authenticated, true);
  assert.equal(report.enabled, false);
  assert.equal(report.paidFallbackState, 'disabled');
  assert.deepEqual(report.windows.map(w => [w.kind, w.remainingPercent]), [['5h', 75], ['week', 50]]);
  assert.equal(Object.hasOwn(report, 'identity'), false);
  // Simulated acceptance of the synthetic fixture, using the normal account management API.
  writeFileSync(path.join(project, 'fixture-accept-one.mjs'), `
    import { runAccountsCli } from './src/accounts-cli.js';
    const [tool, operation] = process.argv.slice(2);
    const code = await runAccountsCli(['accept', 'alpha', tool, operation, '--record', 'offline-fixture'],
      { confirm: async () => true, stdout: () => {} });
    if (code) process.exit(code);
    console.log('{}');
  `);
  writeFileSync(path.join(project, 'fixture-accept.mjs'), `
    import { runAccountsCli } from './src/accounts-cli.js';
    for (const operation of ['new', 'continue']) {
      const code = await runAccountsCli(['accept', 'alpha', 'gemini.chat', operation, '--record', 'offline-fixture'],
        { confirm: async () => true, stdout: () => {} });
      if (code) process.exit(code);
    }
    const code = await runAccountsCli(['enable', 'alpha'], { stdout: () => {} });
    if (code) process.exit(code);
    console.log('{}');
  `);
  command(['fixture-accept.mjs']);
  server = spawn(process.execPath, ['src/main.js', 'serve'], { cwd: project, env,
    windowsHide: true, stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (!existsSync(path.join(home, 'connection.json')) && Date.now() < deadline) {
    assert.equal(server.exitCode, null);
    await delay(100);
  }
  assert.ok(existsSync(path.join(home, 'connection.json')), 'Service not ready.');
  cli('pool', 'gemini', 'on');
  cli('tool', 'gemini.chat', 'on');
  const firstInput = { operation: 'new', accountId: 'alpha', prompt: '测试', requestId: 'first', model: 'Auto' };
  const first = await finish(submit(firstInput).id);
  assert.equal(first.result.text, '回答 1');
  assert.equal(first.result.model, 'Auto');
  const secondInput = { operation: 'continue', accountId: 'alpha', prompt: '续聊', requestId: 'second', model: 'Auto',
    conversationId: first.result.conversationId, expectedTurnId: first.result.turnId };
  const second = await finish(submit(secondInput).id);
  assert.equal(second.result.text, '回答 2');
  assert.equal(second.result.conversationId, first.result.conversationId);
  assert.equal(second.result.parentTurnId, first.result.turnId);
  assert.notEqual(second.result.turnId, first.result.turnId);
  assert.equal(submit(firstInput).id, first.id);
  assert.equal(submit(secondInput).id, second.id);
  const stopped = once(server, 'close');
  server.kill();
  await stopped;
  rmSync(path.join(home, 'connection.json'), { force: true });
  const image = path.join(temporary, 'shot.png');
  writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452000000280000001408020000000000000000000000'
    + '49454e44ae426082', 'hex'));
  for (const [tool, input] of [
    ['gemini.search', { operation: 'search', query: '版本号', requestId: 'search' }],
    ['gemini.analyze', { operation: 'analyze', prompt: '图里写了什么', requestId: 'analyze', inputRefs: [image] }],
  ]) {
    command(['fixture-accept-one.mjs', tool, input.operation]);
  }
  server = spawn(process.execPath, ['src/main.js', 'serve'], { cwd: project, env, windowsHide: true, stdio: 'ignore' });
  const restarted = Date.now() + 20000;
  while (!existsSync(path.join(home, 'connection.json')) && Date.now() < restarted) await delay(100);
  cli('tool', 'gemini.search', 'on');
  cli('tool', 'gemini.analyze', 'on');
  const found = await finish(command(['src/main.js', 'run', 'gemini.search', '-'],
    JSON.stringify({ operation: 'search', query: '版本号', requestId: 'search' })).id);
  assert.deepEqual(found.result.sources, [{ sourceId: '1', url: 'https://a.example/1', title: '来源一' }]);
  assert.equal(found.result.citations.length, 1);
  const analyzed = await finish(command(['src/main.js', 'run', 'gemini.analyze', '-'],
    JSON.stringify({ operation: 'analyze', prompt: '图里写了什么', requestId: 'analyze', inputRefs: [image] })).id);
  assert.equal(analyzed.result.evidenceUnavailable, true);
  assert.equal(analyzed.result.processedInputs[0].inputRef, image);
  assert.equal(readFileSync(path.join(home, 'posts.txt'), 'utf8').trim().split(/\r?\n/).length, 4);
  console.log('PASS CLI → Node account/task → Python worker → Gemini-API 2.1.1: two turns, replay, missing login, separate quota windows, search sources and one local file upload.');
} finally {
  if (server && server.exitCode === null) {
    const closed = once(server, 'close');
    server.kill();
    await closed;
  }
  assert.equal(path.dirname(temporary), path.resolve(root));
  rmSync(temporary, { recursive: true, force: true });
}
