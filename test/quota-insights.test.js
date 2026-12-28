import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createStore } from '../src/store.js';
import { createMcpHandler } from '../src/mcp.js';
import { createQueries } from '../src/queries.js';
import { estimateQuota, makeQuotaInsights } from '../src/quota-insights.js';

test('MCP lists and calls two read-only tools with SQLite receipts and no submission', async t => {
  const store = createStore(':memory:', []);
  const queries = makeQuotaInsights({ store });
  const handle = createMcpHandler({ queries, listTools: async () => [] });
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    await handle(req, res, data ? JSON.parse(data) : {});
  });
  const client = new Client({ name: 'fixture', version: '1' });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    server.close();
    store.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + server.address().port + '/mcp')));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name), ['quota.estimate', 'quota.usage']);
  assert.ok(tools.every(t => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
  const call = async (name, input) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text);
  const quote = await call('quota.estimate', { tool: 'flow_video', durationSeconds: 12, resolution: '720p', count: 2 });
  assert.equal(quote.estimate, 120);
  assert.equal(quote.maxCredits, 30);
  assert.ok(quote.exceedsCap && quote.requiresQuote);
  assert.equal(store.list().length, 0);

  const createdAt = new Date().toISOString();
  const save = (id, tool, result, fields) => store.save({ id, tool, requestId: id, accountId: 'demo',
    createdAt, status: 'succeeded', input: { prompt: 'private-text' }, result, ...fields });
  save('one', 'flow.video', { creditsReceipt: 5 });
  save('one', 'flow.video', { creditsReceipt: 6, creditsCharged: 88, creditsQuoted: 100 },
    { attempts: [{ accountId: 'old-demo' }] });
  save('two', 'flow.video', { creditsCharged: 15, creditsBefore: 20, creditsAfter: 5 });
  save('three', 'flowmusic.song', { tokensSpent: 72, creditsSpent: 6 }, { input: { operation: 'remix' } });
  save('four', 'flowmusic.song', { creditsSettled: false, creditsSpent: 0, tokensSpent: 60 });
  save('five', 'notebook.studio', { windows: [{ remainingPercent: 4 }] }, { input: { operation: 'slides' } });
  save('six', 'gemini.image', {}, { input: { operation: 'get' } });
  save('seven', 'flow.video', { creditsReceipt: 0 }, { accountId: 'demo2' });
  const report = await call('quota.usage', { period: 'week', groupBy: ['pool'] });
  assert.deepEqual(report.totals, { tasks: 7, succeeded: 7, billed: 3, missing: 3, notStarted: 0, pending: 0, free: 1,
    actual: { flowCredits: 6, musicTokens: 72, musicCredits: 6 } });
  assert.equal(report.groups.length, 4);
  assert.doesNotMatch(JSON.stringify(report), /private-text|old-demo|requestId|prompt/);
  const single = await call('quota.usage', { accountId: 'demo', pool: 'flow', tool: 'flow_video' });
  assert.equal(single.groups[0].tasks, 2);
  assert.equal(single.groups[0].missing, 1);
  assert.equal(store.list().length, 7);
});

test('local estimates explain pricing, caps, missing facts and tier-specific limits', () => {
  assert.equal(estimateQuota('flow.video').estimate, 5);
  assert.deepEqual(estimateQuota('flow.video', { model: 'veo-3.1-lite', count: 3 }).range, [15, 30]);
  assert.equal(estimateQuota('flow.video', { model: 'veo-3.1-lite', tier: 'pro' }).estimate, 10);
  assert.equal(estimateQuota('flow.video', { model: 'veo-3.1-lite', durationSeconds: 5 }).estimate, null);
  assert.equal(estimateQuota('flow.edit').estimate, null);
  assert.equal(estimateQuota('flow.edit', { durationSeconds: 12 }).estimate, 60);
  assert.equal(estimateQuota('flow.extend').estimate, 12);
  assert.equal(estimateQuota('flow.upscale', { resolution: '4K', maxCredits: 0 }).exceedsCap, true);
  assert.equal(estimateQuota('flow.upscale').maxCredits, 60);
  assert.equal(estimateQuota('flow.image').estimate, 0);
  assert.equal(estimateQuota('flowmusic.song', { operation: 'extend' }).estimate, 5);
  assert.equal(estimateQuota('flowmusic.song', { operation: 'stems' }).estimate, 0);
  assert.equal(estimateQuota('notebook.sources', { operation: 'researchStart' }).costType, 'window');
  assert.equal(estimateQuota('notebook.studio', { operation: 'report' }).estimate, null);
  assert.equal(estimateQuota('gemini.chat').costType, 'window');
  assert.equal(estimateQuota('aistudio.video').estimate, null);
  assert.equal(estimateQuota('unknown.tool').costType, 'unknown');
});

test('local calendar, Monday, exclusive end and strict filters', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2026, 11, 30, 12) });
  const store = { list: () => [27, 28, 29, 30, 31].map(day => ({ tool: 'flow.video',
    id: String(day), createdAt: new Date(2026, 11, day).toISOString(), status: 'failed',
    remoteState: day === 30 ? 'notStarted' : 'unknown' })) };
  const [estimate, usage] = makeQuotaInsights({ store }).tools;
  const stats = async input => JSON.parse((await usage.call(input)).content[0].text).totals;
  assert.equal((await stats({})).notStarted, 1);
  assert.equal((await stats({ period: 'week' })).tasks, 4);
  const custom = await stats({ from: '2026-12-28', to: '2026-12-30' });
  assert.equal(custom.tasks, 2);
  assert.equal(custom.actual.flowCredits, null);
  for (const input of [{ from: '2026-12-32' }, { period: 'custom' }, { groupBy: ['pool', 'pool'] },
    { from: '2026-12-29', to: '2026-12-28' }, { prompt: 'private-text' }]) {
    await assert.rejects(usage.call(input), { code: -32602 });
  }
  await assert.rejects(estimate.call({ tool: 'flow.video', count: 0 }), { code: -32602 });
  await assert.rejects(estimate.call({ tool: 'flow.video', prompt: 'private-text' }), { code: -32602 });
});

test('status preserves old rows, accounts for stale data, login, reset and shutdown', async t => {
  const now = Date.parse('2026-12-28T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const windows = [{ kind: 'week', remainingPercent: 92, resetAt: new Date(now + 5000).toISOString() }];
  const rows = [{ id: 'demo', enabled: true, usable: true, windows },
    { id: 'old', enabled: true, usable: true, cached: true, windows },
    { id: 'login', enabled: true, reason: 'LOGIN_REQUIRED: 请登录' }];
  let reads = 0;
  const store = {
    describe: () => ({ pools: [{ id: 'notebook', enabled: true }], tools: [{ id: 'notebook.ask', pool: 'notebook' }] }),
    isToolEnabled: () => true,
    getTool: () => ({ poolQuota: async () => { reads++; return rows; } }),
  };
  const q = createQueries({ store });
  const { insights, pools } = await q.readQuota({ pool: 'notebook', noBrowser: true });
  assert.equal(reads, 1);
  assert.deepEqual(pools.notebook.accounts[0].windows, windows);
  assert.equal(insights.notebook.unit, '%');
  const [current, old, login] = insights.notebook.accounts;
  assert.equal(current.resetInSeconds.week, 5);
  assert.equal(current.availability, 'available');
  assert.equal(old.availability, 'unknown');
  assert.match(login.availabilityReason, /登录/);
  rows.length = 0;
  assert.match((await q.readQuota({ pool: 'notebook' })).insights.notebook.nextStep, /登录/);
  await assert.rejects(q.readQuota({ pool: 'other' }), { code: -32602 });
  q.close();
  await assert.rejects(q.readQuota({ pool: 'notebook' }), { name: 'AbortError' });
  assert.equal(reads, 2);
});

test('restrictions and reset times are derived locally, without fetching more balances', async t => {
  const now = +new Date(2026, 11, 28, 12);
  t.mock.timers.enable({ apis: ['Date'], now });
  const pools = ['flow', 'flowmusic', 'aimode', 'aistudio'];
  const rows = {
    flow: { creditsRefreshAt: '2026-12-28 12:01:00', credits: 60, stale: true },
    flowmusic: { credits: 4 },
    aimode: { paused: { until: '2026-12-28 12:02:00' } },
    aistudio: {},
  };
  const store = {
    describe: () => ({ pools: pools.map(id => ({ id, enabled: true })), tools: pools.map(id => ({ id, pool: id })) }),
    getTool: id => ({ poolAccounts: () => [{ id: 'demo', enabled: true, ...rows[id] }] }),
  };
  const q = createQueries({ store });
  const info = async pool => (await q.readQuota({ pool })).insights[pool].accounts[0];
  const flow = await info('flow');
  assert.equal(flow.resetInSeconds.credits, 60);
  assert.equal(flow.availability, 'unknown');
  assert.equal((await info('flowmusic')).availability, 'unavailable');
  assert.equal((await info('aimode')).resetInSeconds.pause, 120);
  assert.equal((await info('aistudio')).availability, 'unknown');
  assert.equal(estimateQuota('aimode.search', { operation: 'get' }).costType, 'free');
  assert.equal(estimateQuota('flowmusic.song', { count: 3 }).estimate, null);
  q.close();
});

test('Notebook uses only one explicit account, fresh Google estimates and no browser', async t => {
  const now = Date.parse('2026-12-28T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const item = (operation, percent, sufficient = true) => ({ operation, percent, sufficient });
  const row = { id: 'demo', enabled: true, usable: true, observedAt: new Date(now).toISOString(),
    estimates: [{ ...item('slides', 8.5, false), extra: 'private-text' }, item('ask', 0.125),
      item('researchDeep', 12), item('researchFast', 3), item('report', 1), item('report', 2),
      item('video', 0), item('quiz', 101), item('audio', Infinity), item('mindMap', 5, 1), item('unknown', 5)] };
  let reads = 0;
  const store = {
    describe: () => ({ pools: [{ id: 'notebook', enabled: true }], tools: [{ id: 'notebook.ask', pool: 'notebook' }] }),
    isToolEnabled: () => true,
    getTool: () => ({ poolQuota: async (signal, id, noBrowser) => {
      assert.ok(signal && noBrowser);
      assert.equal(id, 'demo');
      reads++;
      return [row];
    } }),
  };
  const q = createQueries({ store });
  const [tool] = makeQuotaInsights({ readQuota: q.readQuota }).tools;
  const call = async input => JSON.parse((await tool.call(input)).content[0].text);
  const slides = { tool: 'notebook.studio', operation: 'slides' };
  assert.match((await call(slides)).reason, /quota.status/);
  await call({ tool: 'flow.video', accountId: 'demo' });
  await call({ tool: 'notebook.studio', operation: 'get', accountId: 'demo' });
  assert.equal(reads, 0);
  const price = await call({ ...slides, accountId: 'demo' });
  assert.equal(reads, 1);
  assert.equal(price.estimate, 8.5);
  assert.equal(price.sufficient, false);
  assert.equal(price.estimates.length, 4);
  assert.doesNotMatch(JSON.stringify(price), /private-text/);
  assert.match(price.reason, /非实扣/);
  const query = { pool: 'notebook', accountId: 'demo', noBrowser: true };
  const result = await q.readQuota(query);
  assert.deepEqual(result.pools.notebook.accounts[0].estimates, price.estimates);
  assert.equal((await call({ tool: 'notebook_ask', accountId: 'demo' })).estimate, 0.125);
  const research = { tool: 'notebook.sources', operation: 'researchStart', accountId: 'demo' };
  assert.equal((await call({ ...research, mode: 'deep' })).estimate, 12);
  assert.equal((await call({ ...research, mode: 'fast' })).estimate, 3);
  assert.equal((await call({ ...slides, operation: 'report', accountId: 'demo' })).estimate, null);
  row.cached = true;
  assert.match((await call({ ...slides, accountId: 'demo' })).reason, /过期/);
  row.cached = false;
  t.mock.timers.tick(20001);
  assert.equal((await q.readQuota(query)).pools.notebook.accounts[0].estimates, undefined);
  assert.equal((await call({ ...slides, accountId: 'demo' })).estimate, null);
  q.close();
});
