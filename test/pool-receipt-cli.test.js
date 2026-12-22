import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runReconcileCli } from '../src/reconcile-cli.js';
import { createReceipt } from '../src/gemini/browser/receipt.js';
import { browserProvider } from '../src/gemini/provider.js';
import { recoverChatReply } from '../src/gemini/browser/chat.js';
import { BrowserPermissionError } from '../src/gemini/browser/session.js';

const taskId = 'fixture-task';
const account = {
  id: 'fixture-account', browser: 'fixture-browser', enabled: true,
  identity: 'a'.repeat(64), verified: { 'gemini.chat': ['new', 'continue'] },
};
const remote = 'fixture-remote';
const previousTurn = 'sha256:' + 'b'.repeat(64);
const result = {
  externalConversationId: remote, turnId: 'sha256:' + 'c'.repeat(64),
  text: 'private fixture result', model: 'Auto',
};

function fixture(t, { follow = false, inputModel, receiptModel = 'Auto', bound = true, send = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gam-reconcile-fixture-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const filename = name => join(home, name);
  writeFileSync(filename('accounts.json'), JSON.stringify({ accounts: [account] }));
  new DatabaseSync(filename('instance-lock.sqlite')).close();
  const task = {
    id: taskId, accountId: account.id, requestId: 'request', tool: 'gemini.chat',
    status: 'failed', remoteState: 'unknown', createdAt: new Date(Date.now() - 1000).toISOString(),
    input: {
      operation: follow ? 'continue' : 'new', requestId: 'request', prompt: 'original question',
      model: inputModel, ...(follow && { conversationId: 'local-conversation', expectedTurnId: previousTurn }),
    },
  };
  const tasks = new DatabaseSync(filename('tasks.sqlite'));
  tasks.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, data TEXT)');
  tasks.prepare('INSERT INTO tasks VALUES (?, ?)').run(taskId, JSON.stringify(task));
  tasks.close();
  const db = new DatabaseSync(filename('gemini.sqlite'));
  db.exec(`
    CREATE TABLE owners (accountId TEXT PRIMARY KEY, fingerprint TEXT);
    CREATE TABLE pending (accountId TEXT PRIMARY KEY, taskId TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, accountId TEXT, externalId TEXT, turnId TEXT);
    CREATE TABLE analyses (id TEXT PRIMARY KEY);
  `);
  db.prepare('INSERT INTO owners VALUES (?, ?)').run(account.id,
    createHash('sha256').update(account.identity).digest('hex'));
  db.prepare('INSERT INTO pending VALUES (?, ?)').run(account.id, taskId);
  if (follow) db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)')
    .run('local-conversation', account.id, remote, previousTurn);
  db.close();
  const receipt = createReceipt(home, taskId);
  if (!send) {
    receipt.begin(follow ? remote : undefined, receiptModel ?? undefined);
    if (bound && !follow) receipt.bind(remote);
  }
  const events = [];
  const output = [];
  const options = {
    home,
    stdout: text => output.push(text),
    stderr: text => output.push(text),
    async open(actual) {
      assert.equal(actual.id, account.id);
      events.push('open');
      return { async close() { events.push('close'); } };
    },
    async recover(session, actual, input, model, actualReceipt) {
      events.push('recover');
      assert.equal(actual.id, account.id);
      assert.equal(input.prompt, task.input.prompt);
      assert.equal(input.externalConversationId, follow ? remote : undefined);
      assert.equal(input.expectedTurnId, follow ? previousTurn : undefined);
      assert.equal(model, 'Auto');
      assert.equal(actualReceipt.externalConversationId, remote);
      const competing = new DatabaseSync(filename('instance-lock.sqlite'));
      try {
        assert.throws(() => competing.exec('BEGIN EXCLUSIVE'));
      } finally {
        competing.close();
      }
      return result;
    },
  };
  return { home, filename, events, output, options, receipt };
}

for (const follow of [false, true]) {
  test('reconcile original ' + (follow ? 'continuation' : 'new chat') + ' using recorded model', async t => {
    const f = fixture(t, { follow });
    const files = ['tasks.sqlite', 'gemini.sqlite', 'accounts.json'];
    const before = files.map(file => readFileSync(f.filename(file)));
    assert.equal(await runReconcileCli([taskId], f.options), 0);
    assert.deepEqual(f.events, ['open', 'recover', 'close']);
    assert.deepEqual(f.output, ['{"confirmed":true}']);
    assert.deepEqual(files.map(file => readFileSync(f.filename(file))), before);
    assert.equal(f.receipt.read().model, 'Auto');
  });
}

test('older receipt with explicit model remains readable', async t => {
  const f = fixture(t, { inputModel: 'Auto', receiptModel: null });
  // Simulate legacy receipts with no model property.
  assert.equal(typeof f.receipt.read().attemptedAt, 'string');
});

test('missing remote binding fails before opening any session', async t => {
  const f = fixture(t, { bound: false });
  assert.equal(await runReconcileCli([taskId], f.options), 1);
  assert.match(f.output[0], /no remote conversation binding/);
  assert.deepEqual(f.events, []);
});

test('service lock refusal prevents any browser session', async t => {
  const f = fixture(t);
  const lock = new DatabaseSync(f.filename('instance-lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    assert.equal(await runReconcileCli([taskId], f.options), 1);
    assert.match(f.output[0], /Stop the service/);
    assert.deepEqual(f.events, []);
  } finally {
    lock.close();
  }
});

test('permission refusal terminates the attempt and closes the session', async t => {
  const f = fixture(t);
  f.options.recover = async () => {
    f.events.push('recover');
    throw new BrowserPermissionError('recover-reply', 'evaluate');
  };
  assert.equal(await runReconcileCli([taskId], f.options), 1);
  assert.match(f.output[0], /permission_denied/);
  assert.deepEqual(f.events, ['open', 'recover', 'close']);
});

test('mismatched pending account or previous turn fails before opening', async t => {
  const f = fixture(t, { follow: true });
  const db = new DatabaseSync(f.filename('gemini.sqlite'));
  db.exec("UPDATE conversations SET turnId = 'changed'");
  assert.equal(await runReconcileCli([taskId], f.options), 1);
  assert.match(f.output.at(-1), /Previous conversation/);
  db.exec("UPDATE pending SET accountId = 'changed'");
  assert.equal(await runReconcileCli([taskId], f.options), 1);
  assert.match(f.output.at(-1), /No matching unresolved/);
  db.close();
  assert.deepEqual(f.events, []);
});

test('older receipt without original model stops without opening', async t => {
  const f = fixture(t, { receiptModel: null });
  assert.equal(await runReconcileCli([taskId], f.options), 1);
  assert.match(f.output[0], /Original model is missing/);
  assert.deepEqual(f.events, []);
});
test('provider records actual model for unspecified input and real recovery reads only', async t => {
  const f = fixture(t, { send: true });
  let sending = true;
  const phases = [];
  const app = {
    path: '/app',
    async evaluate(_expression, _signal, beforeDispatch, phase) {
      phases.push(phase);
      if (phase === 'submit') beforeDispatch();
      const values = {
        compose: { count: 0 }, 'check-submit': { ready: true }, submit: { submitted: true },
        'conversation-path': { path: '/app/' + remote }, 'recover-reply': { before: 0 },
        reply: { text: result.text, turnId: result.turnId, model: result.model },
      };
      if (sending && phase === 'reply') throw new Error('fixture disconnect');
      return { identity: account.identity, ...values[phase] };
    },
  };
  const open = async () => ({
    async page() { return app; },
    async close() {},
  });
  const provider = browserProvider(open, async () => ({
    app, identity: account.identity, model: 'Auto', checkedAt: Date.now(), billingState: 'disabled',
    windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 70 })),
  }), f.home);
  t.after(() => provider.close());
  await assert.rejects(provider.execute(account, 'gemini.chat',
    { operation: 'new', requestId: 'request', prompt: 'original question' },
    { taskId, beforeSend: () => true }), { remoteState: 'unknown' });
  assert.equal(f.receipt.read().model, 'Auto');
  assert.deepEqual(phases, ['compose', 'check-submit', 'submit', 'conversation-path', 'reply']);
  sending = false;
  phases.length = 0;
  assert.equal(await runReconcileCli([taskId], { ...f.options, open, recover: recoverChatReply }), 0);
  assert.deepEqual(phases, ['recover-reply', 'reply', 'reply']);
  assert.deepEqual(f.output, ['{"confirmed":true}']);
});