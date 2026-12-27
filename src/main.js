import { watchLogins } from './login-watch.js';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { runCli } from './cli.js';
import { listenLoopback } from './listen.js';
import { dataHome, ignoredHome } from './data-home.js';

async function writeConnection(home, connection) {
  const file = path.join(home, 'connection.json');
  const temporary = path.join(home, `connection-${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(connection) + '\n', { mode: 0o600, flag: 'wx' });
    // Windows refuses to replace a file that a client is reading at that moment.
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(temporary, file);
        break;
      } catch (error) {
        if (attempt >= 50 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await delay(20);
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function serve() {
  const [
    { DatabaseSync },
    { createStore },
    { echoTool },
    { createTasks },
    { createMcpHandler },
    { createHandler },
    { createGemini },
    { createProvider },
    { createStudioTools },
    { createAiModeTools },
    { createFlowMusicTools },
    { createFlowTools },
    { createNotebookTools },
    { createQueries },
    { onboarding, loginTool },
    { watchAutoCleanup },
  ] = await Promise.all([
    import('node:sqlite'),
    import('./store.js'),
    import('./tools/echo.js'),
    import('./tasks.js'),
    import('./mcp.js'),
    import('./http.js'),
    import('./gemini/index.js'),
    import('./gemini/provider.js'),
    import('./aistudio.js'),
    import('./aimode.js'),
    import('./flowmusic.js'),
    import('./flow.js'),
    import('./notebook.js'),
    import('./queries.js'),
    import('./login-tool.js'),
    import('./gemini/auto-cleanup.js'),
  ]);
  const home = dataHome();
  mkdirSync(home, { recursive: true });

  const lock = new DatabaseSync(path.join(home, 'instance-lock.sqlite'));
  let store;
  let tasks;
  let gemini;
  let queries;
  let autoCleanup;
  let logins;
  let server;
  try {
    // SQLite releases this transaction even when the process terminates unexpectedly.
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (error.errcode === 5 || error.errcode === 6) {
        throw new Error('Google AI Maximize 已在此数据目录运行，请使用现有服务。');
      }
      throw error;
    }
    gemini = createGemini(home, createProvider(home));
    store = createStore(path.join(home, 'tasks.sqlite'), [echoTool, ...gemini.tools, ...createStudioTools(home, gemini),
      ...createAiModeTools(home, gemini), ...createFlowMusicTools(home, gemini),
      ...createFlowTools(home, gemini), ...createNotebookTools(home, gemini)]);
    store.interrupt();
    const access = onboarding(home, store);
    tasks = createTasks(store, home, gemini, access);
    tasks.watchPending();
    // Deletes the conversations this service opened once they are done with, if that is turned on.
    autoCleanup = watchAutoCleanup(home, tasks.removeConversations);
    logins = watchLogins(home, store, gemini);
    queries = createQueries({ home, getTask: tasks.getTask, store, gemini, logins });
    queries.tools.push(loginTool(home, { rehearse: process.env.GAM_LOGIN_REHEARSAL === '1' }));
    const mcp = createMcpHandler({
      listTools: access.catalog,
      submit: tasks.submit,
      getTask: tasks.getTask,
      queries,
    });
    const token = randomBytes(32).toString('hex');
    server = http.createServer(createHandler({ store, tasks, mcp, token }));
    await listenLoopback(server);
    const url = `http://127.0.0.1:${server.address().port}`;
    await writeConnection(home, { url, token });
    console.error('Google AI Maximize 已就绪。');
    console.error(`MCP 地址 ${url}/mcp`);
    console.error(`连接文件 ${path.join(home, 'connection.json')}`);
    const ignored = ignoredHome();
    if (ignored) console.error(`旧数据目录 ${ignored} 里也有账号，本次没有读取；要用它请把 GAM_HOME 设成这个路径。`);
    console.error('保持此终端运行。在另一个终端执行 node src/main.js status 查看连接信息，按 Ctrl+C 停止服务。');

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
      // A call that is only waiting must not hold up the shutdown.
      logins?.close();
      autoCleanup?.close();
      queries?.close();
      const closed = server?.listening ? new Promise((resolve) => server.close(resolve)) : undefined;
      try {
        try {
          tasks?.close();
        } finally {
          // Abort probes awaited by in-flight requests before waiting for their sockets.
          await gemini?.close();
        }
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
  } else if (['accounts', 'doctor', 'alias'].includes(args[0])) {
    // Node 24 emits this warning at the first SQLite import, including transitive imports.
    const emit = process.emitWarning;
    process.emitWarning = function (warning, type, ...rest) {
      if (type === 'ExperimentalWarning' && warning === 'SQLite is an experimental feature and might change at any time') return;
      return emit.call(this, warning, type, ...rest);
    };
    try { await import('node:sqlite'); }
    finally { process.emitWarning = emit; }
    await runCli(args);
  } else {
    await runCli(args);
  }
} catch (error) {
  console.error(error.message ?? String(error));
  process.exitCode = 1;
}
