import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loginTracker } from '../src/login-status.js';
import { loginNotices, watchLogins } from '../src/login-watch.js';
import { createQueries } from '../src/queries.js';

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-watch-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const accounts = [{ id: 'fake-a', enabled: true }, { id: 'fake-off', enabled: false }];
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const tracker = loginTracker(home);
  const pools = ['gemini', 'aistudio', 'flowmusic', 'flow', 'aimode'].map(id => ({ id, enabled: id !== 'aimode' }));
  const store = {
    describe: () => ({ pools, tools: pools.map(({ id }) => ({ pool: id, id, effective: true })) }),
    getTool: id => ({ poolAccounts: () => ['aistudio', 'aimode'].includes(id) ? tracker.report(accounts) : accounts }),
  };
  const gemini = { dedicated: id => id === 'fake-a' };
  const messages = [];
  const start = read => {
    const watch = watchLogins(home, store, gemini, { read, notify: m => messages.push(m) });
    t.after(() => watch.close());
    return watch;
  };
  return { home, store, gemini, tracker, messages, start, pools };
}

test('login watch persists, deduplicates and recovers only with fresh evidence', async t => {
  const { home, start, messages } = setup(t);
  let value = 'loginRequired';
  const calls = [];
  const read = async (dir, id, pools) => {
    calls.push([id, pools]);
    if (!value) throw new Error('offline');
    return { gemini: value };
  };
  const first = start(read);
  await first.check();
  assert.deepEqual(calls, [['fake-a', ['gemini', 'flowmusic', 'flow']]]);
  assert.equal(loginNotices(home, 'fake-off').length, 0);
  assert.equal(first.list('fake-a').find(row => row.pool === 'gemini').state, 'loginRequired');
  assert.equal(first.list('fake-a').find(row => row.pool === 'flow').state, 'unknown');
  first.close();
  const watch = start(read);
  await watch.check();
  value = undefined;
  await watch.check();
  assert.equal(messages.length, 1);
  assert.equal(watch.list('fake-a').find(row => row.pool === 'gemini').state, 'loginRequired');
  value = 'ok';
  await watch.check();
  assert.match(messages[1], /恢复/);
  value = undefined;
  await watch.check();
  assert.equal(watch.list('fake-a').find(row => row.pool === 'gemini').state, 'ok');
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => !m.includes('fake-a')));
});

test('login watch shows passive failures to quota readers and ignores quota and network evidence', async t => {
  const { home, start, tracker, store, gemini, messages } = setup(t);
  const watch = start(async () => ({}));
  const fail = code => tracker.track('fake-a', Promise.reject(Object.assign(new Error(), { code })));
  await assert.rejects(fail('READ_FAILED'));
  await watch.check();
  assert.equal(messages.length, 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(fail('LOGIN_REQUIRED'));
  await watch.check();
  const queries = createQueries({ store, gemini, logins: watch });
  t.after(() => queries.close());
  const quota = queries.tools.find(tool => tool.name === 'quota.status');
  const response = await quota.call({ pool: 'aistudio', accountId: 'fake-a' });
  const account = JSON.parse(response.content[0].text).pools.aistudio.accounts[0];
  assert.equal(account.loginNotice.state, 'loginRequired');
  assert.match(account.loginNotice.message, /登录/);
  await tracker.track('fake-a', Promise.resolve({ credits: 2 }), false);
  await watch.check();
  assert.equal(watch.list('fake-a').find(row => row.pool === 'aistudio').state, 'loginRequired');
  await new Promise(resolve => setTimeout(resolve, 5));
  await tracker.track('fake-a', Promise.resolve({}));
  await watch.check();
  assert.equal(loginNotices(home).find(row => row.pool === 'aistudio').state, 'ok');
  assert.match(messages[1], /恢复/);
  await watch.check();
  assert.equal(watch.list('fake-a').find(row => row.pool === 'aistudio').state, 'unknown');
});

test('login watch does not overlap or publish after shutdown', async t => {
  const { start, home } = setup(t);
  let release;
  let calls = 0;
  const watch = start(() => new Promise(resolve => { calls++; release = resolve; }));
  const pending = watch.check();
  await watch.check();
  assert.equal(calls, 1);
  watch.close();
  release({ gemini: 'loginRequired' });
  await pending;
  assert.deepEqual(loginNotices(home), []);
});

test('quota and doctor match saved notices by original ID and pool after a local rename', async t => {
  const { home, store, gemini } = setup(t);
  const { diagnose } = await import('../src/doctor.js');
  const accounts = ['fake-a', 'fake-b'].map((id, i) => ({
    id, enabled: true, displayName: i ? '示例乙' : '示例甲', transport: 'gemini-webapi', identity: String(i).repeat(64),
  }));
  const checkedAt = new Date(0).toISOString();
  writeFileSync(join(home, 'login-alerts.json'), JSON.stringify([
    { accountId: 'fake-a', pool: 'aistudio', state: 'loginRequired', checkedAt },
    { accountId: 'fake-a', pool: 'flow', state: 'ok', checkedAt },
    { accountId: 'fake-b', pool: 'aistudio', state: 'loginRequired', checkedAt },
  ]));
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts }));
  const logins = { list: id => loginNotices(home, id) };
  const queries = createQueries({ home, store, gemini, logins });
  t.after(() => queries.close());
  const quota = queries.tools.find(tool => tool.name === 'quota.status');
  for (const accountId of ['示例甲', 'fake-a']) {
    const reply = await quota.call({ pool: 'aistudio', accountId });
    const pool = JSON.parse(reply.content[0].text).pools.aistudio;
    assert.equal(pool.accounts.length, 1);
    assert.equal(pool.loginNotices, undefined);
    assert.equal(pool.accounts[0].displayName, '示例甲');
    assert.equal(pool.accounts[0].loginNotice.accountId, 'fake-a');
    assert.equal(pool.accounts[0].loginNotice.state, 'loginRequired');
  }
  const missing = await quota.call({ pool: 'aistudio', accountId: '示例乙' });
  assert.equal(JSON.parse(missing.content[0].text).pools.aistudio.loginNotices[0].displayName, '示例乙');
  const text = (await diagnose(home, { env: {} })).join('\n');
  assert.match(text, /示例甲 · AI Studio · .*登录失效/);
  assert.match(text, /示例甲 · Flow · .*无法确认/);
  assert.doesNotMatch(text, /fake-a|fake-b/);
});

test('saved AI Mode session can expire without a login alert, including after upgrade', async t => {
  const { home, start, tracker, messages, pools } = setup(t);
  pools.forEach(pool => { pool.enabled = pool.id === 'aimode'; });
  const old = { accountId: 'fake-a', pool: 'aimode', state: 'loginRequired', checkedAt: new Date().toISOString() };
  writeFileSync(join(home, 'login-alerts.json'), JSON.stringify([old]));
  assert.equal(loginNotices(home)[0].state, 'unknown');
  let value = 'refreshNeeded';
  const read = async () => ({ aimode: value });
  const watch = start(read);
  await watch.check();
  await watch.check();
  const [notice] = watch.list();
  assert.equal(notice.state, 'refreshNeeded');
  assert.equal(notice.message, '本机保存的会话需要刷新，下次使用自动检查，暂时不用重新登录');
  assert.deepEqual(messages, []);
  value = 'unknown';
  await watch.check();
  assert.deepEqual(watch.list(), [notice]);
  value = 'refreshNeeded';
  await assert.rejects(tracker.track('fake-a', Promise.reject(Object.assign(new Error(), { code: 'LOGIN_REQUIRED' }))));
  await watch.check();
  watch.close();
  const restarted = start(read);
  await restarted.check();
  assert.equal(restarted.list()[0].state, 'loginRequired');
  assert.equal(messages.length, 1);
  await tracker.track('fake-a', Promise.resolve({}));
  await restarted.check();
  assert.equal(restarted.list()[0].state, 'ok');
  assert.match(messages[1], /恢复/);
  await restarted.check();
  assert.equal(messages.length, 2);
});
