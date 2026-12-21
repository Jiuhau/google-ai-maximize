import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { runProbeCli } from '../src/gemini/browser/probe.js';
import { inspectAccount } from '../src/gemini/provider.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';

const identity = createHash('sha256').update('synthetic quota fixture').digest('hex');
const selector = ['--browser', 'synthetic-private-selector', '--profile', '0'];

function fixture({ denied = 'evaluate', quotaFailure, modeMismatch = false, unexpected = false } = {}) {
  const calls = [];
  let closes = 0;
  const open = async () => ({
    async close() { closes++; },
    async page(path) {
      return { path, async evaluate(expression, signal, beforeDispatch, phase) {
        assert.equal(beforeDispatch, undefined);
        signal.throwIfAborted();
        if (path.endsWith('/usage')) {
          if (expression.includes('function usagePanel(')) {
            calls.push('quota');
            if (quotaFailure === 'denied') throw new BrowserPermissionError('read', 'evaluate');
            return { identity, rows: ['Current usage\n20% used', 'Weekly limit\n40% used'],
              extra: ['false'], recharge: [], now: Date.now() };
          }
          assert.ok(expression.includes('function usageExplanation('));
          assert.ok(expression.includes(identity));
          calls.push('explanation');
          return { identity: quotaFailure === 'identity' ? 'b'.repeat(64) : identity,
            fiveHours: quotaFailure !== 'unverified' };
        }
        assert.ok(path.endsWith('/app'));
        assert.equal(phase, 'probe');
        assert.ok(expression.includes(identity));
        calls.push('mode');
        if (modeMismatch) return { identity: 'b'.repeat(64), error: 'identity' };
        if (unexpected) throw new Error('synthetic-private@example.invalid');
        if (denied) throw new BrowserPermissionError('probe', denied);
        return { identity, model: 'Auto' };
      } };
    },
  });
  async function run(bind = false) {
    const out = [], err = [];
    const code = await runProbeCli([...selector, ...(bind ? ['--bind'] : [])], {
      open, stdout: value => out.push(value), stderr: value => err.push(value),
    });
    return { code, out, err };
  }
  return { run, open, calls, get closes() { return closes; } };
}

test('non-binding probe reports only the already verified quota when mode permission is denied', async () => {
  await Promise.all(['observe', 'sync', 'evaluate'].map(async action => {
    const f = fixture({ denied: action });
    const { code, out, err } = await f.run();
    assert.equal(code, 1);
    assert.equal(out.length, 1);
    const result = JSON.parse(out[0]);
    assert.deepEqual(result.windows, [
      { kind: '5h', remainingPercent: 80 }, { kind: 'week', remainingPercent: 60 },
    ]);
    assert.equal(result.model, null);
    assert.equal(result.diagnosticOnly, true);
    assert.equal(result.modeError, 'BrowserSkill permission_denied during probe (' + action + ').');
    assert.deepEqual(err, [result.modeError]);
    assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
    assert.doesNotMatch(out[0], /synthetic-private|identity|accountId|capabilities|verified|[a-f0-9]{64}/);
    assert.deepEqual(f.calls, ['quota', 'explanation', 'mode']);
    assert.equal(f.closes, 1);
  }));
});

test('binding and strict service inspection reject mode permission denial entirely', async () => {
  const binding = fixture();
  const strict = fixture();
  await Promise.all([
    (async () => {
      const result = await binding.run(true);
      assert.equal(result.code, 1);
      assert.deepEqual(result.out, []);
      assert.match(result.err[0], /permission_denied/);
      assert.equal(binding.closes, 1);
    })(),
    (async () => {
      const session = await strict.open();
      try {
        await assert.rejects(inspectAccount({ browser: 'fixture', profile: '0', identity },
          session, AbortSignal.timeout(10000)), BrowserPermissionError);
      } finally { await session.close(); }
      assert.deepEqual(strict.calls, ['quota', 'explanation', 'mode']);
    })(),
  ]);
});

test('untrusted quota, identity mismatch and other mode failures never emit window numbers', async () => {
  await Promise.all([
    { quotaFailure: 'denied' }, { quotaFailure: 'identity' }, { quotaFailure: 'unverified' },
    { modeMismatch: true }, { unexpected: true },
  ].map(async options => {
    const f = fixture(options);
    const result = await f.run();
    assert.equal(result.code, 1);
    assert.deepEqual(result.out, []);
    assert.doesNotMatch(result.err.join(' '), /synthetic-private|[a-f0-9]{64}/);
    assert.equal(f.calls.includes('mode'), !options.quotaFailure);
    assert.equal(f.closes, 1);
  }));
});

test('successful probe retains normal output and only a successful bind includes identity', async () => {
  await Promise.all([false, true].map(async bind => {
    const f = fixture({ denied: false });
    const result = await f.run(bind);
    assert.equal(result.code, 0);
    const report = JSON.parse(result.out[0]);
    assert.equal(report.model, 'Auto');
    assert.equal(report.identity, bind ? identity : undefined);
    assert.equal(report.diagnosticOnly, undefined);
    assert.equal(f.closes, 1);
  }));
});
