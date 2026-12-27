import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manageAccounts } from '../src/gemini/onboard.js';
import { finishLogin } from '../src/finish-login.js';
import { loginMessage } from '../src/login-status.js';
import { loginTool, onboarding } from '../src/login-tool.js';
import { runAccountsCli } from '../src/accounts-cli.js';
import { accountReader, assess } from '../src/gemini/access/accounts.js';
import { conversations } from '../src/gemini/access/conversations.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createStore } from '../src/store.js';

const identity = 'a'.repeat(64);
const quota = ['5h', 'week'].map(kind => ({ kind, remainingPercent: 50 }));

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gam-direct-account-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let overrides = {};
  let fault;
  let submissions = 0;
  const directProvider = {
    async probe() {
      if (fault) throw fault;
      return { authenticated: true, identity, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.search': ['search'] },
        windows: [], paidFallbackDisabled: null, checkedAt: Date.now(), expiresAt: Date.now() + 10000, ...overrides };
    },
    async execute(account, name, input, options) {
      options.beforePrepare();
      options.beforeSend();
      submissions++;
      return { text: 'fixture', model: 'Auto', externalConversationId: 'remote', turnId: 'turn-' + submissions };
    },
  };
  const browser = () => { throw new Error('Unexpected browser invocation'); };
  async function run(...args) {
    let output, error;
    const code = await runAccountsCli(args, { home, directProvider, open: browser, confirm: async () => true,
      stdout: value => { output = value; }, stderr: value => { error = value; } });
    return { code, data: output && JSON.parse(output), raw: output ?? error };
  }
  return { home, run, directProvider, set overrides(value) { overrides = value; },
    set fault(value) { fault = value; }, get submissions() { return submissions; } };
}

test('SDK discovery and registration require login, expose missing quota independently and hide identity', async t => {
  const f = fixture(t);
  f.fault = Object.assign(new Error('private detail'), { code: 'LOGIN_REQUIRED' });
  assert.match((await f.run('direct-check', 'alpha')).raw, /LOGIN_REQUIRED/);
  assert.equal((await f.run('direct-add', 'alpha')).code, 1);
  assert.equal(fs.existsSync(path.join(f.home, 'accounts.json')), false);
  f.fault = undefined;
  const discovery = await f.run('direct-check', 'alpha');
  assert.equal(discovery.data.registered, false);
  assert.equal(discovery.data.authenticated, true);
  assert.equal(discovery.data.quotaState, 'unknown');
  assert.equal(discovery.data.paidFallbackState, 'unknown');
  assert.match(discovery.data.reason, /quota evidence/);
  assert.doesNotMatch(discovery.raw, new RegExp(identity));
  assert.equal((await f.run('direct-add', 'alpha')).code, 0);
  assert.equal((await f.run('direct-add', 'beta')).code, 1);
  assert.equal((await f.run('enable', 'alpha')).code, 0);
  assert.equal((await f.run('check', 'alpha')).data.quotaState, 'unknown');
  assert.equal((await f.run('accept', 'alpha', 'gemini.chat', 'new', '--record', 'fixture')).code, 1);
  assert.equal((await f.run('list')).data[0].transport, 'gemini-webapi');
  f.overrides = { identity: 'b'.repeat(64) };
  assert.match((await f.run('check', 'alpha')).raw, /identity mismatch/);
});

test('direct acceptance and gateway share pool, require fresh positive quota and restrict to chat', async t => {
  const f = fixture(t);
  f.overrides = { windows: quota, paidFallbackDisabled: true };
  assert.equal((await f.run('direct-add', 'alpha')).code, 0);
  for (const operation of ['new', 'continue']) {
    assert.equal((await f.run('accept', 'alpha', 'gemini.chat', operation, '--record', 'fixture')).code, 0);
  }
  assert.equal((await f.run('accept', 'alpha', 'gemini.image', 'generate', '--record', 'fixture')).code, 1);
  assert.equal((await f.run('enable', 'alpha')).code, 0);
  const account = accountReader(f.home, definitions)().accounts[0];
  assert.equal(account.transport, 'gemini-webapi');
  assert.equal(account.browser, undefined);
  const evidence = await f.directProvider.probe();
  assert.deepEqual(assess(account, evidence).supportedOperations, { 'gemini.chat': ['new', 'continue'] });
  assert.equal(assess(account, { ...evidence, authenticated: false }).quotaState, 'unknown');
  assert.equal(assess(account, { ...evidence, windows: [] }).quotaState, 'unknown');
  assert.equal(assess(account, { ...evidence, paidFallbackDisabled: null }).quotaState, 'available');
  assert.deepEqual(assess(account, { ...evidence, paidFallbackDisabled: null }).supportedOperations, {});
  const access = createAccess(f.home, { probe() { throw new Error('browser'); } }, definitions, {
    loadDirect: async () => f.directProvider,
  });
  try {
    const input = { operation: 'new', prompt: 'fixture', requestId: 'request-1' };
    assert.deepEqual(await access.prepare('gemini.chat', input), { accountId: 'alpha' });
    const first = await access.tools.find(tool => tool.name === 'gemini.chat').execute(input, { accountId: 'alpha', taskId: 'task-1' });
    assert.equal(first.text, 'fixture');
    f.overrides = { windows: [], paidFallbackDisabled: null };
    await assert.rejects(access.prepare('gemini.chat', { ...input, requestId: 'request-2' }), /quota evidence/);
    assert.equal(f.submissions, 1);
  } finally { await access.close(); }
  assert.equal((await f.run('revoke', 'alpha', 'gemini.chat', 'new')).code, 0);
  assert.equal((await f.run('disable', 'alpha')).code, 0);
});

test('two direct accounts share new work by remaining quota and fall over when one is empty', async t => {
  const f = fixture(t);
  const identities = { alpha: identity, beta: 'b'.repeat(64) };
  const left = { alpha: [50, 50], beta: [50, 50] };
  let release;
  let started;
  const gate = new Promise(resolve => { release = resolve; });
  const sending = new Promise(resolve => { started = resolve; });
  const base = f.directProvider.probe;
  f.directProvider.probe = async account => ({ ...await base(), identity: identities[account?.id ?? 'alpha'],
    paidFallbackDisabled: true,
    windows: ['5h', 'week'].map((kind, i) => ({ kind, remainingPercent: left[account?.id ?? 'alpha'][i] })) });
  f.directProvider.execute = async (account, name, input, options) => {
    options.beforePrepare();
    options.beforeSend();
    started();
    await gate;
    return { text: 'fixture', model: 'Auto', externalConversationId: 'remote-' + account.id, turnId: 'turn-1' };
  };
  for (const id of ['alpha', 'beta']) {
    assert.equal((await f.run('direct-add', id)).code, 0);
    assert.equal((await f.run('accept', id, 'gemini.chat', 'new', '--record', 'fixture')).code, 0);
    assert.equal((await f.run('enable', id)).code, 0);
  }
  const access = createAccess(f.home, { probe() { throw new Error('browser'); } }, definitions, {
    loadDirect: async () => f.directProvider,
  });
  let count = 0;
  const input = () => ({ operation: 'new', prompt: 'fixture', requestId: 'multi-' + ++count });
  const chosen = async () => (await access.prepare('gemini.chat', input())).accountId;
  try {
    assert.equal(await chosen(), 'alpha');
    left.beta = [90, 60];
    assert.equal(await chosen(), 'beta');
    left.beta = [90, 40];
    assert.equal(await chosen(), 'alpha');
    left.alpha = [0, 80];
    assert.equal(await chosen(), 'beta');
    left.alpha = [80, 80];
    const running = access.tools.find(tool => tool.name === 'gemini.chat')
      .execute(input(), { accountId: 'alpha', taskId: 'task-busy' });
    await sending;
    // alpha has more left but is submitting, so the free account takes the next task.
    assert.equal(await chosen(), 'beta');
    release();
    await running;
    assert.equal(await chosen(), 'alpha');
  } finally { release(); await access.close(); }
});

// Two registered accounts whose quota, reply and refusal the test controls.
async function pair(t, extra = {}) {
  const f = fixture(t);
  const identities = { alpha: identity, beta: 'b'.repeat(64) };
  const left = { alpha: [50, 50], beta: [50, 50] };
  const resets = { alpha: [], beta: [] };
  const refuse = {};
  const base = f.directProvider.probe;
  f.directProvider.probe = async account => {
    const id = account?.id ?? 'alpha';
    const report = await base();
    return { ...report, capabilities: { ...report.capabilities, ...extra }, schedulePaidFallbackDisabled: true, identity: identities[id], paidFallbackDisabled: true,
      windows: ['5h', 'week'].map((kind, i) => ({ kind, remainingPercent: left[id][i],
        ...(resets[id][i] !== undefined && { resetAt: new Date(Date.now() + resets[id][i] * 60_000).toISOString() }) })) };
  };
  f.directProvider.execute = async (account, name, input, options) => {
    options.beforePrepare();
    options.beforeSend();
    if (refuse[account.id]) throw Object.assign(new Error('private'), { code: refuse[account.id], remoteState: 'notStarted' });
    return { text: 'fixture', model: 'Auto', externalConversationId: 'remote-' + account.id, turnId: 'turn-1' };
  };
  for (const id of ['alpha', 'beta']) {
    assert.equal((await f.run('direct-add', id)).code, 0);
    assert.equal((await f.run('accept', id, 'gemini.chat', 'new', '--record', 'fixture')).code, 0);
    assert.equal((await f.run('enable', id)).code, 0);
  }
  const open = () => createAccess(f.home, { probe() { throw new Error('browser'); } }, definitions, {
    loadDirect: async () => f.directProvider,
  });
  let count = 0;
  const input = extra => ({ operation: 'new', prompt: 'fixture', requestId: 'pair-' + ++count, ...extra });
  return { home: f.home, run: f.run, left, resets, refuse, open, input,
    chosen: async (access, extra) => (await access.prepare('gemini.chat', input(extra))).accountId,
    send: (access, accountId) => access.tools.find(tool => tool.name === 'gemini.chat')
      .execute(input(), { accountId, taskId: 'task-' + count }) };
}

test('quota about to reset is spent first and a nearly empty account is used last', async t => {
  const f = await pair(t);
  const access = f.open();
  try {
    f.left.alpha = [90, 90];
    f.left.beta = [30, 60];
    assert.equal(await f.chosen(access), 'alpha');
    f.resets.beta = [45];
    assert.equal(await f.chosen(access), 'beta');
    // Both qualify: the earlier reset goes first.
    f.resets.alpha = [30];
    assert.equal(await f.chosen(access), 'alpha');
    f.left.alpha = [90, 4];
    assert.equal(await f.chosen(access), 'beta');
    f.left.beta = [30, 4];
    f.left.alpha = [3, 90];
    // Both nearly empty: neither is refused.
    assert.ok(['alpha', 'beta'].includes(await f.chosen(access)));
  } finally { await access.close(); }
});

test('a tool refused for the day moves new work to the other account until it expires', async t => {
  const f = await pair(t);
  let access = f.open();
  try {
    assert.equal(await f.chosen(access), 'alpha');
    f.refuse.alpha = 'QUOTA_EXHAUSTED';
    await assert.rejects(f.send(access, 'alpha'), /did not start/);
    delete f.refuse.alpha;
    assert.equal(await f.chosen(access), 'beta');
    // Naming the account is an explicit retry.
    assert.equal(await f.chosen(access, { accountId: 'alpha' }), 'alpha');
    await access.close();
    access = f.open();
    assert.equal(await f.chosen(access), 'beta');
    f.refuse.beta = 'QUOTA_EXHAUSTED';
    await assert.rejects(f.send(access, 'beta'), /did not start/);
    await assert.rejects(f.chosen(access), /TOOL_LIMIT/);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60_000 + 60_000 });
    assert.equal(await f.chosen(access), 'alpha');
  } finally { await access.close(); }
});

test('an account without Google Tasks is refused for new schedules until reset or expiry', async t => {
  const f = await pair(t, { 'gemini.schedule': ['create'] });
  for (const id of ['alpha', 'beta']) {
    assert.equal((await f.run('accept', id, 'gemini.schedule', 'create', '--record', 'fixture')).code, 0);
  }
  const mark = id => {
    const history = conversations(f.home);
    history.limit(id, 'google-tasks', Date.now() + 24 * 60 * 60_000);
    history.close();
  };
  const access = f.open();
  // The schedule guard reads the service's tool switches.
  createStore(path.join(f.home, 'tasks.sqlite'), access.tools).close();
  const chosen = async accountId => (await access.prepare('gemini.schedule', { operation: 'create', accountId, requestId: 's',
    kind: 'chat', prompt: 'p', timing: { timeZone: 'Asia/Shanghai', mode: 'once', runAt: '2099-01-01T09:00:00+08:00' } })).accountId;
  try {
    assert.equal(await chosen('alpha'), 'alpha');
    mark('alpha');
    await assert.rejects(chosen('alpha'), /TASKS_NOT_CONNECTED: 账号 alpha .*现在可改用账号：beta/);
    assert.equal(await chosen('beta'), 'beta');
    // Other tools are unaffected.
    assert.equal(await f.chosen(access), 'alpha');
    // The reset works while the service holds its records open.
    assert.equal((await f.run('tasks-reset', 'alpha')).code, 0);
    assert.equal(await chosen('alpha'), 'alpha');
    assert.equal((await f.run('tasks-reset', 'gamma')).code, 1);
    mark('alpha');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60_000 + 60_000 });
    assert.equal(await chosen('alpha'), 'alpha');
  } finally { await access.close(); }
});

test('first interactive login registers while online without tests or separate grants', async t => {
  const f = fixture(t);
  const read = accountReader(f.home, definitions);
  const lines = [];
  const ready = ['gemini', 'flow', 'flowmusic', 'aimode'];
  const login = () => finishLogin(f.home, 'alpha', ready, f.directProvider, line => lines.push(line));
  const access = createAccess(f.home, {}, definitions, { loadDirect: async () => f.directProvider });
  try {
    assert.equal((await access.availableTools()).length, 0);
    await login();
    assert.equal(f.submissions, 0);
    assert.equal(read().accounts[0].enabled, true);
    assert.deepEqual(assess(read().accounts[0], await f.directProvider.probe()).supportedOperations, {});
    assert.ok(lines.some(row => row.includes('未确认额外扣费')));
    assert.equal((await f.run('flow-status')).data.flow[0].id, 'alpha');
    assert.equal((await f.run('aistudio-status')).data.aistudio.length, 0);
    f.overrides = { windows: quota, paidFallbackDisabled: true };
    await login();
    assert.deepEqual(await access.prepare('gemini.chat', { requestId: 'first', prompt: 'hello', operation: 'new' }),
      { accountId: 'alpha' });
    assert.equal(f.submissions, 0);
    assert.ok(lines.some(row => row.includes('gemini.chat') && row.includes('gemini.search')));
    const result = await access.tools.find(tool => tool.name === 'gemini.chat').execute(
      { requestId: 'first', prompt: 'hello', operation: 'new' }, { accountId: 'alpha', taskId: 'first-task' });
    assert.equal(result.text, 'fixture');
    assert.equal(f.submissions, 1);
    await f.run('flow-off');
    await login();
    assert.deepEqual((await f.run('flow-status')).data.flow, []);
    assert.deepEqual(onboarding(f.home, { listTools: () => [{ pool: 'flow' }] }).catalog(), []);
    await f.run('revoke', 'alpha', 'gemini.chat', 'new');
    await login();
    assert.deepEqual(read().accounts[0].verified['gemini.chat'], ['continue']);
    assert.equal(f.submissions, 1);
  } finally { await access.close(); }
});

test('migration backs up original bytes once and preserves partial grants and disabled accounts', async t => {
  const f = fixture(t);
  f.overrides = { windows: quota, paidFallbackDisabled: true };
  await f.run('direct-add', 'alpha');
  await f.run('accept', 'alpha', 'gemini.chat', 'new', '--record', 'test');
  await f.run('enable', 'alpha');
  f.overrides = { identity: 'b'.repeat(64) };
  await f.run('direct-add', 'beta');
  const original = fs.readFileSync(path.join(f.home, 'accounts.json'));
  for (const expected of [1, 0]) assert.equal(await manageAccounts(f.home, { action: 'migrate' }), expected);
  const backups = fs.readdirSync(f.home).filter(s => s.startsWith('accounts.before-login-'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.home, backups[0])), original);
  const [first, second] = accountReader(f.home, definitions)().accounts;
  assert.deepEqual(first.verified, { 'gemini.chat': ['new'] });
  assert.equal(first.acceptance['gemini.chat.new'].record, 'test');
  assert.equal(second.enabled, false);
});

test('login tool rejects credentials and shell syntax. Only an explicit call can launch', async t => {
  const f = fixture(t);
  const opened = [];
  const open = async (_, id) => opened.push(id);
  const tool = loginTool(f.home, { open });
  for (const input of [{ password: 'dummy' }, { accountId: 'x & echo' }, { accountId: 'CON' }]) {
    assert.equal((await tool.call(input)).isError, true);
  }
  const rehearsal = await loginTool(f.home, { open, rehearse: true }).call({});
  assert.match(rehearsal.content[0].text, /演练模式.*personal/);
  assert.deepEqual(opened, []);
});

test('login uses a global command, and exposes only a masked local email hint to MCP', async t => {
  const f = fixture(t);
  await f.run('direct-add', 'sample');
  assert.equal(loginMessage('sample', f.home), '还没登录 Google：跟我说「登录」，或在本机运行 gmax login');
  f.overrides = { identity: 'b'.repeat(64) };
  await f.run('direct-add', 'second');
  assert.equal(loginMessage('sample', f.home), '还没登录 Google：跟我说「登录」，或在本机运行 gmax login sample');
  const profile = path.join(f.home, 'direct', 'browser-profiles', 'sample', 'data', 'Default');
  fs.mkdirSync(profile, { recursive: true });
  const file = path.join(profile, 'Preferences');
  fs.writeFileSync(file, JSON.stringify({ account_info: [{ email: 'example@example.invalid' }] }));
  const opened = [];
  const tool = loginTool(f.home, { open: async (_, id) => opened.push(id) });
  const result = await tool.call({ accountId: 'sample' });
  assert.deepEqual(opened, ['sample']);
  assert.match(result.content[0].text, /e\*\*\*@e\*\*\*.*本机叫 sample.*自动检查/);
  assert.doesNotMatch(JSON.stringify(result), /example/);
  fs.writeFileSync(file, JSON.stringify({ account_info: [{}, {}] }));
  assert.doesNotMatch(JSON.stringify(await tool.call({ accountId: 'sample' })), /@/);
});
