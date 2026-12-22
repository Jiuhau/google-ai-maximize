import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAccountsCli } from '../src/accounts-cli.js';
import { conversations } from '../src/gemini/access/conversations.js';
import { tasksHint, tasksMark } from '../src/gemini/longrun/tasks-link.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-connect-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: 'alpha', transport: 'gemini-webapi', identity: 'a'.repeat(64), enabled: true },
    { id: 'web', browser: 'label', identity: 'b'.repeat(64) },
  ] }));
  const history = () => conversations(home);
  const marked = () => {
    const db = history();
    try { return db.limitedUntil('alpha', tasksMark) !== undefined; } finally { db.close(); }
  };
  const db = history();
  db.limit('alpha', tasksMark, Date.now() + 60_000);
  db.close();
  const calls = [];
  async function run(args, state) {
    const out = [];
    const code = await runAccountsCli(args, { home, stdout: line => out.push(line), stderr: line => out.push(line),
      connectTasks: async (...input) => { calls.push(input); return state; } });
    return { code, out: out.join('\n') };
  }
  return { home, run, marked, calls };
}

test('tasks-connect forgets the missing connection only after the page shows it', async t => {
  const f = fixture(t);
  for (const state of ['not-connected', 'unknown', 'signed-out']) {
    const result = await f.run(['tasks-connect', 'alpha'], state);
    assert.deepEqual(JSON.parse(result.out), { id: 'alpha', googleTasks: state });
    assert.ok(f.marked());
  }
  const result = await f.run(['tasks-connect', 'alpha'], 'connected');
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), { id: 'alpha', googleTasks: 'connected' });
  assert.ok(!f.marked());
  assert.deepEqual(f.calls[0], [f.home, 'alpha']);
});

test('tasks-connect needs a known account with a dedicated login', async t => {
  const f = fixture(t);
  for (const id of ['nobody', 'web']) assert.equal((await f.run(['tasks-connect', id], 'connected')).code, 1);
  assert.deepEqual(f.calls, []);
  assert.ok(f.marked());
});

test('the missing connection hint names the command and what the consent covers', () => {
  const hint = tasksHint(['alpha'], ['beta']);
  assert.match(hint, /node src\/accounts-cli\.js tasks-connect alpha/);
  assert.match(hint, /整套 Google Workspace.*由本人决定/);
  assert.match(hint, /all of Google Workspace/);
});
