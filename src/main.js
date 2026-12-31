import { watchLogins } from './login-watch.js';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
    { makeQuotaInsights },
    { makeHistory },
    { makeWorkflow },
    { makeAssistant },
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
    import('./quota-insights.js'),
    import('./history.js'),
    import('./workflow.js'),
    import('./assistant.js'),
  ]);
  const home = dataHome();
  mkdirSync(home, { recursive: true });

  const lock = new DatabaseSync(path.join(home, 'instance-lock.sqlite'));
  const lifetime = new AbortController();
  // Last registered, first closed. Drain sockets after probes stop but before releasing SQLite.
  const cleanup = new AsyncDisposableStack();
  let store;
  let drained;
  cleanup.defer(() => lock.close());
  cleanup.defer(() => store?.close());
  cleanup.defer(() => drained);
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
    const gemini = createGemini(home, createProvider(home));
    cleanup.defer(() => gemini.close());
    store = createStore(path.join(home, 'tasks.sqlite'), [echoTool, ...gemini.tools, ...createStudioTools(home, gemini),
      ...createAiModeTools(home, gemini), ...createFlowMusicTools(home, gemini),
      ...createFlowTools(home, gemini), ...createNotebookTools(home, gemini)]);
    store.interrupt();
    const access = onboarding(home, store);
    const tasks = createTasks(store, home, gemini, access);
    cleanup.defer(() => tasks.close());
    tasks.watchPending();
    // Deletes the conversations this service opened once they are done with, if that is turned on.
    let autoCleanup = watchAutoCleanup(home, tasks.removeConversations);
    cleanup.defer(() => autoCleanup.close());
    let logins = watchLogins(home, store, gemini);
    cleanup.defer(() => logins.close());
    const queries = createQueries({ home, getTask: tasks.getTask, store, gemini, logins });
    cleanup.defer(() => queries.close());
    queries.tools.push(loginTool(home, { rehearse: process.env.GAM_LOGIN_REHEARSAL === '1' }));
    const env = { home, store, tasks, gemini, logins, access, queries, readQuota: queries.readQuota };
    if (typeof env.readQuota !== 'function') throw Error('缺少额度查询组件，请重新运行安装命令更新。');
    const modules = [];
    let workflow;
    for (const make of [makeQuotaInsights, makeHistory, makeWorkflow, makeAssistant]) {
      const feature = make(env);
      if (make === makeWorkflow) workflow = feature;
      cleanup.defer(() => feature.close?.());
      modules.push(feature);
      for (const tool of feature.tools) {
        if (store.getTool(tool.name) || queries.tools.some(other => other.name === tool.name)) {
          throw Error('MCP 工具重复注册。');
        }
        queries.tools.push(tool);
      }
    }
    // The bridge may disconnect before a login launcher or export has finished.
    let calls = 0;
    let updating = false;
    queries.tools = queries.tools.map(tool => ({
      ...tool,
      async call(input, signal, requestId) {
        lifetime.signal.throwIfAborted();
        if (updating) throw Error('服务正在更新，请稍后再试。');
        calls++;
        try {
          return await tool.call(input, AbortSignal.any([lifetime.signal, signal]), requestId);
        } finally {
          calls--;
        }
      },
    }));
    for (const feature of modules) await feature.start?.();
    const mcp = createMcpHandler({
      listTools: access.catalog,
      submit: tasks.submit,
      getTask: tasks.getTask,
      queries,
    });
    const token = randomBytes(32).toString('hex');
    function pauseForUpdate() {
      // Include login probes and workers still closing after an aborted request.
      if (calls || workflow.isBusy() !== false || process.getActiveResourcesInfo().includes('ProcessWrap')) return;
      if (!tasks.pauseForUpdate()) return;
      updating = true;
      autoCleanup.close();
      logins.close();
      return () => {
        logins = watchLogins(home, store, gemini);
        autoCleanup = watchAutoCleanup(home, tasks.removeConversations);
        tasks.resumeAfterUpdate();
        updating = false;
      };
    }
    const server = http.createServer(createHandler({ store, tasks, mcp, token, signal: lifetime.signal,
      pauseForUpdate: process.argv[3] === '--supervised' ? pauseForUpdate : undefined }));
    cleanup.defer(() => {
      if (server.listening) drained = new Promise(resolve => server.close(resolve));
      lifetime.abort();
    });
    await listenLoopback(server);
    const url = `http://127.0.0.1:${server.address().port}`;
    await writeConnection(home, { url, token });
    console.error('Google AI Maximize 已就绪。');
    console.error(`MCP 地址 ${url}/mcp`);
    console.error(`连接文件 ${path.join(home, 'connection.json')}`);
    const ignored = ignoredHome();
    if (ignored) console.error(`旧数据目录 ${ignored} 里也有账号，本次没有读取；要用它请把 GAM_HOME 设成这个路径。`);
    console.error('保持此终端运行。在另一个终端执行 gmax status 查看连接信息，按 Ctrl+C 停止服务。');

    let stop;
    let fail;
    try {
      await new Promise((resolve, reject) => {
        stop = resolve;
        fail = reject;
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        server.once('error', fail);
        // Windows ends a supervised service together with its supervisor. Elsewhere the
        // supervisor holds the other end of this pipe open, and its closing says the same.
        // Node.js hands a child its pipe as a socket. Anything else was not opened by a supervisor.
        if (process.argv[3] === '--supervised' && process.platform !== 'win32') {
          const input = fstatSync(0);
          if (input.isSocket() || input.isFIFO()) process.stdin.once('end', stop).once('error', stop).resume();
        }
      });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      server.off('error', fail);
    }
  } finally {
    await cleanup.disposeAsync();
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'serve') {
    await serve();
  } else if (['accounts', 'doctor', 'alias', 'login'].includes(args[0])) {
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
  console.error(error.cliHint ?? error.message ?? String(error));
  process.exitCode = 1;
}
