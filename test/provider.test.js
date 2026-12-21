import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { billing, parseWindows } from '../src/gemini/browser/usage.js';
import { route } from '../src/gemini/browser/session.js';
import { browserProvider, eligibility } from '../src/gemini/provider.js';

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

test('only Gemini paths and digit-only profiles', () => {
  assert.equal(route({ ...account, profile: '0' }, 'app', 'abc'), '/u/0/app/abc');
  for (const profile of [0, '', '1/../a', '-1']) assert.throws(() => route({ ...account, profile }, 'usage'));
  for (const id of ['..', '../', 'x?q', '%2f', '//example.invalid']) assert.throws(() => route(account, 'app', id));
  assert.throws(() => route(account, 'https://example.invalid'));
});

// Run the actual serialized page checks against a minimal in-memory page.
// The fixture has no BrowserSkill transport and cannot open a real browser.
function fixture(t, state = {}) {
  const home = mkdtempSync(join(process.cwd(), 'provider-'));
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
      async evaluate(expression, signal, beforeDispatch) {
        signal.throwIfAborted();
        beforeDispatch?.();
        if (state.disconnect && expression.includes('"phase":"reply"')) throw new Error('sensitive detail');
        return runInNewContext(expression, { document, location, crypto, TextEncoder, Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
      },
    };
  }
  const provider = browserProvider(async () => {
    events.push('open');
    return { page, async close() { events.push('close'); if (state.closeError) throw Error('private'); } };
  }, async () => ({ ...sample(), app: page('/app'), ...state.sample }), home);
  t.after(() => provider.close());
  return { provider, events, home,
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
