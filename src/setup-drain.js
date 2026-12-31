import { request } from 'node:http';
import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';
import { setupScript, windows } from './platform.js';

// Only these pre-drain sources persist each queued task before scheduling it.
// A 404 alone is not evidence that this compatibility barrier is sufficient.
export function legacyCheckout(root) {
  const known = {
    main: '6e11ba7a04832ce885fea085907635c0035b05c98c3eb52d786aa1181666944e',
    http: '234a8391f41e24bc516b62343adf21440d3feca96fc8f45c7cebf8c994c44a1c',
    tasks: 'a7b6292c2ac34bf26107ee845cad6e24dde1b664c8ffe3106c496c554c69bed3',
    store: '6c3d9a360dcf0db759fcb55046ec35df91a6f1653cf90c8f04093771b335ec3d',
  };
  return Object.entries(known).every(([name, hash]) => createHash('sha256')
    .update(readFileSync(join(root, 'src', name + '.js'), 'utf8').replaceAll('\r\n', '\n')).digest('hex') === hash);
}

// Settles only once its own connection is closed. The stop script runs while this process is
// blocked waiting for it, and takes any connection still open for a client in the middle of something.
export function local({ port, token }, path, pid) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: pid ? 'POST' : 'GET',
      agent: false, signal: AbortSignal.timeout(3500),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, res => {
      const { socket } = res;
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        if ((size += chunk.length) > 64 * 1024 * 1024) res.destroy(Error());
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        let reply;
        try { reply = { code: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) }; }
        catch { return reject(Error()); }
        if (socket.closed) resolve(reply);
        else socket.once('close', () => resolve(reply));
      });
    });
    req.on('error', reject);
    req.end(pid ? JSON.stringify({ pid }) : undefined);
  });
}

async function idle(get) {
  const tasks = await get('/tasks');
  const pending = await get('/pending');
  if (tasks.code !== 200 || pending.code !== 200 || !Array.isArray(tasks.body.tasks)
    || tasks.body.tasks.some(row => !['succeeded', 'failed', 'interrupted', 'cancelled'].includes(row?.status)
      || (row.recovery !== undefined && row.recovery?.state !== 'gaveUp'))
    || !Array.isArray(pending.body.pending) || pending.body.pending.length
    || ('fetching' in pending.body && (!Array.isArray(pending.body.fetching) || pending.body.fetching.length))) throw Error();
}

// Parent owns an exclusive handle to connection.json until stop returns.
export async function drain({ home, root, pid, get, stop, legacy = legacyCheckout }) {
  await idle(get);
  const start = Date.now();
  const { code, body } = await get('/maintenance/drain', pid);
  if (code === 200 && body.drained === true && body.pid === pid) return stop(start);
  if (code !== 404 || body.error !== 'Route not found' || !legacy(root)) throw Error();
  const settings = join(home, 'gemini-auto-cleanup.json');
  if (existsSync(settings) && JSON.parse(readFileSync(settings)).enabled !== false) throw Error();
  const file = join(home, 'tasks.sqlite');
  if (!existsSync(file)) throw Error();
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare("SELECT 1 FROM tasks WHERE json_extract(data,'$.status') IN ('queued','running') LIMIT 1").get()) throw Error();
    await idle(get);
    return await stop(start);
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const home = dataHome();
  try {
    if (process.argv[2] === 'home') {
      const path = join(home, 'mcp-maintenance.lock');
      if (process.argv[3] === 'check' && existsSync(path)) {
        const info = lstatSync(path);
        if (!info.isFile() || info.nlink !== 1 || info.size !== 0) throw Error();
      }
      console.log(home);
    } else {
      const [root, pid, port, stamp] = process.argv.slice(2);
      const { url, token } = JSON.parse(readFileSync(0, 'utf8').trim());
      if (url !== 'http://127.0.0.1:' + port || !/^[a-f0-9]{64}$/.test(token) ||
          !Number.isSafeInteger(+pid) || +pid <= 0) throw Error();
      await drain({ home, root, pid: +pid, get: (path, id) => local({ port, token }, path, id),
        stop(start) {
          const given = ['-Root', root, '-Expected', stamp, '-Since', String(start)];
          const script = fileURLToPath(new URL('../scripts/setup-stop.ps1', import.meta.url));
          const [program, args] = windows
            ? [join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
              ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...given]]
            : setupScript(fileURLToPath(new URL('..', import.meta.url)), 'setup-stop', given);
          const result = spawnSync(program, args, { windowsHide: true, stdio: 'inherit' });
          if (result.status !== 0) throw Error();
        } });
    }
  } catch {
    console.error('无法确认服务空闲或身份一致，请等任务、恢复和登录结束后重试。');
    process.exitCode = 1;
  }
}
