import { timingSafeEqual } from 'node:crypto';

const maxBodyBytes = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, value) {
  const payload = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function checkHeaders(req, token) {
  const distinct = req.headersDistinct;
  for (const name of ['host', 'origin', 'authorization', 'content-type', 'content-length', 'content-encoding']) {
    if (distinct[name]?.length > 1) throw new HttpError(400, 'Duplicate request header');
  }

  const host = `127.0.0.1:${req.socket.localPort}`;
  if (req.headers.host !== host) throw new HttpError(403, 'Invalid Host');
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) {
    throw new HttpError(403, 'Invalid Origin');
  }

  const actual = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(401, 'Unauthorized');
  }
}

async function readJson(req, allowEmpty = false) {
  const length = req.headers['content-length'];
  if (length !== undefined && Number(length) > maxBodyBytes) {
    throw new HttpError(413, 'Request body too large');
  }
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)) {
    throw new HttpError(415, 'Expected application/json');
  }
  const encoding = req.headers['content-encoding'];
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
    throw new HttpError(415, 'Unsupported content encoding');
  }
  if (!allowEmpty && contentType === undefined) throw new HttpError(415, 'Expected application/json');

  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  if (bytes === 0 && allowEmpty) return undefined;
  if (contentType === undefined) throw new HttpError(415, 'Expected application/json');

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, 'Invalid identifier');
  }
}

function requireObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected JSON object');
  }
}

export function createHandler({ store, tasks, mcp, token, pauseForUpdate, signal }) {
  if (typeof token !== 'string' || !token) throw new TypeError('Token is required');

  let draining = false;
  let requests = 0;
  return async function handle(req, res) {
    requests++;
    res.setHeader('Cache-Control', 'no-store');
    try {
      checkHeaders(req, token);
      const path = req.url;
      const method = req.method;
      if (path === '/maintenance/drain' && method === 'POST' && pauseForUpdate) {
        if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.origin !== undefined) {
          throw new HttpError(403, 'Local installer only');
        }
        const body = await readJson(req);
        requireObject(body);
        if (Object.keys(body).length !== 1 || !Number.isSafeInteger(body.pid) || body.pid <= 0) {
          throw new HttpError(400, 'Expected process id');
        }
        // No await between the final checks and closing admission, including requests
        // already reading a body or waiting on another handler on a reused socket.
        let resume;
        if (!draining && !signal?.aborted && requests === 1 && body.pid === process.pid) {
          try { resume = pauseForUpdate(); } catch { /* Fail closed without exposing local state. */ }
        }
        if (typeof resume !== 'function') throw new HttpError(409, 'Service busy');
        draining = true;
        const expired = () => {
          signal?.removeEventListener('abort', stop);
          resume();
          draining = false;
        };
        const timer = setTimeout(expired, 60_000);
        timer.unref();
        function stop() { clearTimeout(timer); }
        signal?.addEventListener('abort', stop, { once: true });
        return json(res, 200, { drained: true, pid: process.pid });
      }
      if (draining) throw new HttpError(503, '服务正在更新，请稍后再试。');
      if (path === '/mcp') {
        const body = method === 'POST' || method === 'PUT' ? await readJson(req) : undefined;
        await mcp(req, res, body);
        return;
      }

      const preference = /^\/(pools|tools)\/([^/?#]+)$/.exec(path);
      const task = /^\/tasks\/([^/?#]+)(\/cancel)?$/.exec(path);
      let result;
      if (method === 'GET' && path === '/status') {
        result = { status: 'ok' };
      } else if (method === 'GET' && path === '/tools') {
        result = await tasks.describe();
      } else if (method === 'PUT' && preference) {
        const body = await readJson(req);
        requireObject(body);
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean');
        const kind = preference[1] === 'pools' ? 'pool' : 'tool';
        const id = decodeId(preference[2]);
        const available = await store.describe();
        const current = (kind === 'pool' ? available.pools : available.tools).find(item => item.id === id);
        if (!current) {
          throw new HttpError(404, `${kind} not found`);
        }
        if (current.enabled !== body.enabled) tasks.setEnabled(kind, id, body.enabled);
        result = await tasks.describe();
      } else if (method === 'POST' && path === '/tasks') {
        const body = await readJson(req);
        requireObject(body);
        if (typeof body.tool !== 'string' || !body.tool || !Object.hasOwn(body, 'input')) {
          throw new HttpError(400, 'tool and input are required');
        }
        try {
          result = await tasks.submit(body.tool, body.input);
        } catch (error) {
          if (Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600) {
            throw new HttpError(error.statusCode, error.message);
          }
          throw error;
        }
      } else if (method === 'POST' && path === '/conversations/delete') {
        // For the local cleanup command. Deliberately not a tool, so MCP cannot reach it.
        const body = await readJson(req);
        requireObject(body);
        try {
          result = await tasks.removeConversations(body);
        } catch (error) {
          if (Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600) {
            throw new HttpError(error.statusCode, error.message);
          }
          throw error;
        }
      } else if (method === 'GET' && path === '/pending') {
        const fetching = tasks.lostReplies?.() ?? [];
        result = { pending: tasks.pendingSubmissions(), ...(fetching.length && { fetching }) };
      } else if (method === 'POST' && (path === '/pending/check' || path === '/pending/release')) {
        // Local maintenance like cleanup: no tool or MCP call leads here.
        const body = await readJson(req);
        requireObject(body);
        if (typeof body.taskId !== 'string' || !body.taskId) throw new HttpError(400, 'taskId is required');
        const release = path.endsWith('release');
        if (release && body.confirmed !== true) throw new HttpError(400, '放开账号前请先核对，并加 --confirm');
        try {
          result = release ? await tasks.releasePending(body.taskId) : await tasks.checkPending(body.taskId);
        } catch (error) {
          if (Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600) {
            throw new HttpError(error.statusCode, error.message);
          }
          throw error;
        }
      } else if (method === 'GET' && path === '/tasks') {
        result = { tasks: await tasks.list() };
      } else if (method === 'GET' && task && !task[2]) {
        result = await tasks.getTask(decodeId(task[1]));
        if (result == null) throw new HttpError(404, 'Task not found');
      } else if (method === 'POST' && task?.[2]) {
        await readJson(req, true);
        result = await tasks.cancel(decodeId(task[1]));
        if (result == null) throw new HttpError(404, 'Task not found');
      } else {
        throw new HttpError(404, 'Route not found');
      }

      json(res, 200, result);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Internal server error';
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      if (!req.readableEnded) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      json(res, status, { error: message });
    } finally {
      // A large result may still be flushing after the handler has returned.
      if (res.writableFinished || res.destroyed || res.closed) requests--;
      else res.once('close', () => { requests--; });
    }
  };
}
