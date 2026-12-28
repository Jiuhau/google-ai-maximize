import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHandler } from '../src/http.js';
import { createMcpHandler } from '../src/mcp.js';
import { makeHistory } from '../src/history.js';
import { watchLogins } from '../src/login-watch.js';
import { loginTracker } from '../src/login-status.js';
import { makeAssistant } from '../src/assistant.js';
import { createQueries } from '../src/queries.js';
import { createStore } from '../src/store.js';
import { setFlowAccounts } from '../src/flow-accounts.js';
import { setAiModeAccounts } from '../src/aimode-accounts.js';
import { setStudioAccounts } from '../src/aistudio-accounts.js';
import { setFlowMusicAccounts } from '../src/flowmusic-accounts.js';
import { onboarding, loginTool } from '../src/login-tool.js';
import {definitions} from '../src/gemini/contracts.js';
import {createStudioTools} from '../src/aistudio.js';
import {createAiModeTools} from '../src/aimode.js';
import {createFlowTools} from '../src/flow.js';
import {createFlowMusicTools} from '../src/flowmusic.js';
import {createNotebookTools} from '../src/notebook.js';

function fixture(t, configured = true) {
  const home = mkdtempSync(join(tmpdir(), 'gam-guide-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'example-private';
  if (configured) {
    writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
      { id, displayName: '示例甲', identity: 'a'.repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    for (const set of [setFlowAccounts, setAiModeAccounts, setStudioAccounts, setFlowMusicAccounts]) set(home, [id]);
  }
  const row = { accountId: id, enabled: true, observedAt: new Date().toISOString(), credits: 20, tier: 'ultra', usable: true,
    windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 85, resetAt: new Date(Date.now() + 3600000).toISOString() })),
    estimates: ['ask', 'report'].map(operation => ({ operation, percent: 2, sufficient: true })) };
  const capability = { id, enabled: true, quotaState: 'available', expiresAt: new Date(Date.now() + 14000).toISOString(),
    supportedOperations: { 'gemini.video': ['generate'], 'gemini.chat': ['new'] }, videoSeconds: [10, 15] };
  const gemini = { dedicated: key => key === id, readQuota: async () => [capability], pendingSubmissions: () => [] };
  const store = createStore(':memory:', [
    ...definitions.map(d => ({ ...d, pool: 'gemini' })),
    ...[createStudioTools, createAiModeTools, createFlowTools, createFlowMusicTools, createNotebookTools]
      .flatMap(create => create(home, gemini)),
  ]);
  const access = onboarding(home, store);
  const logins = { list: () => [] };
  const queries = createQueries({ home, store, gemini, logins, getTask: async id => ({ id, status: 'completed', result: 'task.get' }) });
  t.after(() => { queries.close(); store.close(); });
  const env = { home, access, store, queries, gemini, logins,
    async readQuota({ pool, noBrowser }) {
      assert.equal(noBrowser, true);
      return { pools: { [pool]: { enabled: true, accounts: [row] } },
        insights: { [pool]: { accounts: [{ accountId: id, availability: 'available' }] } } };
    } };
  const [assistant] = makeAssistant(env).tools;
  queries.tools.push(loginTool(home, { rehearse: true }), assistant);
  async function call(input) {
    const result = await assistant.call(input);
    assert.doesNotMatch(JSON.stringify(result), /example-private|secret-detail/);
    return JSON.parse(result.content[0].text);
  }
  return { env, call, assistant, row, capability, recommend: input => call({ action: 'recommend', ...input }) };
}

test('six pools, strict budget and duration, only schema-valid examples and no submissions', async t => {
  const { env, recommend, row, capability } = fixture(t);
  for (const [intent, pool, expected, extra] of [
    ['chat', 'gemini', 'gemini.chat'], ['search', 'aimode', 'aimode.search'],
    ['speech', 'aistudio', 'aistudio.speech'], ['music', 'flowmusic', 'flowmusic.song', { maxCredits: 5 }],
    ['table', 'notebook', 'notebook.ask'], ['image', undefined, 'flow.image', { maxCredits: 0 }],
    ['video', undefined, 'flow.video', { durationSeconds: 6, maxCredits: 6 }],
    ['video', 'aistudio', 'aistudio.video', { durationSeconds: 10 }],
    ['video', 'gemini', 'gemini.video', { durationSeconds: 15, maxCredits: 0 }],
    ['video', 'flow', 'flow.video', { durationSeconds: 12, maxCredits: 20 }],
  ]) {
    const result = await recommend({ intent, pool, ...extra });
    assert.equal(result.recommendation?.tool, expected, JSON.stringify(result));
    const args = result.recommendation.example;
    assert.ok(env.access.catalog().find(t => t.name === expected).inputSchema.safeParse(args).success);
    if (intent === 'table') assert.equal(args.outputFormat, 'csv');
    if (extra?.durationSeconds) assert.equal(args.durationSeconds, extra.durationSeconds);
  }
  for (const input of [
    { intent: 'music', pool: 'flowmusic', maxCredits: 4 },
    { intent: 'video', durationSeconds: 6, maxCredits: 5 },
    { intent: 'video', durationSeconds: 12, maxCredits: 0 },
    { intent: 'video', durationSeconds: 16 },
  ]) assert.equal((await recommend(input)).recommendation, null);
  row.tier = 'pro';
  capability.videoSeconds = [10];
  assert.equal((await recommend({ intent: 'video', durationSeconds: 15 })).recommendation, null);
  row.credits = 0;
  assert.equal((await recommend({ intent: 'image', maxCredits: 0 })).recommendation.tool, 'flow.image');
  assert.equal((await recommend({ intent: 'video', durationSeconds: 4 })).recommendation, null);
  assert.equal(env.store.list().length, 0);
});

test('Notebook estimates stay with the selected account and CSV uses one ask', async t => {
  const { env, row, recommend } = fixture(t);
  const input = { intent: 'table', accountId: row.accountId };
  const reads = [];
  // Real D query and estimate, synthetic final account reading. No worker starts.
  for (const tool of env.store.listTools().filter(t => t.pool === 'notebook')) {
    tool.poolQuota = async (_signal, id, noBrowser) => {
      reads.push([id, noBrowser]);
      return [{ ...row, id }];
    };
  }
  env.readQuota = env.queries.readQuota;
  row.estimates = [{ operation: 'ask', percent: 2, sufficient: false }];
  assert.equal((await recommend(input)).recommendation, null);
  row.estimates[0].sufficient = true;
  const plan = await recommend(input);
  assert.equal(plan.recommendation.estimatedPercent, 2);
  assert.equal(plan.recommendation.example.outputFormat, 'csv');
  row.observedAt = new Date(Date.now() - 60000).toISOString();
  assert.equal((await recommend(input)).recommendation, null);
  assert.equal((await recommend({ ...input, accountId: 'other-example' })).recommendation, null);
  assert.deepEqual(reads, Array(3).fill([row.accountId, true]));
  assert.deepEqual(env.store.list(), []);
});

test('unreadable local account data never suggests enrollment, even for login help', async t => {
  const { env, call } = fixture(t, false);
  const file = join(env.home, 'accounts.json');
  const empty = await call({});
  assert.match(empty.pools[0].next, /account\.login/);
  writeFileSync(file, JSON.stringify({ accounts: [] }));
  assert.deepEqual(await call({}), empty);
  for (const broken of ['{"accounts":"broken"}', '{"accounts":', '{"accounts":[{"id":"secret-detail"}]}']) {
    writeFileSync(file, broken);
    for (const input of [{}, { action: 'status', pool: 'notebook' }, { action: 'guide' },
      { action: 'guide', tool: 'account.login', errorCode: 'LOGIN_REQUIRED' },
      { action: 'recommend', intent: 'report' }, { action: 'recommend', intent: 'report', accountId: 'example' }]) {
      const result = await call(input);
      assert.notDeepEqual(result, empty);
      assert.equal(result.accountState, 'unreadable');
      assert.match(result.next, /gmax accounts/);
      assert.match(result.next, /权限/);
      assert.doesNotMatch(JSON.stringify(result), /account[._]login|gmax login|跟我说「登录」/);
      if (input.action === 'recommend') assert.equal(result.recommendation, null);
    }
  }
  writeFileSync(file, '{"accounts":[]}');
  assert.deepEqual(await call({}), empty);
});

test('report with positive windows but insufficient item estimate is never recommended', async t => {
  const { row, recommend } = fixture(t);
  row.windows[1].remainingPercent = 86;
  row.estimates = [{ operation: 'report', percent: 95, sufficient: false }];
  for (const accountId of [undefined, row.accountId]) {
    const plan = await recommend({ intent: 'report', pool: 'notebook', maxCredits: 0, accountId });
    assert.equal(plan.recommendation, null);
    assert.match(plan.rejected[0].reason, /额度不足/);
  }
});

test('passive monitoring without observations preserves local enrollment and real failures still block', async t => {
  const { env, row, call, recommend } = fixture(t);
  const monitor = watchLogins(env.home, env.store, env.gemini, {
    read: async () => ({ gemini: 'ok', flow: 'ok', flowmusic: 'ok', aimode: 'ok' }), notify() {},
  });
  t.after(() => monitor.close());
  await monitor.check();
  env.logins.list = monitor.list;
  for (const pool of ['aistudio', 'notebook']) {
    const notice = monitor.list().find(n => n.pool === pool);
    assert.equal(notice.state, 'unknown');
    const summary = (await call({ action: 'status', pool })).pools[0];
    assert.equal(summary.accounts[0].accountId, '示例甲');
    assert.equal(summary.accounts[0].state, 'configured');
    assert.match(summary.accounts[0].next, /权限/);
    const input = { pool, intent: pool === 'notebook' ? 'report' : 'speech' };
    row.loginNotice = notice;
    const plan = await recommend(input);
    assert.ok(plan.recommendation, JSON.stringify(plan));
    assert.match(plan.recommendation.prerequisite, /条款/);
    row.reason = 'secret-detail';
    assert.equal((await recommend(input)).recommendation, null);
    delete row.reason;
    row.loginNotice = { ...notice, state: 'loginRequired' };
    assert.equal((await recommend(input)).recommendation, null);
  }
  delete row.loginNotice;
  for (const tool of env.store.listTools().filter(t => t.pool === 'notebook')) {
    tool.poolQuota = async () => [{ ...row, id: row.accountId }];
  }
  env.readQuota = env.queries.readQuota;
  assert.equal((await recommend({ intent: 'speech' })).recommendation.tool, 'aistudio.speech');
  assert.equal((await recommend({ intent: 'report' })).recommendation.tool, 'notebook.studio');
  env.logins.list = () => [{ pool: 'aistudio', accountId: row.accountId, state: 'unknown',
    checkedAt: new Date().toISOString(), error: 'secret-detail' }];
  assert.equal((await recommend({ intent: 'speech' })).recommendation, null);
  assert.deepEqual(env.store.list(), []);
});

test('a newer same-account worker result supersedes a stale notice but a failed check blocks again', async t => {
  const { env, row, recommend, call } = fixture(t);
  const tracker = loginTracker(env.home);
  const input = { pool: 'aistudio', intent: 'speech', accountId: '示例甲' };
  const alert = { pool: input.pool, accountId: row.accountId, state: 'loginRequired',
    checkedAt: new Date(Date.now() - 5000).toISOString() };
  env.logins.list = () => [alert];
  for (const tool of env.store.listTools().filter(t => t.pool === input.pool)) {
    tool.poolAccounts = () => tracker.report([{ id: row.accountId, enabled: true }]);
  }
  env.readQuota = env.queries.readQuota;
  assert.equal((await recommend(input)).recommendation, null);
  await tracker.track('other-example', Promise.resolve());
  assert.equal((await recommend(input)).recommendation, null);
  await tracker.track(row.accountId, Promise.resolve());
  assert.equal((await recommend(input)).recommendation.tool, 'aistudio.speech');
  await assert.rejects(tracker.track(row.accountId, Promise.reject(Object.assign(Error('secret-detail'), { code: 'PERMISSION_DENIED' }))));
  assert.equal((await recommend(input)).recommendation, null);
  assert.equal((await call({ pool: 'aistudio' })).pools[0].accounts[0].state, 'unknown');
});

test('Notebook requires a supported tier, a live unique price, and room in each current window', async t => {
  const { recommend, row } = fixture(t);
  const valid = structuredClone(row);
  valid.tier = 'Pro';
  const invalid = [
    r => delete r.tier, r => { r.tier = 'unknown'; }, r => delete r.estimates,
    r => { r.estimates[1].sufficient = false; }, r => r.estimates.push(r.estimates[1]),
    r => { r.windows[0].remainingPercent = 1; }, r => { r.windows[1].remainingPercent = 1; },
    r => { r.windows[0].resetAt = new Date(0).toISOString(); }, r => r.windows.pop(),
    r => { r.observedAt = new Date(0).toISOString(); }, r => { r.cached = true; },
    r => { r.accountId = 'other-example'; },
  ];
  for (const accountId of [undefined, '示例甲']) {
    const input = { intent: 'report', pool: 'notebook', accountId };
    for (const change of invalid) {
      Object.assign(row, structuredClone(valid), { cached: false });
      change(row);
      assert.equal((await recommend(input)).recommendation, null, String(change));
    }
    Object.assign(row, structuredClone(valid));
    row.windows[1].remainingPercent = 2;
    assert.equal((await recommend(input)).recommendation.estimatedPercent, 2);
  }
});

test('Notebook web research prices both modes from one snapshot and honors the selected mode', async t => {
  const { env, row, recommend, assistant } = fixture(t);
  row.estimates = [
    { operation: 'researchFast', percent: 1.25, sufficient: true },
    { operation: 'researchDeep', percent: 8, sufficient: true },
  ];
  let reads = 0;
  for (const tool of env.store.listTools().filter(t => t.pool === 'notebook')) {
    tool.poolQuota = async (_signal, id, noBrowser) => {
      assert.equal(noBrowser, true);
      reads++;
      return [{ ...row, id: row.accountId }];
    };
  }
  env.readQuota = env.queries.readQuota;
  const input = { intent: 'research', pool: 'notebook', maxCredits: 0 };
  const plan = (await recommend(input)).recommendation;
  assert.equal(plan.tool, 'notebook.sources');
  assert.equal(plan.example.operation, 'researchStart');
  assert.equal(plan.example.mode, 'fast');
  assert.match(plan.prerequisite, /私有/);
  assert.deepEqual(plan.researchModes.map(r => [r.mode, r.estimatedPercent, r.eligible]),
    [['fast', 1.25, true], ['deep', 8, true]]);
  const deep = (await recommend({ ...input, accountId: '示例甲', mode: 'deep' })).recommendation;
  assert.equal(deep.example.mode, 'deep');
  assert.equal(deep.estimatedPercent, 8);
  row.windows[1].remainingPercent = 5;
  assert.equal((await recommend({ ...input, mode: 'deep' })).recommendation, null);
  assert.equal((await recommend(input)).recommendation.researchModes[1].eligible, false);
  row.estimates[0].sufficient = false;
  row.windows[1].remainingPercent = 85;
  assert.equal((await recommend({ ...input, mode: 'fast' })).recommendation, null);
  assert.equal((await recommend(input)).recommendation.example.mode, 'deep');
  assert.equal(reads, 6);
  row.estimates = [];
  assert.equal((await recommend(input)).recommendation, null);
  assert.equal((await assistant.call({ action: 'recommend', intent: 'research', mode: 'fast', pool: 'gemini' })).isError, true);
  assert.deepEqual(env.store.list(), []);
});

test('analysis routes separate local file uploads from an existing notebook', async t => {
  const { recommend, capability, env, assistant } = fixture(t);
  const input = { intent: 'analyze', source: 'file', maxCredits: 0 };
  capability.supportedOperations['gemini.analyze'] = ['analyze'];
  const direct = (await recommend(input)).recommendation;
  assert.equal(direct.tool, 'gemini.analyze');
  assert.equal(direct.example.inputRefs.length, 1);
  delete capability.supportedOperations['gemini.analyze'];
  const studio = (await recommend(input)).recommendation;
  assert.equal(studio.tool, 'aistudio.generate');
  assert.equal(studio.example.webSearch, false);
  assert.match(studio.why, /Drive/);
  const book = (await recommend({ intent: 'analyze', source: 'notebook' })).recommendation;
  assert.equal(book.tool, 'notebook.ask');
  assert.equal(book.estimatedPercent, 2);
  assert.equal((await assistant.call({ action: 'recommend', ...input, pool: 'notebook' })).isError, true);
  env.store.setEnabled('pool', 'notebook', false);
  assert.equal((await recommend({ intent: 'analyze', source: 'notebook' })).recommendation, null);
  assert.deepEqual(env.store.list(), []);
});

test('recovery distinguishes uncertain writes, import receipts and completed CSV failures', async t => {
  const { call } = fixture(t);
  for (const [tool, errorCode, remoteState, next] of [
    ['aistudio.generate', 'WORKER_TIMEOUT', 'unknown', /无远端回读/],
    ['notebook.sources', 'IMPORT_UNCONFIRMED', 'unknown', /list.*不重复导入/],
    ['notebook.sources', 'RESEARCH_NOT_READY', 'notStarted', /researchStatus/],
    ['notebook.ask', 'INVALID_CSV', 'completed', /progress.answer/],
    ['notebook.ask', 'UNVERIFIED_CSV', 'completed', /progress.citations/],
    ['notebook.ask', 'SAVE_FAILED', 'completed', /磁盘空间/],
    ['notebook.studio', 'DOWNLOAD_FAILED', 'completed', /取件/],
  ]) {
    const result = await call({ action: 'guide', tool, errorCode, remoteState });
    assert.ok(result.reason && result.owner);
    assert.match(result.retry, /不重发/);
    assert.match(result.next, next);
    assert.equal(result.examples, undefined);
  }
  const denied = await call({ action: 'guide', errorCode: 'CONSENT_REQUIRED', remoteState: 'notStarted' });
  assert.equal(denied.owner, '本人');
  assert.match(denied.retry, /修正原因/);
});

test('Flow fits three and four point budgets only when duration is unspecified', async t => {
  const { recommend, row } = fixture(t);
  for (const maxCredits of [3, 4]) {
    const input = { intent: 'video', pool: 'flow', maxCredits };
    const { recommendation } = await recommend(input);
    assert.equal(recommendation.example.durationSeconds, maxCredits);
    assert.equal(recommendation.estimatedCredits, maxCredits);
    assert.equal((await recommend({ ...input, durationSeconds: 5 })).recommendation, null);
    assert.equal((await recommend({ ...input, durationSeconds: 3 })).recommendation.example.durationSeconds, 3);
  }
  assert.equal((await recommend({ intent: 'video', pool: 'flow', maxCredits: 2 })).recommendation, null);
  row.credits = 3;
  const input = { intent: 'video', pool: 'flow', maxCredits: 4 };
  assert.equal((await recommend(input)).recommendation.example.durationSeconds, 3);
  assert.equal((await recommend({ ...input, durationSeconds: 4 })).recommendation, null);
});

test('preview guide example validates with the registered history tool', async t => {
  const { env, call } = fixture(t);
  const history = makeHistory(env);
  t.after(() => history.close());
  env.queries.tools.push(...history.tools);
  const tool = history.tools.find(t => t.name === 'artifact.manage');
  const { examples } = await call({ action: 'guide', tool: tool.name });
  assert.equal(examples[0].action, 'preview');
  assert.ok(tool.inputSchema.safeParse(examples[0]).success);
});

test('empty configuration, disabled tools, authorization, stale and pending, private diagnostics', async t => {
  const empty = fixture(t, false);
  assert.match((await empty.call({})).pools[0].next, /账号/);
  assert.equal((await empty.recommend({ intent: 'chat' })).recommendation, null);
  const { env, assistant, call, recommend, row, capability } = fixture(t);
  env.store.setEnabled('tool', 'flow.image', false);
  assert.ok((await call({ pool: 'flow' })).pools[0].disabled.includes('flow.image'));
  assert.equal((await recommend({ intent: 'image', pool: 'flow' })).recommendation, null);
  env.store.setEnabled('pool', 'aistudio', false);
  assert.equal((await call({ pool: 'aistudio' })).pools[0].enabled, false);
  env.logins.list = () => [{ accountId: 'example-private', pool: 'aimode', state: 'loginRequired', checkedAt: new Date().toISOString() }];
  assert.match((await call({ pool: 'aimode' })).pools[0].next, /授权/);
  assert.equal((await recommend({ intent: 'search', pool: 'aimode' })).recommendation, null);
  row.stale = true;
  assert.equal((await recommend({ intent: 'video', pool: 'flow' })).recommendation, null);
  capability.pending = { taskId: 'secret-detail' };
  const unresolved = await recommend({ intent: 'chat' });
  assert.equal(unresolved.recommendation, null);
  assert.match(unresolved.next, /未决/);
  for (const [remoteState, text] of [['unknown', /不重发/], ['completed', /取件/], ['notStarted', /未提交/]])
    assert.match((await call({ action: 'guide', remoteState })).next, text);
  assert.match((await call({ action: 'guide', errorCode: 'GOOGLE_EMAIL_UNAVAILABLE' })).next, /待核/);
  for (const input of [{ action: 'recommend', intent: '随意猜' }, { prompt: 'secret-detail' }, { action: 'recommend' }]) {
    const result = await assistant.call(input);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /secret-detail/);
  }
  assert.equal((await call({ action: 'guide', tool: 'flow.image' })).available, false);
});

test('examples reflect live operation schemas and existing tables use get', async t => {
  const { call, env } = fixture(t);
  for (const { name: tool } of env.access.catalog()) {
    const details = await call({ action: 'guide', tool });
    assert.ok(details.examples.length, tool);
    if (tool === 'notebook.studio') {
      assert.ok(details.examples.some(e => e.operation === 'get'));
      assert.ok(!details.examples.some(e => e.operation === 'dataTable'));
    }
  }
});

test('fresh HTTP and stdio clients follow advertised names and resume without changing result text', async t => {
  const { env } = fixture(t);
  const token = 'b'.repeat(64);
  let submissions = 0;
  const server = createServer(createHandler({ token, mcp: createMcpHandler({
    listTools: env.access.catalog, queries: env.queries, submit() { submissions++; throw Error(); },
  }) }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(join(env.home, 'connection.json'), JSON.stringify({ url, token }));
  for (const stdio of [false, true]) {
    const client = new Client({ name: 'offline', version: '1' });
    try {
      await client.connect(stdio ? new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(new URL('../src/stdio.js', import.meta.url))], env: { GAM_HOME: env.home } })
        : new StreamableHTTPClientTransport(new URL(url + '/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + token } } }));
      const name = n => stdio ? n.replace('.', '_') : n;
      const tools = (await client.listTools()).tools;
      const instructions = client.getInstructions();
      for (const n of ['task.get', 'assistant.guide', 'quota.status', 'account.login']) {
        assert.ok(instructions.includes(name(n)));
        assert.ok(tools.some(t => t.name === name(n)));
      }
      assert.ok((await client.getPrompt({ name: 'login' })).messages[0].content.text.includes(name('account.login')));
      assert.ok(tools.find(t => t.name === name('gemini.chat')).description.includes(name('task.get')));
      const studio = tools.find(t => t.name === name('notebook.studio'));
      assert.ok(studio.description.includes(name('notebook.ask')));
      assert.ok(!studio.description.includes(stdio ? 'notebook.ask' : 'notebook_ask'));
      const read = async (tool, args) => JSON.parse((await client.callTool({ name: tool, arguments: args })).content[0].text);
      const guide = name('assistant.guide');
      const status = await read(guide, {});
      assert.equal(status.pools.length, 6);
      const details = await read(guide, { action: 'guide', tool: name('task.get') });
      assert.equal(details.tool, name('task.get'));
      assert.equal((await read(details.tool, details.examples[0])).result, 'task.get');
      const plan = await read(guide, { action: 'recommend', intent: 'image', maxCredits: 0 });
      assert.equal(plan.recommendation.tool, name('flow.image'));
      const file = join(env.home, 'accounts.json');
      const original = readFileSync(file);
      try {
        writeFileSync(file, '{"accounts":"broken"}');
        const broken = await read(guide, { action: 'status' });
        assert.equal(broken.accountState, 'unreadable');
        assert.ok(broken.next.includes(guide));
        assert.doesNotMatch(broken.next, /account[._]login/);
      } finally { writeFileSync(file, original); }
    } finally { await client.close(); }
  }
  assert.equal(submissions, 0);
});
