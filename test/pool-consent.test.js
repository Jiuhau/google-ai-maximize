import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { clearExpiredConsent, consumeConsent, requiresConsent } from '../src/gemini/consent.js';

function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'gam-consent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  consumeMissing(home);
  return home;
}

function consumeMissing(home) {
  assert.throws(() => consumeConsent(home, 'a', 'gemini.agent',
    { operation: 'start', requestId: 'missing', goal: 'read public data' }), /consent required/);
}

// Synthetic approval rows exercise the consumption boundary without a real
// terminal or any production authorization. Hash constructed independently.
function seed(home, name, input, { accountId = 'a', alias = 'synthetic-alias', expired = false } = {}) {
  const sort = value => Array.isArray(value) ? value.map(sort)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
  const digest = createHash('sha256').update(JSON.stringify(sort({ accountId, name, input }))).digest('hex');
  const db = new DatabaseSync(path.join(home, 'consent.sqlite'));
  const now = Date.now();
  try {
    db.prepare('INSERT INTO consents (requestId,digest,alias,issuedAt,expiresAt) VALUES (?,?,?,?,?)')
      .run(input.requestId, digest, alias, now - 1000, expired ? now - 1 : now + 60000);
  } finally { db.close(); }
}

test('only designated operations require local consent', () => {
  for (const [name, operations] of Object.entries({
    research: ['confirmPlan'], agent: ['start', 'confirmAction', 'provideInput'],
    schedule: ['create', 'update', 'pause', 'resume', 'delete'],
  })) {
    for (const operation of operations) assert.equal(requiresConsent('gemini.' + name, { operation }), true);
  }
  assert.equal(requiresConsent('gemini.research', { operation: 'plan', startMode: 'auto' }), true);
  for (const [name, operation] of [['research', 'plan'], ['research', 'revisePlan'],
    ['research', 'cancel'], ['agent', 'get'], ['agent', 'cancel'], ['schedule', 'list'], ['chat', 'new']]) {
    assert.equal(requiresConsent('gemini.' + name, { operation }), false);
  }
});

test('strict version, account, request, tool, alias and fields; replay rejected', t => {
  const home = fixture(t);
  const name = 'gemini.research';
  const input = { operation: 'confirmPlan', requestId: 'r', researchId: 'research',
    planId: 'plan', expectedVersionId: 'v1' };
  seed(home, name, input);
  const call = { ...input, confirmationId: 'synthetic-alias' };
  for (const change of [{ expectedVersionId: 'v2' }, { researchId: 'other' },
    { planId: 'other' }, { accountId: 'b' }, { requestId: 'other' },
    { confirmationId: 'invented' }, { authorizationId: 'synthetic-alias' },
    { approved: true }, { externalId: 'remote' }]) {
    assert.throws(() => consumeConsent(home, 'a', name, { ...call, ...change }), /consent required/);
  }
  assert.throws(() => consumeConsent(home, 'b', name, call), /consent required/);
  assert.throws(() => consumeConsent(home, 'a', 'gemini.agent', call), /consent required/);
  assert.throws(() => consumeConsent(home, 'a', name, input), /consent required/);
  assert.equal(consumeConsent(home, 'a', name, call), true);
  assert.throws(() => consumeConsent(home, 'a', name, call), /consent required/);
});

test('nested object ordering normalizes, array order and ordinary content bind', t => {
  const home = fixture(t);
  const name = 'gemini.agent';
  const input = { operation: 'provideInput', requestId: 'r', agentId: 'agent',
    inputRequestId: 'step', value: { b: [1, 2], a: { y: false, x: 'ordinary' } } };
  seed(home, name, input);
  assert.throws(() => consumeConsent(home, 'a', name, { ...input, value: { ...input.value, b: [2, 1] } }), /consent required/);
  assert.throws(() => consumeConsent(home, 'a', name, { ...input, confirmationId: 'synthetic-alias' }), /consent required/);
  assert.equal(consumeConsent(home, 'a', name, { value: { a: { x: 'ordinary', y: false }, b: [1, 2] },
    inputRequestId: 'step', agentId: 'agent', requestId: 'r', operation: 'provideInput' }), true);
});

test('auto research rejects all source fields and requires its own authorization alias', t => {
  const home = fixture(t);
  const name = 'gemini.research';
  const input = { operation: 'plan', requestId: 'r', startMode: 'auto', topic: 'public research' };
  seed(home, name, input);
  const call = { ...input, authorizationId: 'synthetic-alias' };
  for (const extra of [{ sourceRefs: [] }, { inputRefs: [] }, { topic: 'other' }, { startMode: 'review' }]) {
    assert.throws(() => consumeConsent(home, 'a', name, { ...call, ...extra }), /consent required/);
  }
  assert.equal(consumeConsent(home, 'a', name, call), true);
});

test('expired approvals cannot be used and can be cleaned', t => {
  const home = fixture(t);
  const input = { operation: 'delete', requestId: 'expired', scheduleId: 'schedule', expectedVersionId: 'v1' };
  seed(home, 'gemini.schedule', input, { expired: true });
  assert.throws(() => consumeConsent(home, 'a', 'gemini.schedule', input), /consent required/);
  assert.equal(clearExpiredConsent(home), 1);
  assert.equal(clearExpiredConsent(home), 0);
});

test('CLI rejects caller-provided authorization', t => {
  const home = fixture(t);
  const input = { operation: 'confirmPlan', requestId: 'r', researchId: 'research',
    planId: 'plan', expectedVersionId: 'v1', confirmationId: 'synthetic-alias' };
  const result = spawnSync(process.execPath, ['src/consent-cli.js'], {
    input: JSON.stringify({ accountId: 'a', name: 'gemini.research', input }),
    env: { ...process.env, GAM_HOME: home }, encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.throws(() => consumeConsent(home, 'a', 'gemini.research', input), /consent required/);
});

test('redirected stdin cannot append an approval response', t => {
  const home = fixture(t);
  const result = spawnSync(process.execPath, ['src/consent-cli.js'], {
    input: JSON.stringify({ accountId: 'a', name: 'gemini.agent',
      input: { operation: 'start', requestId: 'r', goal: 'read public data' } }) + '\nAPPROVE invented\n',
    env: { ...process.env, GAM_HOME: home }, encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.throws(() => consumeConsent(home, 'a', 'gemini.agent',
    { operation: 'start', requestId: 'r', goal: 'read public data' }), /consent required/);
});
