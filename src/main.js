import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runCli } from './cli.js';
import { createStore } from './store.js';
import { echoTool } from './tools/echo.js';
import { createTasks } from './tasks.js';
import { createMcpHandler } from './mcp.js';
import { createHandler } from './http.js';

function writeConnection(home, connection) {
  const file = path.join(home, 'connection.json');
  const temporary = path.join(home, `connection-${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(connection) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function serve() {
  const home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google AI Maximize',
  ));
  mkdirSync(home, { recursive: true });

  const lock = new DatabaseSync(path.join(home, 'instance-lock.sqlite'));
  let store;
  let tasks;
  let server;
  try {
    // SQLite releases this transaction even when the process terminates unexpectedly.
    lock.exec('BEGIN EXCLUSIVE');
    store = createStore(path.join(home, 'tasks.sqlite'), [echoTool]);
    store.interrupt();
    tasks = createTasks(store, home);
    const mcp = createMcpHandler({
      listTools: store.listTools,
      submit: tasks.submit,
      getTask: tasks.getTask,
    });
    const token = randomBytes(32).toString('hex');
    server = http.createServer(createHandler({ store, tasks, mcp, token }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeConnection(home, { url: `http://127.0.0.1:${server.address().port}`, token });

    let stop;
    let fail;
    try {
      await new Promise((resolve, reject) => {
        stop = resolve;
        fail = reject;
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        server.once('error', fail);
      });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      server.off('error', fail);
    }
  } finally {
    // Stop accepting requests, settle the tasks, then close persistence and release the lock.
    try {
      const closed = server?.listening ? new Promise((resolve) => server.close(resolve)) : undefined;
      try {
        await tasks?.close();
      } finally {
        await closed;
      }
    } finally {
      try {
        store?.close();
      } finally {
        lock.close();
      }
    }
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'serve') {
    await serve();
  } else {
    await runCli(args);
  }
} catch (error) {
  console.error(error.message ?? String(error));
  process.exitCode = 1;
}
