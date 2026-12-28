import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { watchLogins } from '../src/login-watch.js';
import * as loginState from '../src/login-status.js';
import { createQueries } from '../src/queries.js';
import { estimateQuota, makeQuotaInsights } from '../src/quota-insights.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const at = offset => new Date(Date.now() + offset).toISOString();

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'quota-demo-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'direct'));
  const id = 'demo';
  const account = { id, enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' };
  const save = () => writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  save();
  writeFileSync(join(home, 'aistudio.json'), JSON.stringify({ accountId: id }));
  const path = join(home, 'direct', hash(id));
  function login(pools, time = at(-5000), code = 'OK') {
    writeFileSync(path + '.login.json', JSON.stringify({ account: id, code, time }));
    writeFileSync(path + '.login-pools.json', JSON.stringify({ time, binding: hash(account.identity), pools }));
  }
  const notebook = { id, enabled: true, usable: true, observedAt: at(-100),
    windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 95, resetAt: at(60000) })),
    estimates: [{ operation: 'ask', percent: 2, sufficient: true }] };
  const pools = ['aistudio', 'notebook', 'flow'];
  const tracker = loginState.loginTracker(home);
  const store = {
    describe: () => ({ pools: pools.map(id => ({ id, enabled: true })),
      tools: pools.map(id => ({ id, pool: id, effective: true })) }),
    isToolEnabled: () => true,
    getTool: pool => ({ poolAccounts: () => tracker.report([{ id, enabled: true }]),
      ...(pool === 'notebook' && { poolQuota: async () => [notebook] }) }),
  };
  const gemini = { dedicated: key => key === id };
  const watcher = watchLogins(home, store, gemini, { read: async () => ({}) });
  t.after(() => watcher.close());
  const queries = createQueries({ home, store, gemini, logins: watcher });
  t.after(() => queries.close());
  const alerts = (state, checkedAt = at(-10000)) => writeFileSync(join(home, 'login-alerts.json'),
    JSON.stringify(pools.map(pool => ({ pool, state, checkedAt, accountId: id, confirmed: true }))));
  return { queries, tracker, watcher, alerts, login, notebook, rebind() { account.identity = 'b'.repeat(64); save(); } };
}

test('unused passive pools after the first real watcher sweep stay configured, active errors remain', async t => {
  const { queries, watcher, notebook } = fixture(t);
  await watcher.check();
  assert.equal(watcher.list().filter(row => row.state === 'unknown').length, 3);
  const { pools, insights } = await queries.readQuota();
  assert.equal(pools.aistudio.accounts[0].loginNotice, undefined);
  assert.equal(insights.aistudio.accounts[0].availability, 'unknown');
  assert.match(insights.aistudio.accounts[0].availabilityReason, /未核验.*付费/);
  assert.equal(pools.flow.accounts[0].loginNotice.state, 'unknown');
  assert.equal(insights.notebook.accounts[0].availability, 'available');
  const [estimate] = makeQuotaInsights(queries).tools;
  const input = { tool: 'notebook.ask', accountId: 'demo' };
  assert.equal(JSON.parse((await estimate.call(input)).content[0].text).estimate, 2);
  const quote = loginNotice => estimateQuota(input.tool, input, { ...notebook, loginNotice }).estimate;
  assert.equal(quote({ state: 'unknown' }), 2);
  assert.equal(quote({ state: 'unknown', reason: '检查失败' }), null);
  assert.equal(quote({ state: 'unknown', error: '检查失败' }), null);
  assert.equal(quote({ state: 'loginRequired' }), null);
  assert.equal(quote({ state: 'refreshNeeded' }), null);
  assert.equal(estimateQuota(input.tool, input, { ...notebook, accountId: 'different' }).estimate, null);
  notebook.reason = '权限不足';
  notebook.usable = false;
  assert.equal(JSON.parse((await estimate.call(input)).content[0].text).estimate, null);
});

test('only later same-pool success supersedes a login alert, with a matching current binding', async t => {
  const { queries, alerts, login, rebind, notebook } = fixture(t);
  const read = async pool => (await queries.readQuota({ pool })).pools[pool].accounts[0].loginNotice?.state;
  alerts('loginRequired');
  login({ flow: 'verified', aistudio: 'configured', notebook: 'configured' });
  assert.equal(await read('flow'), undefined);
  assert.equal(await read('aistudio'), 'loginRequired');
  assert.equal(await read('notebook'), undefined);
  notebook.cached = true;
  assert.equal(await read('notebook'), 'loginRequired');
  alerts('loginRequired', at(-1000));
  assert.equal(await read('flow'), 'loginRequired');
  login({ flow: 'verified' }, at(-500), 'INTERRUPTED');
  assert.equal(await read('flow'), 'loginRequired');
  login({ flow: 'verified' }, at(-400));
  assert.equal(await read('flow'), undefined);
  rebind();
  assert.equal(await read('flow'), 'loginRequired');
});

test('a passive unknown cannot erase an authorization failure', async t => {
  const { queries, login, alerts } = fixture(t);
  login({ aistudio: 'authorizationRequired' });
  alerts('unknown', at(-100));
  const report = await queries.readQuota({ pool: 'aistudio' });
  assert.equal(report.insights.aistudio.accounts[0].availability, 'unavailable');
  assert.match(report.pools.aistudio.accounts[0].reason, /授权|条款/);
});

test('explicit watcher failures survive projection without private details', async t => {
  const { queries, watcher } = fixture(t);
  watcher.list = () => [{ pool: 'notebook', accountId: 'demo', state: 'unknown', checkedAt: at(-20), error: 'private' }];
  const report = await queries.readQuota({ pool: 'notebook' });
  const row = report.pools.notebook.accounts[0];
  assert.equal(row.usable, false);
  assert.equal(estimateQuota('notebook.ask', {}, row).estimate, null);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

if (loginState.loginStatus) test('passive Studio permission check failure blocks a configured account', async t => {
  const { queries, tracker, alerts } = fixture(t);
  alerts('unknown');
  await assert.rejects(tracker.track('demo', Promise.reject(Object.assign(Error('private'), { code: 'PERMISSION_DENIED' }))));
  const result = await queries.readQuota({ pool: 'aistudio' });
  assert.equal(result.insights.aistudio.accounts[0].availability, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /private/);
});
