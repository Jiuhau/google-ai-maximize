import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { conversations } from '../src/gemini/access/conversations.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { parseSelector, planCleanup } from '../src/gemini/cleanup.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const identity = 'd'.repeat(64);
const main = fileURLToPath(new URL('../src/main.js', import.meta.url));

// A worker with real pipes. `delete` answers from remote.json and everything it receives is logged.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const world = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.schedule': ['list'] },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
        paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 });
    }
    const input = request.input;
    fs.appendFileSync(path.join(home, 'log.jsonl'), JSON.stringify({ action: request.action, input }) + '\\n');
    if (request.action === 'chat') {
      return emit({ text: '好', externalConversationId: input.externalConversationId || 'c_' + input.requestId,
        turnId: 'rc_' + input.requestId, model: input.model });
    }
    if (request.action === 'schedule') {
      // A reminder the user made on the web: the listing names its conversation too.
      return emit({ state: 'done', schedules: [{ externalId: 't-user', externalConversationId: 'c_user_web',
        title: '用户自己的提醒', prompt: '喝水', timeZone: 'Asia/Shanghai', epoch: 1900000000, state: 'deleted',
        versionId: 'a'.repeat(32) }] });
    }
    if (world.crash) {
      return process.stdout.write(JSON.stringify({ ok: false,
        error: { code: 'UNCERTAIN', remoteState: 'unknown', retryable: false, message: 'x' } }) + '\\n');
    }
    emit({ conversations: input.conversations.map(item => ({ id: item.id, status: world.status?.[item.id] || 'deleted' })) });
  });
`;

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-cleanup-'));
  const world = fields => writeFileSync(join(home, 'remote.json'), JSON.stringify(fields));
  world({});
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  for (const [name, ops] of Object.entries({ 'gemini.chat': ['new', 'continue'], 'gemini.schedule': ['list'] })) {
    account.verified[name] = ops;
    for (const op of ops) account.acceptance[name + '.' + op] = {
      binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
  }
  const configure = fields => writeFileSync(join(home, 'accounts.json'),
    JSON.stringify({ accounts: [{ ...account, ...fields }] }));
  configure();
  const direct = createDirectProvider(home,
    { spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  const server = http.createServer(createHandler({ store, tasks, mcp: () => {}, token: 'test-token' }));
  await listenLoopback(server);
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(home, 'connection.json'), JSON.stringify({ url, token: 'test-token' }));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function run(name, input) {
    const { id } = await tasks.submit(name, input);
    for (const deadline = Date.now() + 30000; Date.now() < deadline; await delay(10)) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) {
        assert.equal(task.status, 'succeeded', task.error);
        return task;
      }
    }
    assert.fail('Task did not finish');
  }
  const chat = requestId => run('gemini.chat', { operation: 'new', prompt: '测试 ' + requestId, requestId });
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const deletions = () => log().filter(entry => entry.action === 'delete')
    .flatMap(entry => entry.input.conversations);
  const sql = (file, statement, ...values) => {
    const db = new DatabaseSync(join(home, file), { timeout: 5000 });
    try { return db.prepare(statement).all(...values); } finally { db.close(); }
  };
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [main, 'cleanup', ...args],
      { env: { ...process.env, GAM_HOME: home, NODE_NO_WARNINGS: '1' } });
    return JSON.parse(stdout);
  };
  const statuses = plan => Object.fromEntries(plan.conversations.map(item => [item.id, item.status]));
  // A task and the two receipt files of one send, as the service leaves them.
  function sent(taskId, tool, operation, { before = null, after, status = 'failed', progress, result } = {}) {
    store.save({ id: taskId, tool, status, accountId: 'alpha', createdAt: new Date().toISOString(),
      input: { operation, prompt: taskId }, ...(progress && { progress }), ...(result && { result }) });
    if (after === undefined) return;
    const file = join(home, 'gemini-receipts', createHash('sha256').update(taskId).digest('hex'));
    mkdirSync(join(home, 'gemini-receipts'), { recursive: true });
    writeFileSync(file + '.json', JSON.stringify({ taskId, externalConversationId: before }));
    writeFileSync(file + '.remote.json', JSON.stringify({ taskId, externalConversationId: after }));
  }
  return { home, world, configure, access, tasks, store, run, chat, log, deletions, sql, cli, statuses, sent, url };
}

const around = () => ({ accountId: 'alpha', from: new Date(Date.now() - 3600_000).toISOString(),
  to: new Date(Date.now() + 3600_000).toISOString() });

test('only conversations this service opened are listed or deleted', async t => {
  const f = await fixture(t);
  await f.chat('one');
  await f.run('gemini.schedule', { operation: 'list', accountId: 'alpha' });
  // The listing stored the user's own conversation; that must not make it deletable.
  assert.equal(f.sql('gemini.sqlite', "SELECT * FROM objects WHERE metadata LIKE '%c_user_web%'").length, 1);
  f.sent('image', 'gemini.image', 'generate', { after: 'c_image' });
  f.sent('continued', 'gemini.chat', 'continue', { before: 'c_elsewhere', after: 'c_elsewhere' });
  f.sent('audio', 'gemini.podcast', 'generate', { before: 'c_research_web', after: 'c_research_web' });
  f.sent('reported', 'gemini.canvas', 'create', { progress: { externalConversationId: 'c_no_receipt' } });
  f.sent('reading', 'gemini.canvas', 'get', { after: 'c_read_only' });

  const listed = await f.cli();
  assert.equal(listed.dryRun, true);
  assert.deepEqual(f.statuses(listed), { c_one: 'deletable', c_image: 'deletable' });
  assert.equal(listed.conversations[0].prompt, '测试 one');
  assert.match(listed.conversations[0].createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.deepEqual(f.deletions(), [], 'a dry run deletes nothing');

  const others = ['c_user_web', 'c_elsewhere', 'c_research_web', 'c_no_receipt', 'c_read_only', 'c_unknown'];
  const applied = await f.cli('--ids', others.join(','), '--apply');
  assert.deepEqual(applied.conversations, []);
  assert.deepEqual(applied.notRecorded, others);
  assert.deepEqual(f.deletions(), []);
});

test('only replies to the service\u2019s own messages vouch for a turn', async t => {
  const f = await fixture(t);
  const first = await f.chat('one');
  await f.run('gemini.chat', { operation: 'continue', prompt: '接着说', requestId: 'two',
    conversationId: first.result.conversationId, expectedTurnId: 'rc_one' });
  // A later read reports whatever turn is newest, including one typed on the web.
  f.store.save({ id: 'read', tool: 'gemini.research', status: 'succeeded', accountId: 'alpha',
    createdAt: new Date().toISOString(), input: { operation: 'get' },
    result: { externalConversationId: 'c_one', turnId: 'rc_typed_on_web' } });
  await f.tasks.removeConversations({ ids: ['c_one'] });
  assert.deepEqual(f.deletions()[0].turnIds.sort(), ['rc_one', 'rc_two']);
});

test('deleting needs IDs, or an account with a bounded time span', async t => {
  const f = await fixture(t);
  await f.chat('one');
  const now = new Date().toISOString();
  for (const selector of [{}, { accountId: 'alpha' }, { from: now, to: now }, { accountId: 'alpha', from: now },
    { accountId: 'alpha', to: now }, { accountId: 'alpha', from: '2000-01-01T00:00Z', to: '2100-01-01T00:00Z' },
    { ids: [] }, { ids: ['c_one'], from: now }, { all: true }, { accountId: 'alpha', from: 'today', to: now }]) {
    assert.throws(() => parseSelector(selector, { apply: true }), { statusCode: 400 }, JSON.stringify(selector));
    await assert.rejects(f.tasks.removeConversations(selector), { statusCode: 400 });
  }
  await assert.rejects(f.cli('--apply'), /不提供全部删除/);
  await assert.rejects(f.cli('--all', '--apply'), /Invalid command/);
  // The service checks again, whatever a client sends.
  const response = await fetch(f.url + '/conversations/delete', { method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 400);
  const unauthorized = await fetch(f.url + '/conversations/delete', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ['c_one'] }) });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(f.deletions(), []);
});

test('the command deletes through the service, records it and explains later use', async t => {
  const f = await fixture(t);
  const first = await f.chat('one');
  const second = await f.chat('two');
  const applied = await f.cli('--ids', 'c_one', '--apply');
  assert.deepEqual(f.statuses(applied), { c_one: 'deleted' });
  assert.deepEqual(f.deletions(), [{ id: 'c_one', turnIds: ['rc_one'], attempted: false }]);
  assert.doesNotMatch(JSON.stringify(applied), /turnIds|taskIds/);

  assert.equal(f.tasks.getTask(first.id).conversationDeleted.externalConversationId, 'c_one');
  assert.equal(f.tasks.getTask(first.id).result.text, '好', 'the local result stays readable');
  assert.equal(f.tasks.getTask(second.id).conversationDeleted, undefined);
  await assert.rejects(f.tasks.submit('gemini.chat', { operation: 'continue', prompt: '接着说', requestId: 'again',
    conversationId: first.result.conversationId, expectedTurnId: 'rc_one' }),
  error => error.statusCode === 410 && /清理命令删除/.test(error.message));

  // A second run reports it and sends nothing.
  const again = await f.cli('--ids', 'c_one', '--apply');
  assert.deepEqual(f.statuses(again), { c_one: 'deleted' });
  assert.equal(f.deletions().length, 1);

  const span = around();
  const ranged = await f.cli('--account', 'alpha', '--from', span.from, '--to', span.to, '--apply');
  assert.deepEqual(f.statuses(ranged), { c_one: 'deleted', c_two: 'deleted' });
  assert.deepEqual(f.deletions().map(item => item.id), ['c_one', 'c_two']);
  const outside = planCleanup(f.home, { accountId: 'alpha', from: '2001-01-01T00:00Z', to: '2001-01-02T00:00Z' });
  assert.deepEqual(outside.conversations, []);
});

test('only a confirmed deletion is recorded as deleted', async t => {
  const f = await fixture(t);
  for (const id of ['kept', 'edited', 'gone', 'unsure']) await f.chat(id);
  const ids = ['c_kept', 'c_edited', 'c_gone', 'c_unsure'];
  f.world({ status: { c_kept: 'stillPresent', c_edited: 'changed', c_gone: 'unreadable', c_unsure: 'unconfirmed' } });
  const applied = await f.tasks.removeConversations({ ids });
  assert.deepEqual(f.statuses(applied), { c_kept: 'failed', c_edited: 'skipped', c_gone: 'skipped', c_unsure: 'failed' });
  assert.equal(f.sql('gemini.sqlite', 'SELECT * FROM removals WHERE deletedAt IS NOT NULL').length, 0);
  // Only the ones a deletion was actually sent for may later count an empty read as done.
  f.world({});
  await f.tasks.removeConversations({ ids });
  assert.deepEqual(Object.fromEntries(f.deletions().slice(-4).map(item => [item.id, item.attempted])),
    { c_kept: true, c_edited: false, c_gone: false, c_unsure: true });
});

test('a lost worker leaves nothing marked deleted and can be rerun', async t => {
  const f = await fixture(t);
  await f.chat('one');
  f.world({ crash: true });
  const failed = await f.tasks.removeConversations({ ids: ['c_one'] });
  assert.deepEqual(f.statuses(failed), { c_one: 'failed' });
  assert.match(failed.conversations[0].reason, /结果不明/);
  assert.equal(planCleanup(f.home).conversations[0].status, 'deletable');
  assert.equal(planCleanup(f.home).conversations[0].attempted, true);
});

test('conversations in use, unresolved, rebound or holding a reminder are left alone', async t => {
  const f = await fixture(t);
  const busy = await f.chat('busy');
  const waiting = await f.chat('waiting');
  await f.chat('reminder');
  const skipped = () => Object.fromEntries(planCleanup(f.home).conversations
    .filter(item => item.status === 'skipped').map(item => [item.id, item.reason]));

  f.store.save({ id: 'queued', tool: 'gemini.chat', status: 'queued', accountId: 'alpha',
    createdAt: new Date().toISOString(), input: { operation: 'continue', conversationId: busy.result.conversationId } });
  f.sql('gemini.sqlite', 'INSERT INTO pending VALUES (?,?)', 'alpha', waiting.id);
  f.sql('gemini.sqlite', 'INSERT INTO objects VALUES (?,?,?,?,?)', 'reminder-object', 'alpha', 'gemini.schedule', 't-1',
    JSON.stringify({ externalConversationId: 'c_reminder', state: 'active' }));
  assert.match(skipped().c_busy, /还有任务/);
  assert.match(skipped().c_waiting, /未决/);
  assert.match(skipped().c_reminder, /定时任务/);
  await f.tasks.removeConversations({ ids: ['c_busy', 'c_waiting', 'c_reminder'] });
  assert.deepEqual(f.deletions(), []);

  f.configure({ identity: 'e'.repeat(64) });
  assert.match(skipped().c_busy, /绑定/);
  f.configure({ enabled: false });
  assert.match(skipped().c_busy, /停用/);
  writeFileSync(join(f.home, 'accounts.json'), JSON.stringify({ accounts: [] }));
  assert.match(skipped().c_busy, /不在配置/);
});

test('music and video still waiting for a result keep their conversation', async t => {
  const f = await fixture(t);
  await f.chat('bind'); // records which sign-in the alias stands for
  const open = (id, mediaState) => f.sent(id, 'gemini.video', 'generate', { after: 'c_' + id, status: 'interrupted',
    progress: { videoId: 'c_' + id, externalConversationId: 'c_' + id, mediaState } });
  for (const [id, mediaState] of [['late', 'generating'], ['unread', 'unknown'], ['undownloaded', 'downloadFailed'],
    ['refused', 'generating']]) open(id, mediaState);
  const ids = ['c_late', 'c_unread', 'c_undownloaded', 'c_refused'];
  const waiting = await f.tasks.removeConversations({ ids });
  assert.deepEqual(f.statuses(waiting), Object.fromEntries(ids.map(id => [id, 'skipped'])));
  assert.match(waiting.conversations[0].reason, /get 回读/);
  assert.deepEqual(f.deletions(), []);

  // A later read that reaches an answer, a file or a refusal, releases the conversation.
  f.store.save({ id: 'read-late', tool: 'gemini.video', status: 'succeeded', accountId: 'alpha',
    createdAt: new Date().toISOString(), input: { operation: 'get', videoId: 'c_late' },
    result: { externalConversationId: 'c_late', mediaState: 'completed' } });
  f.store.save({ id: 'read-refused', tool: 'gemini.video', status: 'failed', accountId: 'alpha',
    createdAt: new Date().toISOString(), input: { operation: 'get', videoId: 'c_refused' },
    progress: { externalConversationId: 'c_refused', mediaState: 'failed' } });
  assert.deepEqual(f.statuses(planCleanup(f.home, { ids })),
    { c_late: 'deletable', c_refused: 'deletable', c_undownloaded: 'skipped', c_unread: 'skipped' });
});

test('research, agent tasks and audio overviews keep their conversation until they end', async t => {
  const f = await fixture(t);
  await f.chat('bind');
  const save = (id, tool, operation, { status = 'succeeded', input, ...fields }) => f.store.save({ id, tool, status,
    accountId: 'alpha', createdAt: new Date().toISOString(), input: { operation, ...input }, ...fields });
  const state = (cid, field, value) => ({ externalConversationId: cid, [field]: value });
  // The wait ran out (the task succeeded) or the service stopped during it (only progress is left).
  const open = [['c_planning', 'research', 'run', 'researchState', 'awaitingConfirmation'],
    ['c_researching', 'research', 'run', 'researchState', 'researching'],
    ['c_research_unknown', 'research', 'run', 'researchState', 'unknown'],
    ['c_running', 'agent', 'start', 'agentState', 'running'],
    ['c_confirm', 'agent', 'start', 'agentState', 'waitingForConfirmation']];
  for (const [cid, tool, operation, field, value] of open) {
    f.sent(cid, 'gemini.' + tool, operation, { after: cid, status: 'succeeded', result: state(cid, field, value) });
  }
  f.sent('c_stopped', 'gemini.agent', 'start', { after: 'c_stopped', status: 'interrupted',
    progress: state('c_stopped', 'agentState', 'running') });
  // Two overviews of one finished report: the first one ending says nothing about the second.
  f.sent('c_audio', 'gemini.research', 'run', { after: 'c_audio', status: 'succeeded',
    result: state('c_audio', 'researchState', 'completed') });
  for (const [podcastId, value] of [['first', 'completed'], ['second', 'generating']]) {
    save(podcastId, 'gemini.podcast', 'generate', { result: { ...state('c_audio', 'podcastState', value), podcastId } });
  }
  // The service's record of an object counts too, when no task kept the state.
  f.sent('c_recorded', 'gemini.research', 'run', { after: 'c_recorded' });
  const record = value => f.sql('gemini.sqlite', 'INSERT OR REPLACE INTO objects VALUES (?,?,?,?,?)', 'recorded', 'alpha',
    'gemini.research', 'c_recorded', JSON.stringify({ externalConversationId: 'c_recorded', state: value }));
  record('researching');

  const ids = [...open.map(([cid]) => cid), 'c_stopped', 'c_audio', 'c_recorded'];
  const waiting = await f.tasks.removeConversations({ ids });
  assert.deepEqual(f.statuses(waiting), Object.fromEntries(ids.map(id => [id, 'skipped'])));
  for (const item of waiting.conversations) assert.match(item.reason, /回读/);
  assert.deepEqual(f.deletions(), []);

  // Reading back a finished result or a definite failure releases each of them.
  for (const [cid, tool, , field] of [...open, ['c_stopped', 'agent', 'start', 'agentState']]) {
    save('read-' + cid, 'gemini.' + tool, 'get', { result: state(cid, field, cid === 'c_running' ? 'failed'
      : cid === 'c_confirm' ? 'cancelled' : 'completed') });
  }
  save('read-second', 'gemini.podcast', 'get', { input: { podcastId: 'second' },
    result: state('c_audio', 'podcastState', 'failed') });
  record('completed');
  assert.deepEqual(f.statuses(planCleanup(f.home, { ids })), Object.fromEntries(ids.map(id => [id, 'deletable'])));
});

test('reading an object whose conversation was deleted says why', async t => {
  const f = await fixture(t);
  await f.chat('one');
  const history = conversations(f.home);
  const add = (id, tool, externalId, meta) => f.sql('gemini.sqlite', 'INSERT INTO objects VALUES (?,?,?,?,?)',
    id, 'alpha', tool, externalId, JSON.stringify(meta));
  add('canvas', 'gemini.canvas', 'c_canvas', { externalConversationId: 'c_canvas' });
  add('reminder', 'gemini.schedule', 't-1', { externalConversationId: 'c_canvas', state: 'deleted' });
  const get = () => history.lookup('gemini.canvas', { operation: 'get', canvasId: 'canvas' });
  assert.equal(get().externalId, 'c_canvas');
  f.sql('gemini.sqlite', 'INSERT INTO removals VALUES (?,?,?,?)', 'alpha', 'c_canvas', new Date().toISOString(),
    new Date().toISOString());
  assert.throws(get, error => error.statusCode === 410 && /清理命令删除/.test(error.message));
  // The reminder itself is a separate thing and keeps its history.
  assert.ok(history.lookup('gemini.schedule', { operation: 'get', scheduleId: 'reminder' }));
  history.close();
});

test('no tool offers deletion, so MCP cannot reach it', async t => {
  const f = await fixture(t);
  const names = [...f.access.tools.map(tool => tool.name), ...(await f.tasks.listTools()).map(tool => tool.name)];
  assert.deepEqual(names.filter(name => /clean|delet|remov|conversation/i.test(name)), []);
  await assert.rejects(f.tasks.submit('gemini.cleanup', { operation: 'delete' }), { statusCode: 404 });
});
