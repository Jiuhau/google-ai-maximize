import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manageAccounts } from '../src/gemini/onboard.js';
import { loginSelection } from '../src/login-tool.js';
import { loginCommand } from '../src/login-status.js';
import { loginPrompt } from '../src/mcp.js';
import { diagnose } from '../src/doctor.js';
import { createQueries } from '../src/queries.js';
import { createTasks } from '../src/tasks.js';
import { createStore } from '../src/store.js';
import { taskContent } from '../src/task-images.js';
import { submissionGate } from '../src/submission-gate.js';
import { createFlowTools } from '../src/flow.js';
import { setFlowAccounts } from '../src/flow-accounts.js';
import { createStudioTools } from '../src/aistudio.js';
import { setStudioAccounts } from '../src/aistudio-accounts.js';

function fixture(t, cleanup = []) {
  const home = fs.mkdtempSync(join(tmpdir(), 'gam-example-'));
  t.after(() => {
    for (const close of cleanup) close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const accounts = ['Example_A', 'personal'].map((id, i) => ({
    id, enabled: true, identity: String(i).repeat(64), transport: 'gemini-webapi',
  }));
  fs.writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  return home;
}

const rename = (home, name, id = 'Example_A') => manageAccounts(home, { action: 'alias', id, name });

test('login selection, display and registration keep a single original binding', async t => {
  const home = fixture(t);
  await rename(home, '示例甲');
  const profile = join(home, 'direct', 'browser-profiles', 'Example_A', 'data', 'Default');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(join(profile, 'Preferences'), JSON.stringify({ account_info: [{ email: 'fake@example.invalid' }] }));
  const digest = createHash('sha256').update('Example_A').digest('hex');
  fs.writeFileSync(join(home, 'direct', digest + '.login.json'), JSON.stringify({ account: 'Example_A', code: 'OK' }));
  const { menu, id, rows } = loginSelection(home, {});
  assert.equal(id, undefined);
  assert.match(menu, /示例甲.*f\*\*\*@e\*\*\*.*上次登录检查通过/);
  assert.match(menu, /personal.*未登记.*未知/);
  assert.doesNotMatch(menu, /fake|invalid/);
  assert.equal(loginCommand('Example_A', home), 'gmax login 示例甲');
  for (const accountId of ['示例甲', 'Example_A', 'example_a']) {
    assert.equal(loginSelection(home, { accountId }).id, 'Example_A');
  }
  for (const accountId of ['示例乙', '错误/名', 'NUL', 'x & echo']) {
    assert.throws(() => loginSelection(home, { accountId }));
  }
  for (const name of ['示例甲', '../示例', '示例:', '示例 ', 'x&示例', '示例\n', '示例'.repeat(20)]) {
    await assert.rejects(rename(home, name, 'personal'));
  }
  await assert.rejects(rename(home, '示例乙', 'missing'));
  await rename(home, '虚构甲', 'example_a');
  assert.throws(() => loginSelection(home, { accountId: rows[0].id }, rows[0]), /更改/);
  const finish = identity => manageAccounts(home, { action: 'finish-login', id: 'Example_A', activatePools: () => [] },
    { directProvider: { probe: async () => ({ authenticated: true, identity, checkedAt: Date.now(),
      expiresAt: Date.now() + 10000, windows: [], model: 'Auto' }) } });
  await assert.rejects(finish('1'.repeat(64)), /mismatch/);
  await finish('0'.repeat(64));
  assert.equal(loginSelection(home, { accountId: '虚构甲' }).id, 'Example_A');
  assert.equal((await manageAccounts(home, { action: 'list' })).length, 2);
  assert.throws(() => loginSelection(home, { accountId: '示例甲' }));
  const params = { name: 'login', arguments: { accountId: '虚构甲' } };
  assert.match(loginPrompt(params).messages[0].content.text, /account_login.*虚构甲/);
  assert.throws(() => loginPrompt({ ...params, arguments: { password: 'fake' } }));
  assert.throws(() => loginPrompt({ ...params, arguments: { accountId: 'x;echo' } }));
});

test('doctor reports only local observations and never outputs raw connection fields', async t => {
  const home = fixture(t);
  await rename(home, '示例甲');
  const db = createStore(join(home, 'tasks.sqlite'), [{ name: 'flow.image', pool: 'flow' }]);
  db.setEnabled('pool', 'flow', false);
  db.close();
  setStudioAccounts(home, ['Example_A']);
  const file = join(home, 'connection.json');
  fs.writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:1', token: 'f'.repeat(64) }));
  const check = ping => diagnose(home, { ping, env: { LOCALAPPDATA: home }, python: join(home, 'example.exe') });
  const first = await check(async () => true);
  const text = first.join('\n');
  assert.match(text, /服务已连接/);
  assert.match(text, /示例甲.*未知/);
  assert.match(text, /AI Studio.*开启.*已配置/);
  assert.match(text, /Flow · 关闭/);
  for (const pool of ['Gemini', 'Flow Music', 'AI Mode']) assert.ok(text.includes(pool));
  assert.doesNotMatch(text, /127\.|ffff|Example_A|@/);
  assert.ok((await check(async () => false)).some(line => line.includes('未响应')));
  fs.writeFileSync(file, '{}');
  let calls = 0;
  await check(async () => { calls++; });
  assert.equal(calls, 0);
});

test('existing request, quota and historical task use original id after renaming', async t => {
  const cleanup = [];
  const home = fixture(t, cleanup);
  const store = createStore(join(home, 'tasks.sqlite'), []);
  const tools = createStudioTools(home, { dedicated: () => true }, { spawnProcess: assert.fail });
  const old = { id: randomUUID(), requestId: 'example', status: 'succeeded', createdAt: new Date().toISOString(), tool: 'aistudio.generate',
    accountId: 'Example_A', input: tools[0].inputSchema.parse({ accountId: 'Example_A', requestId: 'example', prompt: 'demo' }) };
  store.save(old);
  const tasks = createTasks({ ...store, getTool: () => tools[0] }, home);
  cleanup.push(() => { tasks.close(); store.close(); });
  await rename(home, '示例甲');
  const input = { ...old.input, accountId: '示例甲' };
  assert.equal((await tasks.submit(old.tool, input)).id, old.id);
  assert.equal(tasks.getTask(old.id).accountId, 'Example_A');
  assert.equal(tasks.getTask(old.id).displayName, '示例甲');
  await assert.rejects(tasks.submit(old.tool, { ...input, accountId: 'personal' }));
  const queries = createQueries({ home, store, getTask: tasks.getTask,
    gemini: { readQuota: async id => [{ id, enabled: true }] } });
  const result = await queries.tools[1].call({ pool: 'gemini', accountId: '示例甲', noBrowser: true });
  const [account] = JSON.parse(result.content[0].text).pools.gemini.accounts;
  assert.equal(account.displayName, '示例甲');
  assert.equal(account.accountId, 'Example_A');
  queries.close();
});

test('submission spacing persists and content errors do not pause a pool', async t => {
  const home = fixture(t);
  let time = 1000;
  const clock = { now: () => time, wait: async ms => { time += ms; } };
  const gate = submissionGate(home, 'flow', clock);
  await assert.rejects(gate.run(null, async () => { throw Object.assign(Error(), { code: 'FLOW_REFUSED' }); }));
  assert.equal(await submissionGate(home, 'flow', clock).run(null, () => time), 4000);
});

for (const pool of ['flow', 'aistudio']) test(pool + ' blocks other accounts after a refusal, including queued work and restart', async t => {
  const home = fixture(t);
  let sends = 0;
  let reads = 0;
  const spawnProcess = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.stdin.once('data', chunk => {
      const request = JSON.parse(chunk);
      const read = request.action === 'balance';
      if (read) reads++;
      else sends++;
      queueMicrotask(() => {
        if (!read) child.stdout.write('{"event":"submitted"}\n');
        child.stdout.end(JSON.stringify(read ? { ok: true, result: { credits: 10, tier: 'pro' } }
          : { ok: false, error: { code: pool === 'flow' ? 'PUBLIC_ERROR_UNUSUAL_ACTIVITY' : 'PERMISSION_DENIED',
            remoteState: pool === 'flow' ? 'completed' : 'notStarted' } }));
        child.emit('close', 0);
      });
    });
    return child;
  };
  const gemini = { dedicated: () => true, occupy: (_, work) => work() };
  const build = () => (pool === 'flow' ? createFlowTools : createStudioTools)(home, gemini, { spawnProcess });
  (pool === 'flow' ? setFlowAccounts : setStudioAccounts)(home, ['Example_A', 'personal']);
  const tool = build().find(row => row.name === (pool === 'flow' ? 'flow.image' : 'aistudio.generate'));
  const work = accountId => tool.execute({ prompt: 'demo' }, { accountId, signal: new AbortController().signal });
  const [first, second] = await Promise.allSettled([work('Example_A'), work('personal')]);
  assert.equal(first.reason.remoteState, pool === 'flow' ? 'completed' : 'unknown');
  assert.match(first.reason.message, /暂停/);
  assert.equal(second.reason.remoteState, 'notStarted');
  assert.equal(sends, 1);
  for (const other of build()) {
    assert.throws(() => other.bind({ accountId: 'personal' }), /暂停/);
    assert.ok(other.poolAccounts().every(a => a.paused));
  }
  submissionGate(home, pool === 'flow' ? 'aistudio' : 'flow').check();
  if (pool === 'flow') {
    const before = reads;
    await tool.poolQuota(undefined, 'personal', true);
    assert.equal(reads, before + 1);
  }
  assert.equal(sends, 1);
});

test('task image previews stay under the encoded envelope limit and inside their own task', async t => {
  const home = fixture(t);
  const id = randomUUID();
  const dir = join(home, 'artifacts', id);
  fs.mkdirSync(dir, { recursive: true });
  const filename = 'example.png';
  const path = join(dir, filename);
  const pic = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64');
  fs.writeFileSync(path, pic);
  const file = { path, filename, mimeType: 'image/png', sizeBytes: pic.length };
  const task = { id, tool: 'gemini.image', status: 'succeeded', result: { artifacts: [file] } };
  const q = createQueries({ home, getTask: () => task });
  const preview = await q.tools[0].call({ id }, undefined, 1);
  assert.equal(preview.content[1].data, pic.toString('base64'));
  const lookup = (item, other = {}) => taskContent(home, { ...task, ...other, result: { artifacts: [item] } }, 1).content.length;
  for (const bad of [{ mimeType: 'image/jpeg' }, { path: join(home, 'outside.png') }, { filename: '../example.png' },
    { filename: 'image.png:stream' }, { sizeBytes: pic.length - 1 }]) assert.equal(lookup({ ...file, ...bad }), 1);
  assert.equal(lookup(file, { tool: 'test.echo' }), 1);
  assert.equal(lookup(file, { id: '..' }), 1);
  const requestId = '测"'.repeat(50);
  const size = result => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result })) + 1;
  const limit = 4 * 1024 * 1024;
  task.text = '';
  task.text = 'a'.repeat(limit - size(taskContent(home, task, requestId)));
  assert.equal(size(taskContent(home, task, requestId)), limit);
  task.text += 'a';
  const fallback = taskContent(home, task, requestId);
  assert.equal(fallback.content.length, 1);
  assert.deepEqual(JSON.parse(fallback.content[0].text), task);
  task.text += '测试'.repeat(200);
  const summary = taskContent(home, task, requestId);
  assert.ok(size(summary) < limit);
  assert.match(summary.content[0].text, /gmax get/);
  const corrupt = Buffer.from(pic);
  corrupt[43] ^= 1;
  fs.writeFileSync(path, corrupt);
  assert.equal(lookup(file), 1);
  fs.writeFileSync(path, pic);
  fs.linkSync(path, join(home, 'linked.png'));
  assert.equal(lookup(file), 1);
  fs.unlinkSync(path);
  fs.writeFileSync(path, Buffer.alloc(pic.length));
  assert.equal(lookup(file), 1);
  q.close();
});

test('an unwritable final record leaves restart protection without extending it on every restart', async t => {
  const home = fixture(t);
  let time = 1000;
  let writable = true;
  const clock = { now: () => time, rename(from, to) {
    if (!writable) throw Error('simulated write failure');
    fs.renameSync(from, to);
  } };
  for (const pool of ['flow', 'aistudio']) {
    const gate = submissionGate(home, pool, clock);
    const start = time;
    const error = Object.assign(Error('refused'), { code: 'VERIFICATION_REQUIRED', remoteState: 'unknown' });
    const work = () => {
      writable = false;
      throw error;
    };
    await assert.rejects(pool === 'flow' ? gate.observe(work) : gate.run(null, work), /暂停记录写入失败/);
    assert.equal(error.remoteState, 'unknown');
    assert.throws(gate.check, /暂停/);
    writable = true;
    time += 10000;
    const restarted = submissionGate(home, pool, clock);
    assert.throws(restarted.check, /未能保存.*暂停到/);
    const deadline = Date.parse(restarted.report([{}])[0].pausedUntil);
    assert.equal(deadline, start + 95 * 60000);
    time = deadline - 1;
    assert.throws(submissionGate(home, pool, clock).check, /暂停/);
    time++;
    const recovered = submissionGate(home, pool, clock);
    recovered.check();
    writable = false;
    await assert.rejects(recovered.run(null, assert.fail), /未发送/);
    writable = true;
    await recovered.run(null, () => 'ok');
    submissionGate(home, pool, clock).check();
  }
});

test('concurrent work keeps its marker until the last completion and does not block live diagnostics', async t => {
  const home = fixture(t);
  const gate = submissionGate(home, 'flow');
  const first = Promise.withResolvers();
  const running = gate.observe(() => first.promise);
  await gate.observe(() => 'ok');
  const stored = () => JSON.parse(fs.readFileSync(join(home, 'flow-submissions.json'), 'utf8'));
  assert.ok(stored().pendingUntil);
  submissionGate(home, 'flow', { inspectOnly: true }).check();
  first.resolve('finished');
  assert.equal(await running, 'finished');
  assert.equal(stored().pendingUntil, undefined);
  submissionGate(home, 'flow').check();
  let time = 1000;
  const timed = submissionGate(home, 'aistudio', { now: () => time });
  const reject = () => { throw Object.assign(Error(), { code: 'VERIFICATION_REQUIRED' }); };
  await assert.rejects(timed.observe(reject), /暂停/);
  const deadline = timed.report([{}])[0].pausedUntil;
  time += 5000;
  await assert.rejects(timed.observe(reject), /暂停/);
  assert.equal(timed.report([{}])[0].pausedUntil, deadline);
});

for (const scenario of ['single', 'mixed', 'before', 'after']) {
  test('balance verification pauses all Flow submissions: ' + scenario, async t => {
    const home = fixture(t);
    setFlowAccounts(home, ['Example_A', 'personal']);
    let reads = 0, sends = 0;
    const spawnProcess = () => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
      child.stdin.once('data', chunk => queueMicrotask(() => {
        const request = JSON.parse(chunk);
        let reply;
        if (request.action === 'balance') {
          reads++;
          const reject = scenario === 'after' ? reads === 2 : request.accountId === 'Example_A';
          reply = reject ? { ok: false, error: { code: 'VERIFICATION_REQUIRED', remoteState: 'notStarted' } }
            : { ok: true, result: { credits: 10, tier: 'pro' } };
        } else {
          sends++;
          const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64');
          fs.writeFileSync(join(request.stagingDir, 'example.png'), bytes);
          reply = { ok: true, result: { pieces: [{}], files: [{ name: 'example.png', sizeBytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex') }] } };
        }
        child.stdout.end(JSON.stringify(reply));
        child.emit('close', 0);
      }));
      return child;
    };
    const tool = createFlowTools(home, { dedicated: () => true, occupy: (_, work) => work() }, { spawnProcess })
      .find(item => item.name === 'flow.image');
    const execute = () => tool.execute({ prompt: 'demo' }, { accountId: 'Example_A', writeArtifact: name => name });
    if (scenario === 'mixed') {
      const rows = await tool.poolQuota(undefined, undefined, true);
      assert.equal(rows.find(row => row.id === 'personal').credits, 10);
      assert.ok(rows.every(row => row.paused));
    } else if (scenario === 'after') {
      const result = await execute();
      assert.equal(result.artifacts[0].filename, 'example.png');
      assert.equal(result.creditsAfter, null);
    } else {
      await assert.rejects(scenario === 'before' ? execute() : tool.poolQuota(undefined, 'Example_A', true),
        error => error.remoteState === 'notStarted' && error.message.split('整个池暂停').length === 2);
    }
    assert.equal(sends, scenario === 'after' ? 1 : 0);
    assert.throws(() => tool.bind({ accountId: 'personal' }), /暂停/);
    assert.throws(submissionGate(home, 'flow').check, /暂停/);
    const report = await diagnose(home, { env: {}, python: join(home, 'fake.exe'), ping: assert.fail });
    assert.ok(report.some(line => /Flow · .*暂停到/.test(line)));
    const until = tool.poolAccounts()[0].pausedUntil;
    await tool.poolQuota(undefined, 'personal', true);
    assert.equal(tool.poolAccounts()[0].pausedUntil, until);
  });
}

test('bounded image container checks discard damaged payloads with intact edges', t => {
  const home = fixture(t);
  const id = randomUUID();
  const dir = join(home, 'artifacts', id);
  fs.mkdirSync(dir, { recursive: true });
  // Synthetic 2x2 solid colour fixtures.
  const samples = {
    gif: 'R0lGODdhAgACAIEAAH94UAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7',
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCUBMM//9k=',
    webp: 'UklGRjAAAABXRUJQVlA4ICQAAABwAQCdASoCAAIAAUAmJYgCdAFAAAD+4Ll/G/1a+TJSKv75oAA=',
  };
  for (const [format, data] of Object.entries(samples)) {
    const bytes = Buffer.from(data, 'base64');
    const filename = 'example.' + format;
    const file = { filename, path: join(dir, filename), sizeBytes: bytes.length, mimeType: 'image/' + format };
    const task = { id, tool: 'flow.image', status: 'succeeded', result: { artifacts: [file] } };
    fs.writeFileSync(file.path, bytes);
    assert.equal(taskContent(home, task, 1).content.length, 2, format);
    bytes.fill(0, format === 'jpeg' ? bytes.indexOf(Buffer.from('ffc4', 'hex')) : 13, bytes.length - 2);
    fs.writeFileSync(file.path, bytes);
    const { content } = taskContent(home, task, 1);
    assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(task) }], format);
  }
});
