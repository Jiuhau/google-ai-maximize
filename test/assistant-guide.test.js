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
      { id, identity: 'a'.repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    for (const set of [setFlowAccounts, setAiModeAccounts, setStudioAccounts, setFlowMusicAccounts]) set(home, [id]);
  }
  const row = { accountId: id, enabled: true, observedAt: new Date().toISOString(), credits: 20, tier: 'ultra', usable: true };
  const capability = { id, enabled: true, quotaState: 'available', expiresAt: new Date(Date.now() + 14000).toISOString(),
    supportedOperations: { 'gemini.video': ['generate'], 'gemini.chat': ['new'] }, videoSeconds: [10, 15] };
  const gemini = { readQuota: async () => [capability], pendingSubmissions: () => [] };
  const store = createStore(':memory:', [
    ...definitions.map(d => ({ ...d, pool: 'gemini' })),
    ...[createStudioTools, createAiModeTools, createFlowTools, createFlowMusicTools, createNotebookTools]
      .flatMap(create => create(home, gemini)),
  ]);
  const access = onboarding(home, store);
  const queries = createQueries({ home, store, gemini, getTask: async id => ({ id, status: 'completed', result: 'task.get' }) });
  t.after(() => { queries.close(); store.close(); });
  const env = { home, access, store, queries, gemini, logins: { list: () => [] },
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
  row.windows = [{ kind: '5h', remainingPercent: 85 }, { kind: 'week', remainingPercent: 86 }];
  row.estimates = [{ operation: 'report', percent: 95, sufficient: false }];
  for (const accountId of [undefined, row.accountId]) {
    const plan = await recommend({ intent: 'report', pool: 'notebook', maxCredits: 0, accountId });
    assert.equal(plan.recommendation, null);
    assert.match(plan.rejected[0].reason, /额度不足/);
  }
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
