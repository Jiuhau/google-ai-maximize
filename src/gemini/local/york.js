import { request } from 'node:http';

// Public, authenticated metadata only. See docs/local-provider.md for the pinned API.
const version = '2025-06-18';
const models = new Set([
  ...['3.6-flash', '3.5-flash-lite', '3.1-pro', '3.8-flash', '3.7-flash', '4-argon']
    .flatMap(id => ['gemini-' + id, 'gemini-' + id + '-thinking']),
  'gemini-image', 'gemini-music', 'gemini-video', 'gemini-canvas',
]);
const maxBytes = 64 * 1024;

export class LocalError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.statusCode = statusCode;
    this.remoteState = 'notStarted';
    this.retryable = false;
  }
}

function localConnection(account) {
  const { endpoint, tokenEnv, identity } = account ?? {};
  const port = typeof endpoint === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint)?.[1];
  if (account?.transport !== 'local' || account.enabled !== true || !port || Number(port) > 65535
      || typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity)
      || typeof tokenEnv !== 'string' || !/^GAM_LOCAL_[A-Za-z0-9_]{1,100}$/.test(tokenEnv)) {
    throw new LocalError('Local Gemini endpoint or account binding unavailable.', 403);
  }
  const token = process.env[tokenEnv];
  if (!token || !/^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/.test(token)) {
    throw new LocalError('Local Gemini authorization unavailable.', 403);
  }
  return { port: Number(port), token };
}

function invalid() {
  throw new LocalError('Local Gemini metadata unavailable or malformed.');
}

function metadata({ port, token }, signal, rpc) {
  signal.throwIfAborted();
  const body = rpc && JSON.stringify(rpc);
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Accept-Encoding': 'identity' };
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
    if (rpc.method !== 'initialize') headers['MCP-Protocol-Version'] = version;
  }
  // A private one-use agent, numeric destination and fixed paths. No global
  // fetch dispatcher, proxy, redirect handling, cookies, retries or URL joining.
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', family: 4, port, agent: false, signal, headers,
      method: rpc ? 'POST' : 'GET', path: rpc ? '/mcp' : '/v1/models',
      maxHeaderSize: 8192,
    }, async res => {
      try {
        const notification = rpc?.method === 'notifications/initialized';
        if (res.statusCode === 401 || res.statusCode === 403) {
          throw new LocalError('Local Gemini authorization rejected.', 403);
        }
        if (res.statusCode !== (notification ? 202 : 200)
            || (res.headers['content-encoding'] ?? 'identity') !== 'identity'
            || Number(res.headers['content-length']) > maxBytes
            || (!notification && !/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] ?? ''))) invalid();
        const chunks = [];
        let count = 0;
        for await (const chunk of res) {
          count += chunk.length;
          if (count > maxBytes || notification) invalid();
          chunks.push(chunk);
        }
        if (!res.complete) invalid();
        signal.throwIfAborted();
        if (notification) return resolve();
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!value || value.error !== undefined || (rpc && (value.jsonrpc !== '2.0' || value.id !== rpc.id))) invalid();
        resolve(rpc ? value.result : value);
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function inspectYork(account, signal) {
  const connection = localConnection(account);
  const list = await metadata(connection, signal);
  if (list.object !== 'list' || !Array.isArray(list.data) || !list.data.length || list.data.length > 128) invalid();
  const ids = new Set();
  for (const row of list.data) {
    if (row?.object !== 'model' || row.owned_by !== 'google' || typeof row.id !== 'string' || ids.has(row.id)) invalid();
    ids.add(row.id);
  }
  const known = [...ids].filter(id => models.has(id)).sort();
  if (!known.length) invalid();

  const rpc = (method, id, params = {}) => metadata(connection, signal, { jsonrpc: '2.0', id, method, params });
  const hello = await rpc('initialize', 1, {
    protocolVersion: version, capabilities: {}, clientInfo: { name: 'google-ai-maximize', version: '0.1.0' },
  });
  if (hello?.protocolVersion !== version || hello.serverInfo?.name !== 'gemini-search-mcp'
      || !hello.capabilities?.tools) invalid();
  await rpc('notifications/initialized');
  const page = await rpc('tools/list', 2);
  if (!Array.isArray(page?.tools) || page.nextCursor !== undefined) invalid();
  const search = page.tools.filter(tool => tool?.name === 'web_search');
  const schema = search[0]?.inputSchema;
  const searchAdvertised = search.length === 1 && schema?.type === 'object'
    && schema.properties?.query?.type === 'string' && Array.isArray(schema.required)
    && schema.required.length === 1 && schema.required[0] === 'query';
  return { models: known, searchAdvertised };
}
