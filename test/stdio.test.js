import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const token = 'a'.repeat(64);
const tool = name => ({ name, description: name, inputSchema: { type: 'object' } });

async function fixture(t, { fastPoll = false, fastPending = false } = {}) {
  // Test data and service are isolated from any installed GAM instance.
  const root = join(process.cwd(), 'test');
  const home = await mkdtemp(join(root, '.stdio-'));
  const state = { tools: [tool('test.echo')], calls: [], requests: [] };
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/mcp');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    state.requests.push(msg);
    if (state.oversized) {
      res.writeHead(200).end('x'.repeat(4 * 1024 * 1024 + 1));
      return;
    }
    if (state.unavailable) {
      res.writeHead(503).end();
      return;
    }
    if (state.redirect) {
      res.writeHead(302, { location: '/forbidden' }).end();
      return;
    }
    if (!Object.hasOwn(msg, 'id')) {
      res.writeHead(202).end();
      return;
    }
    let result;
    let error;
    switch (msg.method) {
      case 'initialize':
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fake', version: '1' } };
        break;
      case 'tools/list':
        state.probeStarted ??= Date.now();
        if (state.probeDelay !== undefined && Date.now() - state.probeStarted >= state.probeDelay) {
          state.tools = [tool('test.echo'), tool('gemini.chat')];
          state.pending = false;
        }
        result = { tools: state.tools, _meta: {
          ...(state.pending && { 'gam/probePending': true }),
          ...(state.supportsReplay && { 'gam/replayOnly': true }),
        } };
        break;
      case 'tools/call':
        state.calls.push(msg.params);
        if (msg.params.arguments?.hold) await state.hold;
        if (state.callDelay) await delay(state.callDelay);
        result = { content: [{ type: 'text', text: 'ok' }] };
        break;
      case 'resources/list': result = { resources: [{ uri: 'tasks:///1', name: 'task' }] }; break;
      case 'resources/templates/list': result = { resourceTemplates: [{ uriTemplate: 'tasks:///{id}', name: 'task' }] }; break;
      case 'resources/read':
        if (msg.params.uri === 'tasks:///missing') error = { code: -32002, message: 'Task not found', data: { uri: msg.params.uri } };
        else result = { contents: [{ uri: msg.params.uri, text: state.leak ? token : 'task' }] };
        break;
      case 'ping': result = {}; break;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const connect = (address = url, key = token) => writeFile(join(home, 'connection.json'), JSON.stringify({ url: address, token: key }));
  await connect();
  const args = fastPoll
    ? ['--input-type=module', '-e', "import { runBridge } from './src/stdio.js'; await runBridge({ pollDelay: () => 30 });"]
    : fastPending
      ? ['--input-type=module', '-e', "import { runBridge } from './src/stdio.js'; await runBridge({ pendingInterval: 30, pendingWindow: 300, discoveryWindow: 120, callTimeout: 150 });"]
      : ['src/stdio.js'];
  const child = spawn(process.execPath, args, { env: { ...process.env, GAM_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const replies = [];
  let wake;
  lines.on('line', line => {
    assert.ok(!line.includes(token));
    replies.push(JSON.parse(line));
    wake?.();
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  async function take(predicate) {
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const index = replies.findIndex(predicate);
      if (index !== -1) return replies.splice(index, 1)[0];
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 100);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    assert.fail('Missing reply: ' + JSON.stringify(replies));
  }
  let id = 0;
  async function rpc(method, params) {
    const current = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }) + '\n');
    return take(reply => reply.id === current);
  }
  function notify(method) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 1500);
    await exited;
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.ok(!stderr.includes(token));
    await rm(home, { recursive: true, force: true });
  });
  const initialize = async () => {
    const reply = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(reply.result.capabilities.tools.listChanged, true);
    notify('notifications/initialized');
  };
  return { state, rpc, initialize, take, connect, child, url };
}

test('discovers dynamic tools, handles collisions and checks stale calls', async t => {
  const { state, rpc, initialize, take } = await fixture(t);
  await initialize();
  assert.deepEqual((await rpc('tools/list')).result.tools.map(t => t.name), ['test_echo']);
  state.tools.push(tool('gemini.chat'), tool('gemini_chat'), tool('gemini.search'));
  const listing = (await rpc('tools/list')).result.tools;
  const names = listing.map(t => t.name);
  assert.equal(names[1], 'gemini_chat');
  assert.match(names[2], /^gam__[a-f0-9]{59}$/);
  assert.equal(new Set(names).size, 4);
  await take(reply => reply.method === 'notifications/tools/list_changed');
  const args = { operation: 'new', prompt: 'hello', requestId: 'one' };
  assert.ok((await rpc('tools/call', { name: names[1], arguments: args })).result);
  assert.deepEqual(state.calls[0], { name: 'gemini.chat', arguments: args });
  state.tools = [tool('gemini_chat'), tool('gemini.search')];
  assert.equal((await rpc('tools/call', { name: names[1], arguments: args })).error.code, -32602);
  assert.equal(state.calls.length, 1);
  assert.ok((await rpc('tools/call', { name: names[2], arguments: {} })).result);
  assert.equal(state.calls[1].name, 'gemini_chat');
  state.tools = [];
  assert.equal((await rpc('tools/call', { name: 'gemini_search' })).error.code, -32602);
  assert.deepEqual((await rpc('tools/list')).result.tools, []);
  assert.equal(state.calls.length, 2);
});

test('hidden lookups need a disclosed alias, a valid key and replay-only support', async t => {
  const { state, rpc, initialize } = await fixture(t);
  state.supportsReplay = true;
  await initialize();
  await rpc('tools/list');
  state.tools = [tool('gemini.chat')];
  const call = (name, requestId) => rpc('tools/call', { name, arguments: { requestId } });
  for (const key of [undefined, '', ' ', 7, 'x'.repeat(129)]) {
    assert.equal((await call('test_echo', key)).error.code, -32602);
  }
  // A preflight saw chat but the client never received that listing.
  state.tools = [];
  assert.equal((await call('gemini_chat', 'valid')).error.code, -32602);
  assert.equal(state.calls.length, 0);
  assert.ok((await call('test_echo', 'valid')).result);
  assert.deepEqual(state.calls, [{
    name: 'test.echo', arguments: { requestId: 'valid' }, _meta: { 'gam/replayOnly': true },
  }]);
});

test('a tool missing only while a probe runs is submitted for the service to decide', async t => {
  const { state, rpc, initialize } = await fixture(t, { fastPending: true });
  state.supportsReplay = true;
  state.tools = [tool('test.echo'), tool('gemini.chat')];
  await initialize();
  await rpc('tools/list');
  state.tools = [tool('test.echo')];
  state.pending = true;
  assert.ok((await rpc('tools/call', { name: 'gemini_chat', arguments: { requestId: 'one' } })).result);
  assert.deepEqual(state.calls, [{ name: 'gemini.chat', arguments: { requestId: 'one' } }]);
});

test('idle connection sends change notification when live schema changes', async t => {
  const { state, rpc, initialize, take } = await fixture(t, { fastPoll: true });
  await initialize();
  await rpc('tools/list');
  state.tools = [{ ...tool('test.echo'), inputSchema: { type: 'object', required: ['text'] } }];
  await take(reply => reply.method === 'notifications/tools/list_changed');
  assert.deepEqual((await rpc('tools/list')).result.tools[0].inputSchema.required, ['text']);
});

test('resources, templates, errors, invalid connection and redirect', async t => {
  const { state, rpc, initialize, connect, url, child, take } = await fixture(t);
  await initialize();
  assert.equal((await rpc('resources/list')).result.resources[0].uri, 'tasks:///1');
  assert.equal((await rpc('resources/templates/list')).result.resourceTemplates[0].uriTemplate, 'tasks:///{id}');
  assert.equal((await rpc('resources/read', { uri: 'tasks:///1' })).result.contents[0].text, 'task');
  assert.deepEqual((await rpc('resources/read', { uri: 'tasks:///missing' })).error,
    { code: -32002, message: 'Task not found', data: { uri: 'tasks:///missing' } });
  state.leak = true;
  assert.equal((await rpc('resources/read', { uri: 'tasks:///1' })).error.code, -32000);
  state.redirect = true;
  assert.equal((await rpc('tools/list')).error.code, -32000);
  state.redirect = false;
  const count = state.requests.length;
  await connect(url.replace('127.0.0.1', 'localhost'));
  assert.equal((await rpc('tools/list')).error.code, -32000);
  await connect(url, 'invalid');
  assert.equal((await rpc('tools/list')).error.code, -32000);
  assert.equal(state.requests.length, count);
  await connect();
  state.unavailable = true;
  assert.equal((await rpc('tools/list')).error.code, -32000);
  state.unavailable = false;
  state.oversized = true;
  assert.equal((await rpc('tools/list')).error.code, -32000);
  state.oversized = false;
  child.stdin.write('x'.repeat(1024 * 1024 + 1) + '\n');
  assert.equal((await take(reply => reply.id === null)).error.code, -32700);
  assert.ok((await rpc('ping')).result);
});

test('slow probe returns partial first list and discovers Gemini on same connection', async t => {
  const { state, rpc, initialize, take } = await fixture(t);
  state.pending = true;
  state.probeDelay = 6200;
  await initialize();
  const start = Date.now();
  const first = await rpc('tools/list');
  assert.deepEqual(first.result.tools.map(t => t.name), ['test_echo']);
  assert.equal(first.result._meta['gam/probePending'], true);
  assert.ok(Date.now() - start < 5600, 'initial discovery must be bounded');
  await take(reply => reply.method === 'notifications/tools/list_changed');
  const discovered = await rpc('tools/list');
  assert.deepEqual(discovered.result.tools.map(t => t.name), ['test_echo', 'gemini_chat']);
  const count = state.requests.filter(r => r.method === 'tools/list').length;
  await delay(1200);
  assert.equal(state.requests.filter(r => r.method === 'tools/list').length, count);
});

test('probe finishes inside initial discovery and persistent pending refresh is bounded', async t => {
  const { state, rpc, initialize, take } = await fixture(t, { fastPending: true });
  state.pending = true;
  state.probeDelay = 60;
  await initialize();
  const result = await rpc('tools/list');
  assert.deepEqual(result.result.tools.map(t => t.name), ['test_echo', 'gemini_chat']);
  assert.equal(result.result._meta, undefined);
  state.probeDelay = undefined;
  state.pending = true;
  state.tools = [tool('test.echo')];
  await rpc('tools/list');
  await take(reply => reply.method === 'notifications/tools/list_changed');
  await delay(450);
  const count = state.requests.filter(r => r.method === 'tools/list').length;
  assert.ok(count > 4);
  await delay(200);
  assert.equal(state.requests.filter(r => r.method === 'tools/list').length, count);
});

test('actual tool call permits slow response and is sent exactly once', async t => {
  const { state, rpc, initialize } = await fixture(t);
  state.callDelay = 10500;
  await initialize();
  const reply = await rpc('tools/call', { name: 'test_echo', arguments: { text: 'hello' } });
  assert.ok(reply.result);
  assert.equal(state.calls.length, 1);
});

test('a slow call does not hold up parallel calls, and replies survive the end of input', async t => {
  const { state, rpc, initialize, take, child } = await fixture(t);
  await initialize();
  await rpc('tools/list');
  const held = Promise.withResolvers();
  state.hold = held.promise;
  const write = (id, args) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'test_echo', arguments: args } }) + '\n');
  try {
    write('slow', { hold: true });
    write('quick', {});
    assert.ok((await take(reply => reply.id === 'slow' || reply.id === 'quick')).id === 'quick');
    assert.ok((await rpc('tools/list')).result);
    child.stdin.end();
  } finally { held.resolve(); }
  assert.ok((await take(reply => reply.id === 'slow')).result);
  assert.equal(state.calls.length, 2);
});

test('timed out real tool call is never retried', async t => {
  const { state, rpc, initialize } = await fixture(t, { fastPending: true });
  state.callDelay = 250;
  await initialize();
  const reply = await rpc('tools/call', { name: 'test_echo', arguments: { text: 'hello' } });
  assert.equal(reply.error.code, -32000);
  await delay(200);
  assert.equal(state.calls.length, 1);
});

test('pending preflight waits for requested capability but never calls a missing tool', async t => {
  const { state, rpc, initialize } = await fixture(t, { fastPending: true });
  state.pending = true;
  state.probeDelay = 60;
  await initialize();
  assert.ok((await rpc('tools/call', { name: 'gemini_chat', arguments: { operation: 'new' } })).result);
  assert.equal(state.calls.length, 1);
  state.probeDelay = undefined;
  state.pending = true;
  state.tools = [tool('test.echo')];
  assert.equal((await rpc('tools/call', { name: 'gemini_chat' })).error.code, -32602);
  assert.equal(state.calls.length, 1);
});
