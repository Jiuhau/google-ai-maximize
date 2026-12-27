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
    getTool: id => ({ poolAccounts: () => id === 'aistudio' ? tracker.report(accounts) : accounts }),
  };
  const gemini = { dedicated: id => id === 'fake-a' };
  const messages = [];
  const start = read => {
    const watch = watchLogins(home, store, gemini, { read, notify: m => messages.push(m) });
    t.after(() => watch.close());
    return watch;
  };
  return { home, store, gemini, tracker, messages, start };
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
  assert.equal(watch.list('fake-a').find(row => row.pool === 'gemini').state, 'unknown');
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
