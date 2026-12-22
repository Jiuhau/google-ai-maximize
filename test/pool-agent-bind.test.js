import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { runAgentBindCli } from '../src/agent-bind-cli.js';
import { conversations } from '../src/gemini/access/conversations.js';

const thread = 'private-native-task';
const account = { id: 'fixture', browser: 'private-browser', profile: '2', identity: 'a'.repeat(64), enabled: true,
  verified: { 'gemini.agent': ['status'] } };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gam-agent-bind-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configure = a => fs.writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [a] }));
  configure(account);
  let opened = 0;
  let closed = 0;
  let observed = { identity: account.identity, nativeStatus: 'In progress' };
  const open = async a => {
    assert.equal(a.id, account.id);
    opened++;
    return {
      async page(p) {
        assert.equal(p, '/u/2/app');
        return { path: p, async evaluate(expression, signal, beforeDispatch) {
          signal.throwIfAborted();
          assert.equal(beforeDispatch, undefined);
          assert.match(expression, /function taskSidebar/);
          assert.ok(expression.includes(JSON.stringify(thread)));
          return observed;
        } };
      },
      async close() { closed++; },
    };
  };
  return { home, configure, set observation(value) { observed = value; }, get counts() { return [opened, closed]; },
    async run(args = [account.id], id = thread) {
      let stdout, stderr;
      const code = await runAgentBindCli(args, { home, stdin: Readable.from([id]), open,
        stdout: value => { stdout = value; }, stderr: value => { stderr = value; } });
      return { code, stdout, stderr };
    } };
}

test('binds only an observed task, reuses its local ID and hides private binding fields', async t => {
  const f = fixture(t);
  const first = await f.run();
  assert.equal(first.code, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /private-native-task|private-browser|a{64}|\/u\/2|fixture/);
  const result = JSON.parse(first.stdout);
  assert.equal(result.agentState, 'running');
  assert.equal(result.nativeStatus, 'In progress');
  const again = await f.run();
  assert.equal(JSON.parse(again.stdout).agentId, result.agentId);
  const history = conversations(f.home);
  try {
    const row = history.lookup('gemini.agent', { agentId: result.agentId, accountId: account.id, operation: 'status' });
    assert.equal(row.externalId, thread);
    assert.throws(() => history.lookup('gemini.agent', { agentId: result.agentId, accountId: 'other', operation: 'status' }));
  } finally { history.close(); }
  assert.deepEqual(f.counts, [2, 2]);
});

test('rejects wrong account, unverified operation, service lock and unobserved task', async t => {
  const f = fixture(t);
  assert.equal((await f.run([account.id, thread])).code, 1);
  assert.equal((await f.run([account.id], 'https://gemini.google.com/app/thread')).code, 1);
  f.configure({ ...account, verified: {} });
  assert.equal((await f.run()).code, 1);
  f.configure(account);
  const lock = new DatabaseSync(path.join(f.home, 'instance-lock.sqlite'));
  lock.exec('BEGIN EXCLUSIVE');
  try { assert.equal((await f.run()).code, 1); } finally { lock.close(); }
  assert.deepEqual(f.counts, [0, 0]);
  f.observation = { identity: 'b'.repeat(64), nativeStatus: 'In progress' };
  assert.equal((await f.run()).code, 1);
  f.observation = { identity: account.identity, error: 'stale' };
  assert.equal((await f.run()).code, 1);
  const db = new DatabaseSync(path.join(f.home, 'gemini.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM objects').get().n, 0); }
  finally { db.close(); }
  assert.deepEqual(f.counts, [2, 2]);
});
