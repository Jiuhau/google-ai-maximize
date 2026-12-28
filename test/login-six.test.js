import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { loginStatus } from '../src/login-status.js';
import { printLoginStatus } from '../src/login-cli.js';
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
  const lines = [];
  printLoginStatus(home, sample.id, true, line => lines.push(line));
  assert.equal(lines.filter(line => line.includes(' · ')).length, 6);
  assert.match(lines.join(' '), /AI Studio · 已配置.*Notebook · 已配置.*可以说「列出/);
  assert.doesNotMatch(lines.join(' '), /private detail|fixture|b{64}|@|就绪/);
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
