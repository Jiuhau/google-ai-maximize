import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runAccountsCli } from '../src/accounts-cli.js';
import { accountReader } from '../src/gemini/access/accounts.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gam-onboard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const filename = path.join(home, 'accounts.json');
  let opened = 0, closed = 0;
  let identity = 'a'.repeat(64);
  let billingState = 'disabled';
  let inspectOverride;
  let approved = true;
  let visible = { 'gemini.search': ['search'], 'gemini.agent': ['start', 'status'] };
  const open = async () => {
    opened++;
    return { close: async () => { closed++; } };
  };
  const inspect = async () => inspectOverride ? inspectOverride() : ({
    identity, billingState, app: {}, model: 'Auto', checkedAt: Date.now(),
    windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 50 })),
  });
  async function run(...args) {
    let output, error;
    const code = await runAccountsCli(args, { home, open, inspect, probeModes: async () => visible, confirm: async () => approved,
      stdout: value => { output = value; }, stderr: value => { error = value; } });
    return { code, output: output && JSON.parse(output), error, raw: output ?? error };
  }
  return { home, filename, run, get counts() { return [opened, closed]; },
    set identity(value) { identity = value; }, set billing(value) { billingState = value; },
    set approved(value) { approved = value; }, set visible(value) { visible = value; },
    set override(value) { inspectOverride = value; },
    read: () => JSON.parse(fs.readFileSync(filename, 'utf8')),
    write: data => fs.writeFileSync(filename, JSON.stringify(data)),
  };
}

test('add binds digest, defaults disabled and unverified; controls and list stay offline', async t => {
  const f = fixture(t);
  assert.deepEqual((await f.run('list')).output, []);
  const first = await f.run('add', 'alpha', '--browser', 'private-label', '--profile', '0');
  assert.equal(first.code, 0, first.error);
  assert.equal(first.output.available, false);
  assert.equal(first.output.runtimeAvailability, 'unavailable');
  assert.equal(first.output.paidFallbackState, 'disabled');
  assert.equal(first.output.windows.length, 2);
  assert.ok(first.output.windows.every(w => w.usedPercent === 50 && w.remainingPercent === 50));
  assert.doesNotMatch(first.raw, /private-label|a{64}/);
  assert.deepEqual(f.read().accounts[0], {
    id: 'alpha', browser: 'private-label', profile: '0', identity: 'a'.repeat(64), enabled: false, verified: {}, acceptance: {},
  });
  assert.equal(accountReader(f.home, [])().accounts.length, 1);
  f.identity = 'b'.repeat(64);
  assert.equal((await f.run('add', 'beta', '--browser', 'other')).code, 0);
  assert.equal((await f.run('enable', 'alpha')).code, 0);
  assert.equal((await f.run('disable', 'alpha')).code, 0);
  assert.equal((await f.run('prioritize', 'beta')).code, 0);
  assert.deepEqual((await f.run('list')).output.map(a => a.id), ['beta', 'alpha']);
  assert.deepEqual(f.counts, [2, 2]);
});

test('check reports quota and blocks mismatched identity or billing, preserving unknown fields and verified', async t => {
  const f = fixture(t);
  await f.run('add', 'alpha', '--browser', 'private-label');
  const data = f.read();
  data.extension = { future: true };
  data.accounts[0].future = 7;
  data.accounts[0].verified = { 'gemini.chat': ['new'] };
  f.write(data);
  await f.run('enable', 'alpha');
  assert.deepEqual(f.read(), { ...data, accounts: [{ ...data.accounts[0], enabled: true }] });
  const eligible = (await f.run('check', 'alpha')).output;
  assert.equal(eligible.available, false);
  assert.equal(eligible.runtimeAvailability, 'unavailable');
  f.billing = 'unknown';
  const unknown = (await f.run('check', 'alpha')).output;
  assert.match(unknown.reason, /Paid fallback/);
  assert.equal(unknown.paidFallbackState, 'unknown');
  assert.equal(unknown.available, false);
  f.identity = 'b'.repeat(64);
  assert.match((await f.run('check', 'alpha')).error, /identity mismatch/);
  assert.deepEqual(f.counts, [4, 4]);
});

test('disabled account diagnosis still reports known or unknown paid fallback', async t => {
  const f = fixture(t);
  f.billing = 'unknown';
  const added = (await f.run('add', 'alpha', '--browser', 'private-label')).output;
  assert.equal(added.enabled, false);
  assert.equal(added.paidFallbackState, 'unknown');
  assert.equal(added.available, false);
  assert.match(added.reason, /Paid fallback/);
  f.billing = 'enabled';
  const checked = (await f.run('check', 'alpha')).output;
  assert.equal(checked.enabled, false);
  assert.equal(checked.paidFallbackState, 'enabled');
  assert.equal(checked.runtimeAvailability, 'unavailable');
});

test('duplicate aliases, targets, identities and permission denial fail without writes', async t => {
  const f = fixture(t);
  await f.run('add', 'alpha', '--browser', 'first');
  const before = fs.readFileSync(f.filename);
  assert.equal((await f.run('add', 'alpha', '--browser', 'second')).code, 1);
  assert.equal((await f.run('add', 'beta', '--browser', 'first')).code, 1);
  assert.equal((await f.run('add', 'beta', '--browser', 'second')).code, 1);
  f.override = () => { throw new BrowserPermissionError('session', 'start'); };
  assert.match((await f.run('check', 'alpha')).error, /permission_denied/);
  assert.deepEqual(fs.readFileSync(f.filename), before);
  assert.deepEqual(f.counts, [3, 3]);
});

test('rejects concurrent service lock and changed snapshot', async t => {
  const f = fixture(t);
  await f.run('add', 'alpha', '--browser', 'first');
  const lock = new DatabaseSync(path.join(f.home, 'instance-lock.sqlite'));
  lock.exec('BEGIN EXCLUSIVE');
  try {
    assert.match((await f.run('enable', 'alpha')).error, /busy/);
  } finally { lock.close(); }
  f.override = () => {
    f.write({ ...f.read(), changed: true });
    return { identity: 'b'.repeat(64), checkedAt: Date.now() };
  };
  assert.match((await f.run('add', 'beta', '--browser', 'second')).error, /concurrently/);
  assert.equal(f.read().changed, true);
  assert.equal(f.read().accounts.length, 1);
});

test('rejects invalid config and hides unexpected errors', async t => {
  const f = fixture(t);
  f.write({ accounts: [null] });
  assert.match((await f.run('list')).error, /Invalid account configuration/);
  f.write({ accounts: [] });
  f.override = () => { throw new Error('private@example.test private-label'); };
  const result = await f.run('add', 'alpha', '--browser', 'private-label');
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.raw, /private/);
  assert.deepEqual(f.read().accounts, []);
});

test('local acceptance requires explicit confirmation, implemented and eligible operation; revoke takes effect', async t => {
  const f = fixture(t);
  await f.run('add', 'alpha', '--browser', 'first');
  const args = ['accept', 'alpha', 'gemini.search', 'search', '--record', 'review-1'];
  f.approved = false;
  assert.match((await f.run(...args)).error, /cancelled/);
  f.approved = true;
  assert.equal((await f.run('accept', 'alpha', 'gemini.agent', 'start', '--record', 'review-2')).code, 1);
  f.billing = 'unknown';
  assert.equal((await f.run(...args)).code, 1);
  f.billing = 'disabled';
  f.visible = {};
  assert.equal((await f.run(...args)).code, 1);
  f.visible = { 'gemini.search': ['search'] };
  assert.equal((await f.run(...args)).code, 0);
  const definitions = (await import('../src/gemini/contracts.js')).definitions;
  const read = accountReader(f.home, definitions);
  assert.deepEqual(read().accounts[0].verified, { 'gemini.search': ['search'] });
  await f.run('enable', 'alpha');
  const checked = (await f.run('check', 'alpha')).output;
  assert.equal(checked.available, true);
  assert.equal(checked.operations.find(o => o.name === 'gemini.search').acceptance, 'user-registered');
  const data = f.read();
  data.accounts[0].verified['gemini.chat'] = ['new'];
  f.write(data);
  assert.equal(read().accounts[0].verified['gemini.chat'], undefined);
  f.identity = 'b'.repeat(64);
  assert.equal((await f.run(...args)).code, 1);
  assert.equal((await f.run('revoke', 'alpha', 'gemini.search', 'search')).code, 0);
  assert.deepEqual(read().accounts[0].verified, {});
});
