import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { billing, parseWindows, readUsage } from '../src/gemini/browser/usage.js';
import { BrowserPermissionError, route } from '../src/gemini/browser/session.js';
import { browserProvider, eligibility } from '../src/gemini/provider.js';
import { createGemini } from '../src/gemini/index.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const identity = createHash('sha256').update('test@example.invalid').digest('hex');
const account = { id: 'a', identity, enabled: true, browser: 'test', verified: { 'gemini.chat': ['new', 'continue'] } };
const windows = [{ kind: '5h', remainingPercent: 75 }, { kind: 'week', remainingPercent: 99 }];
const sample = () => ({ identity, windows, model: 'Auto', billingState: 'disabled', checkedAt: Date.now() });
const input = { operation: 'new', requestId: 'first', prompt: 'example' };

test('extract used percent by label; handle midnight and New Year', () => {
  const now = new Date(2026, 11, 31, 23, 30).valueOf();
  const short = '当前用量\ninfo\n已使用 1.5%\n重置时间：00:45';
  const week = '每周限额\n重置时间：1月2日12:00\n已使用 100%';
  assert.deepEqual(parseWindows([week, short], now), [
    { kind: '5h', remainingPercent: 98.5, resetAt: new Date(2027, 0, 1, 0, 45).toISOString() },
    { kind: 'week', remainingPercent: 0, resetAt: new Date(2027, 0, 2, 12).toISOString() },
  ]);
  for (const invalid of ['已使用 101%', '剩余 10%', '已使用 -2%', '已使用 1%\n已使用 3%']) {
    assert.throws(() => parseWindows([short.replace('已使用 1.5%', invalid), week], now));
  }
  assert.throws(() => parseWindows([short, short], now));
  assert.throws(() => parseWindows([short.replace('00:45', '06:00'), week], now));
});

test('unknown, absent or contradictory billing signals never grant access', () => {
  const empty = { extra: [], recharge: [] };
  assert.equal(billing(empty), 'unknown');
  assert.equal(billing({ ...empty, zero: true }), 'unknown');
  assert.equal(billing({ ...empty, extra: ['false'] }), 'disabled');
  assert.equal(billing({ ...empty, extra: ['false'], conflict: true }), 'enabled');
  assert.equal(billing({ ...empty, zero: true, recharge: ['false'] }), 'zero-no-recharge');
  assert.equal(billing({ ...empty, extra: ['true'] }), 'enabled');
  for (const state of ['unknown', 'enabled']) {
    const { report } = eligibility({ ...sample(), billingState: state });
    assert.equal(report.paidFallbackDisabled, state === 'unknown' ? null : false);
    assert.deepEqual(report.windows, windows);
    assert.deepEqual(report.capabilities, {});
    assert.equal(report.expiresAt, report.checkedAt + 15000);
  }
  for (const values of [[], [windows[0]], [windows[0], { ...windows[1], remainingPercent: 0 }]]) {
    assert.deepEqual(eligibility({ ...sample(), windows: values }).report.capabilities, {});
  }
  assert.throws(() => eligibility({ ...sample(), checkedAt: Date.now() - 16000 }));
});

test('an inactive usage switch cannot authorize chat, even when it appears unchecked', async () => {
  const visible = props => ({ checkVisibility: () => true, getClientRects: () => [{}], ...props });
  const rows = ['当前用量\n已使用 25%', '每周限额\n已使用 1%'].map(innerText => visible({ innerText }));
  const panel = visible({
    innerText: '额外用量',
    querySelectorAll(selector) {
      if (selector === 'li') return rows;
      if (selector === 'li button') return [visible({
        ariaLabel: '有关用量限额的信息', closest: () => rows[0], click() {},
      })];
      if (selector.startsWith('[role=switch]')) return [visible({
        ariaLabel: '额外用量', ariaChecked: 'false', matches: s => s === ':disabled', closest: () => null,
      })];
      return [];
    },
  });
  let opened = false;
  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith('a[href')) return [visible({ ariaLabel: 'Google Account (test@example.invalid)' })];
      if (selector.startsWith('declared-route-island-page')) return [panel];
      if (opened && selector.startsWith('[role=dialog]')) return [visible({ innerText: '当前用量 5 小时内的用量' })];
      return [];
    },
  };
  const location = { origin: 'https://gemini.google.com', pathname: '/usage' };
  const page = {
    path: location.pathname,
    async evaluate(expression) {
      const result = await runInNewContext(expression, { document, location, crypto, TextEncoder });
      opened = true;
      return result;
    },
  };
  const result = await readUsage(page, undefined, identity);
  assert.deepEqual(result.windows, windows);
  assert.equal(result.billingState, 'unknown');
  assert.equal(eligibility(result).report.paidFallbackDisabled, null);
});

test('only Gemini paths and digit-only profiles', () => {
  assert.equal(route({ ...account, profile: '0' }, 'app', 'abc'), '/u/0/app/abc');
  for (const profile of [0, '', '1/../a', '-1']) assert.throws(() => route({ ...account, profile }, 'usage'));
  for (const id of ['..', '../', 'x?q', '%2f', '//example.invalid']) assert.throws(() => route(account, 'app', id));
  assert.throws(() => route(account, 'https://example.invalid'));
});

// Run the actual serialized page checks against a minimal in-memory page.
// The fixture has no BrowserSkill transport and cannot open a real browser.
function fixture(t, state = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-provider-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const events = [];
  const turns = [];
  const element = props => ({ checkVisibility: () => true, getClientRects: () => [{}], ...props });
  function page(path) {
    const location = { origin: 'https://gemini.google.com', pathname: path };
    const mode = element({ innerText: '自动' });
    const editor = element({ innerText: '', focus() {}, closest: () => area });
    const area = { querySelectorAll: () => [send], contains: x => x === editor };
    const action = { ariaLabel: 'Copy response', closest: () => null };
    const send = element({
      ariaLabel: '发送', closest: selector => selector.startsWith('input-area') ? area : null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 20, height: 20 }), contains: x => x === send,
      click() {
        events.push('click');
        const query = element({ innerText: editor.innerText, compareDocumentPosition: () => 4, querySelectorAll: () => [] });
        const response = element({
          closest: () => null, getAttribute: () => null,
          querySelectorAll: s => s === 'button' ? [action] : s === 'message-content .markdown'
            ? [element({ innerText: 'answer' })] : [],
        });
        turns.push({ query, response });
        location.pathname = '/app/remote';
        editor.innerText = '';
      },
    });
    const document = {
      querySelectorAll(selector) {
        if (selector.startsWith('a[href')) return [element({ ariaLabel: 'Google Account (' + (state.email ?? 'TEST@example.invalid') + ')' })];
        if (selector.startsWith('rich-textarea')) return [editor];
        if (selector.startsWith('button[data-test-id')) return [mode];
        if (selector === 'user-query') return turns.map(t => t.query);
        if (selector === 'model-response' || selector === 'model-response message-content') return turns.map(t => t.response);
        return [];
      },
      execCommand(command, _, prompt) { editor.innerText = prompt; return true; },
      elementFromPoint() { return state.covered ? null : send; },
    };
    return {
      path,
      async evaluate(expression, signal, beforeDispatch, phase) {
        signal.throwIfAborted();
        const denied = state.denied?.phase === phase && state.denied;
        if (denied && denied.action !== 'evaluate') throw new BrowserPermissionError(phase, denied.action);
        if (beforeDispatch) state.beforeDispatch?.();
        beforeDispatch?.();
        if (denied) throw new BrowserPermissionError(phase, denied.action);
        if (state.disconnect && expression.includes('"phase":"reply"')) throw new Error('sensitive detail');
        return runInNewContext(expression, { document, location, crypto, TextEncoder, Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
      },
    };
  }
  const makeProvider = () => browserProvider(async () => {
    events.push('open');
    return { page, async close() { events.push('close'); if (state.closeError) throw Error('private'); } };
  }, async () => ({ ...sample(), app: page('/app'), ...state.sample }), home);
  const provider = makeProvider();
  t.after(() => provider.close());
  return { provider, events, home, makeProvider,
    run: (data = input, extra = {}) => provider.execute(account, 'gemini.chat', data, { taskId: data.requestId, ...extra }),
  };
}

test('unknown still reports windows; execute refuses without an attempt', async t => {
  const f = fixture(t, { sample: { billingState: 'unknown' } });
  const report = await f.provider.probe(account);
  assert.equal(report.paidFallbackDisabled, null);
  assert.deepEqual(report.windows, windows);
  assert.deepEqual(report.capabilities, {});
  await assert.rejects(f.run(), { remoteState: 'notStarted' });
  assert.ok(!f.events.includes('click'));
});

test('reject unverified, cancelled and unsupported work before opening a browser', async t => {
  const f = fixture(t);
  for (const alternate of [{ title: 'x' }, { language: 'de' }, { requestId: '' }, { accountId: 'b' }]) {
    await assert.rejects(f.run({ ...input, ...alternate }), { remoteState: 'notStarted' });
  }
  await assert.rejects(f.provider.execute({ ...account, verified: {} }, 'gemini.chat', input), { remoteState: 'notStarted' });
  await assert.rejects(f.run(input, { signal: AbortSignal.abort() }), { remoteState: 'notStarted' });
  assert.deepEqual(f.events, []);
});

test('identity mismatch, covered button, mode mismatch and last-moment revocation do not send', async t => {
  const state = { email: 'other@example.invalid' };
  const f = fixture(t, state);
  await assert.rejects(f.run(), { remoteState: 'notStarted' });
  state.email = undefined;
  await assert.rejects(f.run({ ...input, model: 'Pro' }), { remoteState: 'notStarted' });
  await assert.rejects(f.run(input, { beforeSend() { throw Error('private'); } }), { remoteState: 'notStarted' });
  state.covered = true;
  await assert.rejects(f.run(), { remoteState: 'notStarted' });
  assert.ok(!f.events.includes('click'));
});

test('new and continue use one checked tab per call; cleanup failure cannot lose a confirmed reply', async t => {
  const f = fixture(t, { closeError: true });
  await f.provider.probe(account);
  const result = await f.run(input, { beforeSend() { f.events.push('check'); } });
  assert.equal(result.text, 'answer');
  assert.equal(result.externalConversationId, 'remote');
  assert.match(result.turnId, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(f.events, ['open', 'check', 'click', 'close']);
  const follow = { ...input, operation: 'continue', requestId: 'second', conversationId: 'local',
    externalConversationId: result.externalConversationId, expectedTurnId: result.turnId };
  const next = await f.run(follow);
  assert.notEqual(next.turnId, result.turnId);
  assert.equal(next.externalConversationId, result.externalConversationId);
  await assert.rejects(f.run({ ...follow, requestId: 'third' }), { remoteState: 'notStarted' });
  assert.equal(f.events.filter(e => e === 'click').length, 2);
});

test('persist observed remote ID before reply polling, redact errors, do not resubmit', async t => {
  const f = fixture(t, { disconnect: true });
  await assert.rejects(f.run(), { remoteState: 'unknown', retryable: false, message: /^Gemini submission state unknown/ });
  const dir = join(f.home, 'gemini-receipts');
  const path = readdirSync(dir).find(x => x.endsWith('.remote.json'));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, path))), { taskId: 'first', externalConversationId: 'remote' });
  await assert.rejects(f.run(), { remoteState: 'notStarted' });
  assert.equal(f.events.filter(e => e === 'click').length, 1);
});

for (const [phase, action, attempted, clicked, bound] of [
  ['compose', 'evaluate', false, false, false],
  ['submit', 'sync', false, false, false],
  ['submit', 'evaluate', true, false, false],
  ['conversation-path', 'observe', true, true, false],
  ['reply', 'evaluate', true, true, true],
]) {
  test(`permission denial preserves ${phase}/${action} and submission state`, async t => {
    const f = fixture(t, { denied: { phase, action } });
    await assert.rejects(f.run(), error => {
      assert.equal(error.code, 'permission_denied');
      assert.equal(error.phase, phase);
      assert.equal(error.action, action);
      assert.equal(error.statusCode, attempted ? 409 : 403);
      assert.equal(error.remoteState, attempted ? 'unknown' : 'notStarted');
      assert.ok(error.message.includes(`permission_denied during ${phase} (${action})`));
      if (attempted) assert.equal(error.retryable, false);
      return true;
    });
    const dir = join(f.home, 'gemini-receipts');
    const records = existsSync(dir) ? readdirSync(dir) : [];
    assert.equal(records.some(x => !x.endsWith('.remote.json')), attempted);
    assert.equal(records.some(x => x.endsWith('.remote.json')), bound);
    assert.equal(f.events.filter(e => e === 'click').length, Number(clicked));
    if (attempted) await assert.rejects(f.run(), { remoteState: 'notStarted' });
    assert.equal(f.events.filter(e => e === 'click').length, Number(clicked));
  });
}

test('gateway retains the original browser observation and revokes access before dispatch', async t => {
  const checkedAt = Date.now() - 4000;
  const state = { sample: { billingState: 'unknown', checkedAt } };
  const f = fixture(t, state);
  const configure = enabled => writeFileSync(join(f.home, 'accounts.json'),
    JSON.stringify({ accounts: [{ ...account, enabled }] }));
  configure(true);
  const gateway = createGemini(f.home, f.provider);
  try {
    const { accounts: [status] } = await gateway.describe();
    assert.equal(Date.parse(status.checkedAt), checkedAt);
    assert.equal(Date.parse(status.expiresAt), checkedAt + 15000);
    assert.deepEqual(status.windows, windows);
    assert.deepEqual(await gateway.availableTools(), []);
    state.sample = {};
    const { accountId } = await gateway.prepare('gemini.chat', input);
    const [tool] = await gateway.availableTools();
    state.beforeDispatch = () => configure(false);
    await assert.rejects(tool.execute(input, { taskId: 'revoked', accountId }), { remoteState: 'notStarted' });
    assert.equal(existsSync(join(f.home, 'gemini-receipts')), false);
    assert.ok(!f.events.includes('click'));
    configure(true);
    assert.deepEqual(await gateway.prepare('gemini.chat', input), { accountId });
  } finally {
    await gateway.close();
  }
});

test('a lost browser reply blocks the account across restart until offline release, without resending', async t => {
  const f = fixture(t, { disconnect: true });
  writeFileSync(join(f.home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  new DatabaseSync(join(f.home, 'instance-lock.sqlite')).close();
  const maintain = (...args) => JSON.parse(execFileSync(process.execPath,
    ['src/gemini/access/pending.js', ...args], {
      env: { ...process.env, GAM_HOME: f.home }, windowsHide: true, timeout: 5000, stdio: 'pipe',
    }));
  const open = provider => {
    const gateway = createGemini(f.home, provider);
    const store = createStore(join(f.home, 'tasks.sqlite'), gateway.tools);
    const tasks = createTasks(store, f.home, gateway);
    return { gateway, tasks, async close() {
      tasks.close();
      await gateway.close();
      store.close();
    } };
  };
  const first = open(f.provider);
  let task;
  try {
    task = await first.tasks.submit('gemini.chat', input);
    const deadline = Date.now() + 5000;
    while (['queued', 'running'].includes(task.status) && Date.now() < deadline) {
      await delay(25);
      task = first.tasks.getTask(task.id);
    }
    assert.equal(task.status, 'failed');
    assert.equal(task.remoteState, 'unknown');
    assert.equal(task.retryable, false);
  } finally {
    await first.close();
  }
  const key = createHash('sha256').update(task.id).digest('hex');
  const receipt = suffix => readFileSync(join(f.home, 'gemini-receipts', key + suffix), 'utf8');
  const attempt = JSON.parse(receipt('.json'));
  assert.ok(Number.isFinite(Date.parse(attempt.attemptedAt)));
  assert.deepEqual(attempt, { taskId: task.id, attemptedAt: attempt.attemptedAt, externalConversationId: null, model: 'Auto' });
  const remote = receipt('.remote.json');
  assert.deepEqual(JSON.parse(remote), { taskId: task.id, externalConversationId: 'remote' });
  assert.deepEqual(maintain('list'), [{ accountId: account.id, taskId: task.id }]);
  const restarted = open(f.makeProvider());
  try {
    assert.deepEqual(await restarted.gateway.availableTools(), []);
    await assert.rejects(restarted.tasks.submit('gemini.chat', { ...input, requestId: 'another' }));
    assert.deepEqual(await restarted.tasks.submit('gemini.chat', input), task);
  } finally {
    await restarted.close();
  }
  assert.equal(maintain('release', account.id, task.id, '--confirm-reconciled').released, true);
  assert.deepEqual(maintain('list'), []);
  assert.equal(receipt('.remote.json'), remote);
  const released = open(f.makeProvider());
  try {
    assert.equal((await released.gateway.availableTools()).length, 1);
    assert.deepEqual(await released.tasks.submit('gemini.chat', input), task);
    assert.equal(f.events.filter(e => e === 'click').length, 1);
  } finally {
    await released.close();
  }
});
