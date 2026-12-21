import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { readPage } from '../src/gemini/browser/dom.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';

const identity = createHash('sha256').update('test@example.invalid').digest('hex');
const control = (email, visible = true) => ({
  ariaLabel: 'Google Account (' + email + ')',
  checkVisibility: () => visible,
  getClientRects: () => visible ? [{}] : [],
});

function fixture(accounts) {
  let attempts = 0;
  const page = {
    path: '/app',
    evaluate(expression) {
      const current = accounts(attempts++);
      return runInNewContext(expression, {
        crypto, TextEncoder,
        location: { origin: 'https://gemini.google.com', pathname: '/app' },
        document: { querySelectorAll: selector => selector.startsWith('a[href') ? current : [] },
      });
    },
  };
  return { page, attempts: () => attempts };
}

test('probe waits for visible account without relying on page timers', async () => {
  const stale = control('other@example.invalid', false);
  const valid = control('TEST@example.invalid');
  const { page, attempts } = fixture(n => n < 2 ? [stale] : [stale, valid]);
  const result = await readPage(page, () => ({ model: 'Auto' }), AbortSignal.timeout(5000),
    { identity, phase: 'probe', waitFor: 'editor' });
  assert.equal(result.model, 'Auto');
  assert.equal(result.identity, identity);
  assert.equal(attempts(), 3);
});

test('probe retries pending mode, but fails immediately on a different account', async () => {
  const { page, attempts } = fixture(n => [control(n ? 'other@example.invalid' : 'test@example.invalid')]);
  await assert.rejects(readPage(page, () => ({ error: 'pending' }), AbortSignal.timeout(5000),
    { identity, phase: 'probe' }), /identity mismatch/);
  assert.equal(attempts(), 2);
});

test('multiple visible account controls cannot satisfy identity', async () => {
  const { page } = fixture(() => [control('test@example.invalid'), control('other@example.invalid')]);
  await assert.rejects(readPage(page, () => ({ model: 'Auto' }), AbortSignal.timeout(100),
    { identity, phase: 'probe' }), /abort/i);
});

test('permission denial is not retried', async () => {
  let calls = 0;
  const page = { path: '/app', evaluate() {
    calls++;
    throw new BrowserPermissionError('probe', 'evaluate');
  } };
  await assert.rejects(readPage(page, () => ({ model: 'Auto' }), AbortSignal.timeout(5000),
    { identity, phase: 'probe' }), /permission_denied/);
  assert.equal(calls, 1);
});
