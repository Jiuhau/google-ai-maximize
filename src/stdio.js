import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { dataHome } from './data-home.js';
import { installer } from './platform.js';

const requestLimit = 1024 * 1024;
const responseLimit = 4 * 1024 * 1024;
const unavailable = 'Google AI Maximize 服务未连接，请用 gmax doctor 核对服务和客户端接入。缺少命令时在项目目录运行 ' + installer + '，再重新连接 MCP。';
const methods = new Set([
  'initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call',
  'prompts/list', 'prompts/get', 'resources/list', 'resources/templates/list', 'resources/read',
]);

export async function readConnection(file) {
  const handle = await open(file, 'r');
  let connection;
  try {
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > 16384) throw Error();
    connection = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
  const { url, token } = connection;
  const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
  if (!match || match[0] !== url || Number(match[1]) > 65535 ||
      typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || token.length !== 64) {
    throw Error();
  }
  return { port: Number(match[1]), token };
}

export async function forward(connection, message, version, signal = AbortSignal.timeout(10000)) {
  const data = JSON.stringify(message);
  const length = Buffer.byteLength(data);
  if (length > requestLimit) throw Error();
  const headers = {
    authorization: 'Bearer ' + connection.token,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'content-length': length,
  };
  if (version && message.method !== 'initialize') headers['mcp-protocol-version'] = version;

  const { body, status } = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: connection.port, path: '/mcp', method: 'POST',
      agent: false, headers, signal,
    }, res => {
      res.on('error', reject);
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.destroy();
        return reject(Error());
      }
      let bytes = 0;
      const chunks = [];
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > responseLimit) res.destroy(Error());
        else chunks.push(chunk);
      });
      res.on('end', () => {
        if (!Object.hasOwn(message, 'id') && res.statusCode !== 202 && res.statusCode !== 200) {
          reject(Error());
        } else {
          resolve({ body: Buffer.concat(chunks), status: res.statusCode });
        }
      });
    });
    req.on('error', reject);
    req.end(data);
  });

  if (!Object.hasOwn(message, 'id')) return;
  const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (reply?.jsonrpc !== '2.0' || reply.id !== message.id ||
      Object.hasOwn(reply, 'result') === Object.hasOwn(reply, 'error') ||
      (status !== 200 && (status < 400 || !Object.hasOwn(reply, 'error'))) ||
      JSON.stringify(reply).includes(connection.token)) throw Error();
  return reply;
}

// Reserve double underscores for escaped names. The mapping depends only on
// the original name, so adding/removing a colliding tool cannot retarget a cache.
function exposedName(name) {
  if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.exec(name)?.[0] === name && name.length <= 64) {
    return name.replaceAll('.', '_');
  }
  return 'gam__' + createHash('sha256').update(name).digest('hex').slice(0, 59);
}

// References in service prose can precede discovery or refer to a disabled
// tool. This vocabulary only formats text; it never authorizes a tool call.
const references = new Set([
  'account.login', 'assistant.guide', 'task.get', 'task.search', 'artifact.manage',
  'quota.status', 'quota.estimate', 'quota.usage', 'workflow.run', 'test.echo',
  'gemini.chat', 'gemini.search', 'gemini.research', 'gemini.analyze', 'gemini.image',
  'gemini.video', 'gemini.music', 'gemini.canvas', 'gemini.slides', 'gemini.learning',
  'gemini.agent', 'gemini.schedule', 'gemini.podcast', 'aimode.search',
  'aistudio.generate', 'aistudio.video', 'aistudio.speech', 'aistudio.music',
  'aistudio.transcribe', 'aistudio.image', 'flowmusic.song', 'flow.video', 'flow.image',
  'flow.upscale', 'flow.edit', 'flow.extend', 'notebook.manage', 'notebook.sources',
  'notebook.ask', 'notebook.studio',
]);

const reference = name => references.has(name) ? exposedName(name) : name;

function guidance(value) {
  // Match whole tokens. Keep domains, URLs, paths and longer filenames intact.
  return value.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s，。；、）]+|[\w./\\:@?&#=%+~-]+/gi, reference);
}

// Only service-authored fields carry guidance. Example payloads, account
// names, identifiers, and arbitrary strings are never interpreted as prose.
function guideText(text) {
  try {
    const guide = JSON.parse(text);
    if (!guide || typeof guide !== 'object' || Array.isArray(guide)) return text;
    formatGuide(guide);
    return JSON.stringify(guide);
  } catch {
    // Preserve unrecognized reply formats from a different service version.
    return text;
  }
}

function formatGuide(guide) {
  function format(row, fields) {
    if (!row || typeof row !== 'object') return;
    for (const key of fields) {
      if (typeof row[key] === 'string') row[key] = guidance(row[key]);
    }
  }
  format(guide, ['description', 'constraints', 'usage', 'next', 'login', 'check', 'wait', 'table', 'pending', 'recovery']);
  if (guide.tool) guide.tool = reference(guide.tool);
  describeSchema(guide.inputSchema);
  for (const sample of guide.examples ?? []) {
    if (sample?.tool) sample.tool = reference(sample.tool);
  }
  if (guide.recommendation) {
    const plan = guide.recommendation;
    plan.tool = reference(plan.tool);
    format(plan, ['why', 'usage', 'prerequisite']);
    for (const mode of plan.researchModes ?? []) format(mode, ['reason']);
  }
  for (const item of guide.rejected ?? []) {
    item.tool = reference(item.tool);
    format(item, ['reason']);
  }
  for (const pool of guide.pools ?? []) {
    format(pool, ['next']);
    for (const key of ['listed', 'disabled']) {
      if (Array.isArray(pool[key])) pool[key] = pool[key].map(reference);
    }
    for (const account of pool.accounts ?? []) format(account, ['next']);
  }
}

function describeSchema(schema) {
  if (!schema || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description' && typeof value === 'string') schema[key] = guidance(value);
    else describeSchema(value);
  }
}

async function fetchTools(connection, version, { timeout = 10000, localOnly = false } = {}) {
  const tools = [];
  const names = new Map();
  const cursors = new Set();
  const signal = AbortSignal.timeout(Math.max(1, Math.floor(timeout)));
  let probePending = false;
  let supportsReplay = true;
  let cursor;
  let size = 0;
  do {
    const reply = await forward(connection, {
      jsonrpc: '2.0', id: randomUUID(), method: 'tools/list',
      ...((localOnly || cursor !== undefined) && { params: {
        ...(localOnly && { _meta: { 'gam/localList': true } }),
        ...(cursor !== undefined && { cursor }),
      } }),
    }, version, signal);
    if (reply.error) return { error: reply.error };
    if (!Array.isArray(reply.result?.tools)) throw Error();
    probePending ||= reply.result._meta?.['gam/probePending'] === true;
    supportsReplay &&= reply.result._meta?.['gam/replayOnly'] === true;
    for (const tool of reply.result.tools) {
      if (typeof tool?.name !== 'string' || !tool.name || !tool.inputSchema) throw Error();
      const alias = exposedName(tool.name);
      if (names.has(alias)) throw Error();
      names.set(alias, tool.name);
      const exposed = { ...tool, name: alias };
      if (typeof exposed.description === 'string') exposed.description = guidance(exposed.description);
      describeSchema(exposed.inputSchema);
      size += Buffer.byteLength(JSON.stringify(exposed));
      if (size > responseLimit) throw Error();
      tools.push(exposed);
    }
    cursor = reply.result.nextCursor;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 15) throw Error();
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return { tools, names, probePending, supportsReplay };
}

async function* readLines(input) {
  let chunks = [];
  let bytes = 0;
  let oversized = false;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk);
    let start = 0;
    while (start < buffer.length) {
      const end = buffer.indexOf(10, start);
      const part = buffer.subarray(start, end === -1 ? buffer.length : end);
      bytes += part.length;
      if (bytes > requestLimit) {
        oversized = true;
        chunks = [];
      } else if (!oversized) chunks.push(part);
      if (end === -1) break;
      yield oversized ? null : Buffer.concat(chunks);
      chunks = [];
      bytes = 0;
      oversized = false;
      start = end + 1;
    }
  }
  if (bytes) yield oversized ? null : Buffer.concat(chunks);
}

export async function runBridge({
  input = process.stdin, output = process.stdout,
  home = dataHome(),
  pollDelay = () => 90000 + Math.random() * 60000,
  pendingInterval = 1000,
  pendingWindow = 15000,
  discoveryWindow = 5000,
  callTimeout = 75000,
} = {}) {
  const file = resolve(home, 'connection.json');
  // Only retain mappings actually shown to this client, never background discoveries.
  const exposed = new Map();
  let version;
  let initialized = false;
  let fingerprint;
  let listed = false;
  let pendingUntil;
  let pendingNextAt;
  let timer;
  let polling;
  let stopped = false;
  const calls = new Set();

  async function send(message) {
    if (!output.write(JSON.stringify(message) + '\n')) await once(output, 'drain');
  }

  async function refresh(connection, timeout) {
    const listing = await fetchTools(connection, version, { timeout });
    if (listing.error) return listing;
    if (listing.probePending) {
      pendingUntil ??= performance.now() + pendingWindow;
      pendingNextAt = performance.now() + pendingInterval;
    } else {
      pendingUntil = undefined;
      pendingNextAt = undefined;
    }
    const signature = JSON.stringify([...listing.tools].sort((a, b) =>
      a.name.localeCompare(b.name)));
    const changed = fingerprint !== undefined && fingerprint !== signature;
    fingerprint = signature;
    if (changed && initialized && listed) {
      await send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
    return listing;
  }

  function schedule() {
    clearTimeout(timer);
    if (stopped || !initialized || fingerprint === undefined) return;
    const now = performance.now();
    const pending = pendingUntil !== undefined && pendingNextAt < pendingUntil && now < pendingUntil;
    timer = setTimeout(() => {
      polling = (async () => {
        if (!pending) pendingUntil = undefined;
        const timeout = pending ? pendingUntil - performance.now() : 10000;
        if (timeout <= 0) return;
        // Advance even on errors so a failed request never causes a tight retry loop.
        if (pending) pendingNextAt = performance.now() + pendingInterval;
        try { await refresh(await readConnection(file), Math.min(10000, timeout)); } catch { /* Retry on next scheduled activity. */ }
      })().finally(() => {
        polling = undefined;
        schedule();
      });
    }, pending ? Math.max(0, pendingNextAt - now) : pollDelay());
    timer.unref();
  }

  async function discover(connection, deadline, target) {
    let listing = await refresh(connection, Math.max(1, deadline - performance.now()));
    while (listing.probePending && !listing.names.has(target) &&
      pendingNextAt < deadline && pendingNextAt < pendingUntil) {
      await delay(Math.max(0, pendingNextAt - performance.now()));
      const remaining = Math.min(deadline, pendingUntil) - performance.now();
      if (remaining <= 0) break;
      pendingNextAt = performance.now() + pendingInterval;
      try {
        const next = await refresh(connection, remaining);
        if (next.error) break;
        listing = next;
      } catch {
        break;
      }
    }
    return listing;
  }

  try {
    for await (const line of readLines(input)) {
      clearTimeout(timer);
      await polling;
      clearTimeout(timer);
      try {
        let message;
        try {
          if (line === null) throw Error();
          message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
        } catch {
          await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid or oversized JSON line' } });
          continue;
        }
        if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') continue;
        const expectsReply = Object.hasOwn(message, 'id');
        if (expectsReply && typeof message.id !== 'string' && typeof message.id !== 'number' && message.id !== null) continue;
        const fail = async (code, text) => {
          if (expectsReply) await send({ jsonrpc: '2.0', id: message.id, error: { code, message: text } });
        };
        if (!methods.has(message.method)) {
          await fail(-32601, 'Method not found');
          continue;
        }
        if (!expectsReply && message.method !== 'notifications/initialized') continue;
        try {
          const connection = await readConnection(file);
          if (message.method === 'tools/list' && message.params?._meta?.['gam/localList'] === true) {
            // Never seed ordinary polling, pending discovery, replay aliases or
            // change notifications with a partial diagnostic snapshot.
            const listing = await fetchTools(connection, version, { localOnly: true });
            await send({ jsonrpc: '2.0', id: message.id,
              ...(listing.error ? { error: listing.error } : { result: { tools: listing.tools } }) });
            continue;
          }
          if (message.method === 'tools/list' || message.method === 'tools/call') {
            if (pendingUntil !== undefined && performance.now() >= pendingUntil) pendingUntil = undefined;
            const firstList = message.method === 'tools/list' && !listed;
            const isCall = message.method === 'tools/call';
            const listing = firstList || isCall
              ? await discover(connection, performance.now() + discoveryWindow, isCall ? message.params?.name : undefined)
              : await refresh(connection);
            if (listing.error) {
              await send({ jsonrpc: '2.0', id: message.id, error: listing.error });
              continue;
            }
            if (message.method === 'tools/list') {
              for (const [alias, name] of listing.names) {
                if (exposed.has(alias) && exposed.get(alias) !== name) throw Error();
              }
              await send({
                jsonrpc: '2.0', id: message.id,
                result: {
                  tools: listing.tools,
                  ...(listing.probePending ? { _meta: { 'gam/probePending': true } } : {}),
                },
              });
              for (const [alias, name] of listing.names) exposed.set(alias, name);
              listed = true;
              continue;
            }
            const alias = message.params?.name;
            const original = listing.names.get(alias);
            const previous = exposed.get(alias);
            if (original && (!previous || previous === original)) {
              message.params = { ...message.params, name: original };
            } else if (!original && previous && listing.probePending) {
              // Missing only because a probe is still running: the service waits for it and decides.
              message.params = { ...message.params, name: previous };
            } else {
              const key = message.params?.arguments?.requestId;
              if (original || !previous || !listing.supportsReplay ||
                  typeof key !== 'string' || !key.trim() || key.length > 128) {
                await fail(-32602, 'Tool unavailable');
                continue;
              }
              message.params = { ...message.params, name: previous,
                _meta: { ...message.params._meta, 'gam/replayOnly': true } };
            }
          }
          if (message.method === 'tools/call') {
            // Clients send calls in parallel. The name is settled, so a slow submission must not
            // hold up the lines after it; replies carry their own id and may arrive in any order.
            const call = forward(connection, message, version, AbortSignal.timeout(callTimeout))
              .then(reply => {
                if (message.params.name === 'assistant.guide') {
                  for (const block of reply.result?.content ?? []) {
                    if (block.type === 'text') block.text = guideText(block.text);
                  }
                }
                if (reply.error?.message === 'Tool unavailable: ' + message.params.name) {
                  reply.error.message = 'Tool unavailable: ' + reference(message.params.name);
                }
                return send(reply);
              }, () => fail(-32000, unavailable + ' 若已提交或结果不明，用 task_get 或 task_search 查询，切勿重发。'))
              .catch(() => {}).then(() => calls.delete(call));
            calls.add(call);
            continue;
          }
          const reply = await forward(connection, message, version, AbortSignal.timeout(10000));
          if (message.method === 'initialize' && reply?.result) {
            if (reply.result.instructions) reply.result.instructions = guidance(reply.result.instructions);
            version = reply.result.protocolVersion;
            if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version)) throw Error();
            reply.result.capabilities = {
              ...reply.result.capabilities,
              tools: { ...reply.result.capabilities?.tools, listChanged: true },
            };
          }
          if (message.method === 'prompts/get' && message.params?.name === 'login') {
            for (const item of reply?.result?.messages ?? []) {
              if (item.content?.type === 'text') {
                item.content.text = item.content.text.replace('google_ai_maximize 的 account.login 一次',
                  'google_ai_maximize 的 account_login 一次');
              }
            }
          }
          if (message.method === 'notifications/initialized') initialized = true;
          if (expectsReply) await send(reply);
        } catch {
          await fail(-32000, unavailable);
        }
      } finally {
        schedule();
      }
    }
  } finally {
    stopped = true;
    clearTimeout(timer);
    await polling;
    await Promise.all(calls);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.on('error', () => process.exit(1));
  try {
    await runBridge();
  } catch {
    process.exitCode = 1;
  }
}
