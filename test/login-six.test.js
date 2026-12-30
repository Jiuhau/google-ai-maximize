import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { loginStatus } from '../src/login-status.js';
import { finishWindow } from '../src/login-cli.js';
import { loginTool } from '../src/login-tool.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const sample = { id: 'fixture', displayName: '示例甲', enabled: true, transport: 'gemini-webapi', identity: 'b'.repeat(64) };
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-login-six-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'direct'));
  const put = (file, value) => writeFileSync(join(home, file), JSON.stringify(value));
  const base = 'direct/' + hash(sample.id);
  const save = (pools, age = 0, code = 'OK') => {
    const time = new Date(Date.now() - age).toISOString();
    put(base + '.login.json', { time, account: sample.id, code, reason: 'private detail' });
    put(base + '.login-pools.json', { time, binding: hash(sample.identity), pools });
  };
  return { home, put, save };
}

test('login opens only explicitly, status can be read afterwards without a browser', async t => {
  const { home, put, save } = fixture(t);
  const opened = [];
  const tool = loginTool(home, { open: async (_, id) => opened.push(id) });
  assert.match(loginStatus({ home }).next, /登录/);
  assert.deepEqual(opened, []);
  const response = await tool.call({});
  assert.match(response.content[0].text, /验证码.*查登录状态和六个额度池/);
  put('accounts.json', { accounts: [sample] });
  put('flow.json', { accountIds: [sample.id] });
  put('aistudio.json', { accountId: sample.id });
  const read = () => loginStatus({ home }, sample.displayName).accounts[0];
  assert.equal(read().checkedAt, null);
  save({ gemini: 'verified', flow: 'verified', notebook: 'verified', aistudio: 'verified',
    flowmusic: 'authorizationRequired', aimode: 'unknown' });
  const row = read();
  assert.equal(row.accountId, sample.displayName);
  assert.deepEqual(row.pools.map(p => p.state),
    ['verified', 'unknown', 'verified', 'authorizationRequired', 'configured', 'configured']);
  assert.match(row.pools.at(-1).example, /列出/);
  assert.doesNotMatch(JSON.stringify(row), /private detail|fixture|b{64}|@|就绪/);
  assert.deepEqual(opened, ['personal']);
  save({ gemini: 'verified' }, 31 * 60_000);
  assert.equal(read().pools[0].state, 'configured');
  save({ gemini: 'verified' }, 0, 'INTERRUPTED');
  assert.equal(read().pools[0].state, 'unknown');
  save({ gemini: 'verified' });
  put('accounts.json', { accounts: [{ ...sample, identity: 'c'.repeat(64) }] });
  assert.equal(read().checkedAt, null);
  assert.equal(read().pools[0].state, 'configured');
});

test('terminal and MCP respect pool, tool, account switches and newer login warnings', t => {
  const { home, put, save } = fixture(t);
  put('accounts.json', { accounts: [sample] });
  save({ gemini: 'verified' }, 10000);
  put('flow.off', {});
  const db = new DatabaseSync(join(home, 'tasks.sqlite'));
  try {
    db.exec("CREATE TABLE preferences(kind,id,enabled); INSERT INTO preferences VALUES('pool','notebook',0),('tool','gemini.chat',0)");
  } finally { db.close(); }
  const { pools } = loginStatus({ home }).accounts[0];
  assert.equal(pools[0].example, undefined);
  assert.equal(pools[2].state, 'disabled');
  assert.equal(pools.at(-1).state, 'disabled');
  const store = { describe: () => ({ pools: [{ id: 'notebook', enabled: false }],
    tools: [{ pool: 'aimode', id: 'aimode.search', effective: false }] }) };
  const logins = { list: accountId => [{ accountId, pool: 'gemini', state: 'loginRequired', checkedAt: new Date().toISOString() }] };
  const read = () => loginStatus({ home, store, logins }).accounts[0].pools;
  assert.equal(read()[0].state, 'authorizationRequired');
  assert.equal(read()[1].state, 'disabled');
  assert.equal(read().at(-1).state, 'disabled');
  put('accounts.json', { accounts: [{ ...sample, enabled: false }] });
  assert.ok(read().every(p => p.state === 'disabled' && !p.example));
  put('accounts.json', { accounts: [{ ...sample, displayName: 'fake@example.invalid' }] });
  assert.deepEqual(loginStatus({ home }).accounts, []);
});

test('passive watch placeholders do not invalidate first use or clear real failures', async t => {
  const { loginTracker } = await import('../src/login-status.js');
  const { watchLogins } = await import('../src/login-watch.js');
  const { home, put, save } = fixture(t);
  put('accounts.json', { accounts: [sample] });
  put('aistudio.json', { accountIds: [sample.id] });
  put('flow.json', { accountIds: [sample.id] });
  const ids = ['aistudio', 'notebook', 'flow'];
  const trackers = new Map(ids.map(id => [id, loginTracker(home)]));
  const store = {
    describe: () => ({
      pools: ids.map(id => ({ id, enabled: true })),
      tools: ids.map(id => ({ id, pool: id, effective: true })),
    }),
    getTool: id => ({ poolAccounts: () => trackers.get(id).report([{ id: sample.id, enabled: true }]) }),
  };
  const calls = [];
  const logins = watchLogins(home, store, { dedicated: () => true }, {
    read: async (_, id, pools) => { calls.push(pools); return {}; }, notify: () => {},
  });
  t.after(() => logins.close());
  const read = pool => loginStatus({ home, store, logins }).accounts[0].pools.find(p => p.pool === pool);
  save({ aistudio: 'configured', notebook: 'configured', flow: 'verified' }, 5000);
  await logins.check();
  assert.deepEqual(calls, [['flow']]);
  assert.ok(logins.list(sample.id).every(n => n.state === 'unknown'));
  assert.equal(read('flow').state, 'unknown');
  assert.equal(read('aistudio').state, 'configured');
  assert.equal(read('notebook').state, 'configured');
  assert.match(read('aistudio').next, /付费密钥/);
  assert.match(read('notebook').next, /用量/);
  const fail = (pool, code) => assert.rejects(trackers.get(pool).track(sample.id,
    Promise.reject(Object.assign(Error('private detail'), { code }))));
  await fail('notebook', 'READ_FAILED');
  await fail('aistudio', 'CONSENT_REQUIRED');
  await logins.check();
  assert.equal(read('notebook').state, 'unknown');
  assert.equal(read('aistudio').state, 'authorizationRequired');
  await trackers.get('notebook').track('different', Promise.resolve({}));
  assert.equal(read('notebook').state, 'unknown');
  await trackers.get('notebook').track(sample.id, Promise.resolve({}));
  assert.equal(read('notebook').state, 'configured');
  await fail('notebook', 'LOGIN_REQUIRED');
  assert.equal(read('notebook').state, 'authorizationRequired');
  assert.doesNotMatch(JSON.stringify(read('notebook')), /private detail/);
});

test('passive empty notices preserve receipt restrictions and explicit refresh failures', t => {
  const { home, put, save } = fixture(t);
  put('accounts.json', { accounts: [sample] });
  put('aistudio.json', { accountIds: [sample.id] });
  save({ aistudio: 'authorizationRequired', notebook: 'unknown' }, 10000);
  let state = 'unknown';
  let detail = {};
  const logins = { list: accountId => ['aistudio', 'notebook'].map(pool => ({
    accountId, pool, state, checkedAt: new Date().toISOString(), ...detail,
  })) };
  const read = () => loginStatus({ home, logins }).accounts[0].pools.slice(-2).map(p => p.state);
  assert.deepEqual(read(), ['authorizationRequired', 'unknown']);
  state = 'ok';
  detail = { checkedAt: new Date(Date.now() + 60000).toISOString() };
  assert.deepEqual(read(), ['authorizationRequired', 'unknown']);
  detail = {};
  assert.deepEqual(read(), ['configured', 'configured']);
  save({ aistudio: 'configured', notebook: 'configured' }, 10000);
  state = 'unknown';
  detail = { error: 'READ_FAILED' };
  assert.deepEqual(read(), ['unknown', 'unknown']);
  detail = {};
  state = 'refreshNeeded';
  assert.deepEqual(read(), ['unknown', 'unknown']);
  state = 'loginRequired';
  assert.deepEqual(read(), ['authorizationRequired', 'authorizationRequired']);
});


test('only a successful AI login counts down or closes on a keypress', async () => {
  for (const [automatic, success, key, seconds] of [
    [true, true, false, 30], [true, true, true, 1],
    [true, false, false, 0], [false, true, false, 0], [false, false, false, 0],
  ]) {
    const input = new EventEmitter();
    input.isTTY = true;
    const actions = [];
    input.resume = () => actions.push('keep');
    input.pause = () => actions.push('close');
    input.setRawMode = enabled => actions.push(enabled);
    const lines = [];
    let ticks = 0;
    await finishWindow(success, {
      automatic, input, write: line => lines.push(line),
      wait: async ms => {
        assert.equal(ms, 1000);
        ticks++;
        if (key) input.emit('data', Buffer.from('x'));
      },
    });
    assert.equal(ticks, seconds);
    assert.deepEqual(actions, seconds ? [true, 'close', false] : automatic ? ['keep'] : []);
    assert.equal(lines.at(-1), seconds
      ? '\r这个窗口可以关了。' + (key ? 30 : 1) + ' 秒后自动关闭，按任意键立即关闭。 '
      : '这个窗口可以关了。\n');
    assert.equal(input.listenerCount('data'), 0);
  }
});
