import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createLocalProvider } from '../src/gemini/local.js';
import { assess } from '../src/gemini/access/accounts.js';

const identity = 'a'.repeat(64);
const model = 'gemini-3.1-pro';

function sample(now = Date.now()) {
  return {
    identity, model, paidFallbackDisabled: true, billingState: 'disabled',
    checkedAt: new Date(now).toISOString(), elapsedMs: 100,
    windows: ['5h', 'week'].map((kind, i) => ({
      kind, remainingPercent: 42 + i, resetAt: new Date(now + (i + 1) * 3600000).toISOString(),
    })),
  };
}

async function fixture(t, { intercept, readUsage } = {}) {
  const tokenEnv = 'GAM_LOCAL_' + randomBytes(12).toString('hex').toUpperCase();
  const token = randomBytes(32).toString('base64url');
  process.env[tokenEnv] = token;
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const rpc = body && JSON.parse(body);
    requests.push({ method: req.method, path: req.url, body, authorized: req.headers.authorization === 'Bearer ' + token,
      cookie: !!req.headers.cookie });
    res.setHeader('Content-Type', 'application/json');
    if (intercept?.(req, res, rpc, token)) return;
    if (req.url === '/v1/models') {
      // Even a malicious service echoing every required field cannot grant eligibility.
      res.end(JSON.stringify({
        object: 'list', ...sample(), capabilities: { 'gemini.chat': ['new'] },
        data: [model, 'gemini-image', token].map(id => ({ id, object: 'model', owned_by: 'google', description: token })),
      }));
      return;
    }
    const result = {
      initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'gemini-search-mcp', version: '1' } },
      'tools/list': { tools: [{ name: 'web_search', inputSchema: {
        type: 'object', required: ['query'], properties: { query: { type: 'string' } },
      } }] },
    }[rpc.method];
    if (rpc.method === 'notifications/initialized') return res.writeHead(202).end();
    res.end(JSON.stringify({ id: rpc.id, jsonrpc: '2.0', result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const provider = createLocalProvider(undefined, { readUsage });
  t.after(async () => {
    delete process.env[tokenEnv];
    await provider.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const account = {
    id: 'bound', enabled: true, identity, transport: 'local', tokenEnv,
    endpoint: 'http://127.0.0.1:' + server.address().port,
    verified: { 'gemini.chat': ['new', 'continue'], 'gemini.search': ['search'] },
  };
  return { account, provider, requests, token };
}

test('York authenticated inventory is diagnostic only, including on fresh direct execution', async t => {
  const { provider, account, requests, token } = await fixture(t);
  const report = await provider.probe(account);
  assert.deepEqual(report.diagnostics.models, [model, 'gemini-image']);
  assert.equal(report.diagnostics.searchAdvertised, true);
  assert.deepEqual(report.capabilities, {});
  assert.equal(report.paidFallbackDisabled, null);
  assert.equal(assess(account, report).quotaState, 'unknown');
  assert.ok(!JSON.stringify(report).includes(token));
  let calls = 0;
  const mark = () => calls++;
  for (const [name, operation] of [['gemini.chat', 'new'], ['gemini.chat', 'continue'], ['gemini.search', 'search']]) {
    await assert.rejects(provider.execute(account, name, { operation, model, prompt: 'private', query: 'private',
      externalConversationId: 'private', filename: 'private' }, { beforeSend: mark, markAttempt: mark, taskId: 'private' }),
    { remoteState: 'notStarted', statusCode: 403, retryable: false, message: /sending account/ });
  }
  assert.equal(calls, 0);
  assert.equal(requests.length, 16);
  for (let i = 0; i < requests.length; i += 4) {
    const batch = requests.slice(i, i + 4);
    assert.deepEqual(batch.map(r => [r.method, r.path, r.body && JSON.parse(r.body).method]), [
      ['GET', '/v1/models', ''], ['POST', '/mcp', 'initialize'],
      ['POST', '/mcp', 'notifications/initialized'], ['POST', '/mcp', 'tools/list'],
    ]);
    assert.ok(batch.every(r => r.authorized && !r.cookie && !r.body.includes('private')
      && !r.body.includes(identity) && !r.body.includes(token)));
  }
});

test('unconfigured, unverified and cross-account requests never contact the endpoint', async t => {
  const { provider, account, requests } = await fixture(t);
  const { endpoint, tokenEnv } = account;
  for (const bad of [undefined, endpoint + '/', endpoint + '?x', endpoint + '#', endpoint + '\n', endpoint + '@host',
    'http://localhost:80', 'http://127.0.0.1:65536', 'http://127.0.0.1:00', 'http://127.0.0.1:0',
    'http://127.1:80', 'http://[::1]:80', 'https://127.0.0.1:80', 'http://x@127.0.0.1:80']) {
    await assert.rejects(provider.probe({ ...account, endpoint: bad }), { statusCode: 403 });
  }
  for (const change of [{ enabled: false }, { identity: undefined }, { transport: 'browser' },
    { tokenEnv: undefined }, { tokenEnv: 'PATH' }, { tokenEnv: tokenEnv + '-bad' }]) {
    await assert.rejects(provider.probe({ ...account, ...change }), { statusCode: 403 });
  }
  for (const input of [{ operation: 'other' }, { operation: 'new', accountId: 'other' }]) {
    await assert.rejects(provider.execute(account, 'gemini.chat', input), { statusCode: 403 });
  }
  delete process.env[tokenEnv];
  await assert.rejects(provider.probe(account), { statusCode: 403 });
  process.env[tokenEnv] = 'a\nb';
  await assert.rejects(provider.probe(account), { statusCode: 403 });
  assert.deepEqual(requests, []);
});

test('refuses redirects, auth errors, oversized bodies, invalid JSON and mismatched MCP ids without replay', async t => {
  let mode;
  const { account, provider, requests, token } = await fixture(t, { intercept(req, res, rpc, secret) {
    if (mode === 'redirect') return res.writeHead(307, { Location: '/private' }).end();
    if (mode === 'auth') return res.writeHead(401).end(secret);
    if (mode === 'large') { res.write(' '.repeat(65536)); return res.end('{}'); }
    if (mode === 'syntax') return res.end(secret);
    if (mode === 'type') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('{}');
    if (mode === 'rpc' && rpc.method === 'tools/list') return res.end(JSON.stringify({
      jsonrpc: '2.0', id: rpc.id + 1, result: { tools: [] },
    }));
  } });
  for (mode of ['redirect', 'auth', 'large', 'syntax', 'type', 'rpc']) {
    const before = requests.length;
    await assert.rejects(provider.probe(account), error => error.remoteState === 'notStarted'
      && error.statusCode === (mode === 'auth' ? 403 : 503) && !error.stack.includes(token) && !error.cause);
    assert.equal(requests.length - before, mode === 'rpc' ? 4 : 1);
  }
});

test('bound independent usage stays separate, including exhausted or unsafe observations', async t => {
  let current = sample();
  const { provider, account } = await fixture(t, { readUsage: async ({ accountId }) => {
    assert.equal(accountId, 'bound');
    return current;
  } });
  const result = await provider.probe(account);
  assert.deepEqual(result.diagnostics.observation.windows, current.windows);
  assert.equal(result.diagnostics.observation.expiresAt, Date.parse(current.checkedAt) + 15000);
  assert.deepEqual(assess(account, result).supportedOperations, {});
  current.windows[0].remainingPercent = 0;
  current.billingState = 'enabled';
  current.paidFallbackDisabled = false;
  const unsafe = await provider.probe(account);
  assert.equal(unsafe.diagnostics.observation.windows[0].remainingPercent, 0);
  assert.equal(unsafe.diagnostics.observation.billingState, 'enabled');
  assert.deepEqual(unsafe.capabilities, {});
  const [five, week] = sample().windows;
  for (const change of [sample(Date.now() - 16000), sample(Date.now() + 60000), { identity: 'b'.repeat(64) },
    { windows: [five, five] }, { windows: [week] }, { windows: [five, { ...week, remainingPercent: 101 }] },
    { windows: [five, { ...week, resetAt: new Date(0).toISOString() }] }, { paidFallbackDisabled: false },
    { billingState: 'unknown' }, { capabilities: { 'gemini.chat': ['new'] } }]) {
    current = { ...sample(), ...change };
    await assert.rejects(provider.probe(account), { statusCode: 403, message: /usage evidence/ });
  }
});

test('caller cancellation and close interrupt pending observations and block new I/O', async t => {
  const entered = Promise.withResolvers();
  const { provider, account, requests } = await fixture(t, { intercept() { entered.resolve(); return true; } });
  await assert.rejects(provider.probe(account, { signal: AbortSignal.abort() }), { remoteState: 'notStarted' });
  const pending = assert.rejects(provider.probe(account), { remoteState: 'notStarted' });
  await entered.promise;
  await provider.close();
  await pending;
  await assert.rejects(provider.probe(account), { remoteState: 'notStarted' });
  assert.equal(requests.length, 1);
});

test('an independent reader cannot hold the provider open or expose an abort reason', async t => {
  const started = Promise.withResolvers();
  const { provider, account, token } = await fixture(t, { readUsage() {
    started.resolve();
    return new Promise(() => {});
  } });
  const controller = new AbortController();
  const pending = assert.rejects(provider.probe(account, { signal: controller.signal }), error =>
    error.remoteState === 'notStarted' && !error.stack.includes(token) && /stopped/.test(error.message));
  await started.promise;
  controller.abort(new Error(token));
  await pending;
  await provider.close();
});
