import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { readInput } from './cli-input.js';
import { loginNotices } from './login-watch.js';
import { dataHome } from './data-home.js';
import { unfinished as pending } from './task-state.js';
import { installer } from './platform.js';

const usage = [
  'login [account]',
  'accounts',
  'alias <id> <中文名>',
  'doctor [--fix service|environment|claude|codex|cursor]',
  'tools [--available]',
  'pool <id> on|off',
  'tool <id> on|off',
  'run <tool> <JSON|-> [--wait [--timeout <seconds>]] [--keep-question-marks]',
  'run <tool> --input <file> [--wait [--timeout <seconds>]]',
  'get <id> [--wait [--timeout <seconds>]]',
  'list [--status <status>] [--tool <name>] [--all]',
  'cancel <id>',
  'cleanup [--ids <id,id>] [--account <alias>] [--from <time>] [--to <time>] [--apply]',
  'pending [check <id> | release <id> --confirm]',
  'status',
  'help [<tool> [<operation>]]',
].join('\n');

const firstSteps = [
  'Google AI Maximize · 第一次使用',
  '1. 重开 AI 客户端，新建对话，说「用 Google AI Maximize 查登录状态，告诉我下一步」。',
  '2. 需要登录时说「登录」，也可在普通终端运行 gmax login。密码和验证码只填在 Google 页面。',
  '3. 登录后说「查六个额度池，告诉我哪些能用」。接着说「请 Gemini 用一句话介绍月球」。',
  '4. 新会话里说「用 Google AI Maximize 找回上次关于月球的回答，不要重新生成」。',
  '连接有问题先运行 gmax doctor 检查。确认服务已停止后，可用 gmax doctor --fix service 启动。',
  '查看示例用 gmax help gemini.chat。以下命令都在前面加 gmax。',
].join('\n');

const statuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'];
const recent = 20;

function invalidCommand() {
  return new Error(`Invalid command or arguments. Usage:\n${usage}`);
}

function encodeId(id) {
  if (!id || id === '.' || id === '..') throw invalidCommand();
  return encodeURIComponent(id);
}

async function readConnection() {
  const connectionFile = path.join(dataHome(), 'connection.json');

  let connection;
  try {
    connection = JSON.parse(await readFile(connectionFile, 'utf8'));
  } catch {
    throw new Error('找不到本机服务，请运行 gmax doctor 检查。服务已停止时用 gmax doctor --fix service 启动。');
  }

  const { url, token } = connection ?? {};
  const port = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
  if (!port || port[0] !== url || Number(port[1]) > 65535 ||
      typeof token !== 'string' || token.match(/^[A-Za-z0-9._~+/-]+=*$/)?.[0] !== token) {
    // Preserve the error message for existing runCli integrations.
    throw Object.assign(new Error('连接信息无效，请在项目目录运行 ' + installer + ' 重启服务。'), {
      cliHint: '连接信息无效，请运行 gmax doctor 检查服务，按提示修复。',
    });
  }
  return { url, token, connectionFile };
}

// Lists the Gemini conversations this service opened; deletes them only with --apply and a range.
async function cleanup(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      ids: { type: 'string' }, account: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      apply: { type: 'boolean' },
    } }));
  } catch {
    throw invalidCommand();
  }
  const selector = {
    ...(values.ids !== undefined && { ids: values.ids.split(',').map(id => id.trim()).filter(Boolean) }),
    ...(values.account !== undefined && { accountId: values.account }),
    ...(values.from !== undefined && { from: values.from }),
    ...(values.to !== undefined && { to: values.to }),
  };
  // Loaded on demand: the other commands only talk to the service.
  const { cleanupReport, parseSelector, planCleanup } = await import('./gemini/cleanup.js');
  parseSelector(selector, { apply: values.apply });
  let result;
  if (values.apply) {
    // The running service holds the account sessions, so it does the deleting.
    const connection = await readConnection();
    result = redact(await request(connection, 'POST', '/conversations/delete', selector), connection.token);
  } else {
    // A dry run only reads the service's local records, whether or not it is running.
    const { annotateAuto, autoCleanupSummary } = await import('./gemini/auto-cleanup.js');
    const home = dataHome();
    // With the automatic sweep on, each line also says whether it is queued and when it is due.
    const plan = annotateAuto(home, planCleanup(home, selector));
    result = cleanupReport(plan, { dryRun: true, ...autoCleanupSummary(home, plan) });
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.summary?.failed) process.exitCode = 1;
  return result;
}

function redact(value, token) {
  if (typeof value === 'string') return value.replaceAll(token, '[redacted]');
  if (Array.isArray(value)) return value.map(item => redact(item, token));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redact(key, token), redact(item, token),
    ]));
  }
  return value;
}

async function request(connection, method, endpoint, body) {
  const { url, token } = connection;
  const data = body === undefined ? undefined : JSON.stringify(body);
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const req = http.request(url + endpoint, {
        method,
        agent: false,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(data === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
          }),
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode,
          text: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.on('error', reject);
      req.end(data);
    });
  } catch {
    throw new Error('本机服务没有响应，请运行 gmax doctor 检查。服务已停止时用 gmax doctor --fix service 启动。');
  }

  if (response.status >= 300 && response.status < 400) {
    throw new Error('Unexpected HTTP redirect.');
  }
  let result;
  try {
    result = JSON.parse(response.text);
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${response.status}).`);
  }

  if (response.status < 200 || response.status >= 300) {
    throw new Error(typeof result?.error === 'string'
      ? redact(result.error, token)
      : `Request failed (HTTP ${response.status}).`);
  }
  return result;
}

function options(args, spec) {
  try {
    return parseArgs({ args, options: spec, allowPositionals: true });
  } catch {
    throw invalidCommand();
  }
}

const waitOptions = { wait: { type: 'boolean' }, timeout: { type: 'string' } };

function waitLimit({ wait, timeout }) {
  if (timeout === undefined) return undefined;
  const seconds = Number(timeout);
  if (!wait || !(seconds > 0)) throw new Error('--timeout 是秒数（大于 0），和 --wait 一起用。');
  return seconds;
}

async function printHelp(tool, operation) {
  const { helpText, suggestTool, toolNames, unknownTool } = await import('./cli-help.js');
  // A short or MCP-style name (chat, gemini_chat) means the same tool here.
  const name = toolNames.includes(tool) ? tool : suggestTool(tool);
  if (!name) throw new Error(unknownTool(tool));
  const alias = [name, name.slice(name.indexOf('.') + 1), name.replaceAll('.', '_')].includes(tool);
  const text = (alias ? '' : `没有工具 ${tool}，下面是 ${name}。\n\n`) + helpText(name, operation)
    .replaceAll('node src/main.js ', 'gmax ').replaceAll('node src/accounts-cli.js list', 'gmax accounts');
  console.log(text);
  return { help: text };
}

async function checkToolName(name) {
  const { toolNames, unknownTool } = await import('./cli-help.js');
  if (!toolNames.includes(name)) throw new Error(unknownTool(name));
}

function taskError(error, id) {
  if (error.message !== 'Task not found') return error;
  return new Error(`Task not found：没有任务号 ${id}。任务号是 run 返回的 id（不是 requestId，也不是 videoId 等对象 ID）；`
    + '用 gmax list 查最近的任务（--all 查全部），并确认 GAM_HOME 和服务用的是同一个目录。');
}

// A local task such as test.echo is done almost at once: show its result without a separate get.
async function settle(connection, task) {
  let current = task;
  for (const pause of [20, 40, 80, 160, 200]) {
    if (!pending(current) || current.queueReason) break;
    await delay(pause);
    try {
      current = await request(connection, 'GET', `/tasks/${encodeId(current.id)}`);
    } catch {
      break;
    }
  }
  return current;
}

// Polls until the task leaves queued/running. Progress goes to stderr; stdout stays one JSON.
async function waitFor(connection, task, seconds) {
  const deadline = seconds === undefined ? Infinity : Date.now() + seconds * 1000;
  const { id } = task;
  let current = task;
  let target = connection;
  let said;
  let pause = 200;
  let failures = 0;
  if (pending(current)) console.error(`任务 ${id} 已提交，等待结果（Ctrl+C 只停止等待，任务继续）。`);
  while (pending(current) && Date.now() < deadline) {
    const note = current.status === 'queued' ? '排队中：' + (current.queueReason ?? '等待开始')
      : current.status === 'running' ? '执行中…' : '结果未知，服务正在后台只读取回，不要重发…';
    if (note !== said) console.error(said = note);
    await delay(Math.max(1, Math.min(pause, deadline - Date.now())));
    pause = Math.min(pause * 1.5, 2000);
    try {
      current = await request(target, 'GET', `/tasks/${encodeId(id)}`);
      failures = 0;
    } catch (error) {
      if (++failures >= 5) {
        throw new Error(`${error.message} 任务 ${id} 可能还在进行，稍后用 gmax get ${id} 查，不要重发。`);
      }
      // A restarted service has a new port and token.
      try { target = await readConnection(); } catch { /* Keep the last one and retry. */ }
    }
  }
  if (pending(current)) {
    console.error(`等了 ${seconds} 秒还没出结果，任务没有取消。继续等：gmax get ${id} --wait`);
    process.exitCode = 2;
  } else if (current.status !== 'succeeded') {
    console.error(current.status === 'interrupted'
      ? current.tool === 'notebook.studio' && current.progress?.ready === true
        ? '下载中断，远端成品已就绪，请用原账号和 progress 中的编号调用 notebook.studio get。'
        : '任务 interrupted：结果未定，看 error 和 progress，不要直接重发。'
      : `任务 ${current.status}。`);
    process.exitCode = 1;
  }
  return current;
}

function print(value, connection) {
  const result = redact(value, connection.token);
  console.log(JSON.stringify(result));
  return result;
}

async function run(args) {
  const [tool, ...rest] = args;
  if (!tool) throw invalidCommand();
  if (rest.includes('--help') || rest.includes('-h') || tool === '--help') {
    return tool === '--help' ? runCli(['help']) : printHelp(tool);
  }
  const { values, positionals } = options(rest, {
    ...waitOptions, input: { type: 'string' }, 'keep-question-marks': { type: 'boolean' },
  });
  const seconds = waitLimit(values);
  await checkToolName(tool);
  if (positionals.length !== (values.input === undefined ? 1 : 0)) {
    if (positionals.length > 1 && positionals[0].startsWith('{')) {
      throw new Error('参数被拆成了好几段：Windows PowerShell 5.1 给程序传参数时会去掉双引号。'
        + '改用管道（参数写 -）或 --input <文件>。');
    }
    throw invalidCommand();
  }
  const input = await readInput({ source: positionals[0], file: values.input,
    keepQuestionMarks: values['keep-question-marks'] });
  const connection = await readConnection();
  let task = await request(connection, 'POST', '/tasks', { tool, input });
  if (values.wait) task = await waitFor(connection, task, seconds);
  else if (pending(task)) task = await settle(connection, task);
  return print(task, connection);
}

async function get(args) {
  const { values, positionals } = options(args, waitOptions);
  if (positionals.length !== 1) throw invalidCommand();
  const [id] = positionals;
  const seconds = waitLimit(values);
  const endpoint = `/tasks/${encodeId(id)}`;
  const connection = await readConnection();
  let task;
  try {
    task = await request(connection, 'GET', endpoint);
  } catch (error) {
    throw taskError(error, id);
  }
  if (values.wait) task = await waitFor(connection, task, seconds);
  return print(task, connection);
}

function summary({ id, tool, input, displayName, accountId, status, createdAt, queueReason, recovery }) {
  return {
    id, tool,
    ...(input?.operation !== undefined && { operation: input.operation }),
    ...(displayName && { displayName }),
    ...(accountId !== undefined && { account: accountId }),
    status,
    // Local time, to the second.
    ...(createdAt !== undefined && { time: new Date(createdAt).toLocaleString('sv-SE') }),
    ...(queueReason !== undefined && { queueReason }),
    ...(recovery !== undefined && { recovery: recovery.state }),
  };
}

async function list(args) {
  const { values, positionals } = options(args, {
    status: { type: 'string' }, tool: { type: 'string' }, all: { type: 'boolean' },
  });
  if (positionals.length) throw invalidCommand();
  if (values.status !== undefined && !statuses.includes(values.status)) {
    throw new Error('--status 只能是 ' + statuses.join(' / '));
  }
  if (values.tool !== undefined) await checkToolName(values.tool);
  const connection = await readConnection();
  const { tasks } = await request(connection, 'GET', '/tasks');
  const matched = tasks.filter(task => (values.status === undefined || task.status === values.status)
    && (values.tool === undefined || task.tool === values.tool));
  const shown = values.all ? matched : matched.slice(0, recent);
  const result = redact({
    tasks: shown.map(summary),
    shown: shown.length,
    matched: matched.length,
    ...(shown.length < matched.length && { hint: `只列最近 ${recent} 条，--all 看全部；gmax get <id> 看详情。` }),
  }, connection.token);
  // One task per line, still a single JSON document.
  const { tasks: rows, ...totals } = result;
  const body = rows.length ? '\n' + rows.map(row => JSON.stringify(row)).join(',\n') + '\n' : '';
  console.log(`{"tasks":[${body}],${JSON.stringify(totals).slice(1)}`);
  return result;
}

export async function runCli(argv) {
  const [command, id, option] = argv;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    if (argv.length > 3) throw invalidCommand();
    if (argv.length > 1) return printHelp(id, option);
    const result = { usage };
    console.log(process.stdout.isTTY ? firstSteps + '\n\n' + usage : JSON.stringify(result));
    return result;
  }

  if (command === 'cleanup') return cleanup(argv.slice(1));
  if (command === 'run') return run(argv.slice(1));
  if (command === 'get') return get(argv.slice(1));
  if (command === 'list') return list(argv.slice(1));

  let method = 'GET';
  let endpoint;
  let body;
  switch (command) {
    case 'doctor': {
      const fix = argv.length === 3 && id === '--fix'
        && ['service', 'environment', 'claude', 'codex', 'cursor'].includes(option);
      if (!fix && argv.length !== 1) throw invalidCommand();
      const { diagnose, repair } = await import('./doctor.js').catch(() => {
        throw Error('诊断组件加载失败，请检查 Node.js 版本并重新运行安装命令。');
      });
      const lines = fix ? await repair(dataHome(), option) : await diagnose(dataHome());
      return console.log(lines.join('\n'));
    }
    case 'accounts':
    case 'alias': {
      if (argv.length !== (command === 'alias' ? 3 : 1)) throw invalidCommand();
      const { manageAccounts, OnboardError } = await import('./gemini/onboard.js');
      try {
        const rows = await manageAccounts(dataHome(), { action: command === 'alias' ? 'alias' : 'list', id, name: option });
        if (!rows) return console.log('已设置本机中文名。原 ID 和历史任务保持不变。');
        return console.log(rows.map(row => (row.displayName ? row.displayName + '（' + row.id + '）' : row.id)
          + (row.enabled ? ' 已启用' : ' 已停用')).join('\n') || '尚未登记账号，运行 gmax login 登录。');
      } catch (error) {
        if (error instanceof OnboardError && /[\u4e00-\u9fff]/.test(error.message)) throw error;
        throw Error('无法处理本机账号，请检查配置、权限和重名，等待其他账号操作结束后再试。');
      }
    }
    case 'login': {
      const { runLogin } = await import('./login-cli.js');
      return runLogin(argv.slice(1));
    }
    case 'tools':
      if (argv.length !== 1 && !(argv.length === 2 && id === '--available')) throw invalidCommand();
      endpoint = '/tools';
      break;
    case 'pending':
      if (argv.length === 1) endpoint = '/pending';
      else if (option && ((id === 'check' && argv.length === 3) || (id === 'release' && argv.length === 4 && argv[3] === '--confirm'))) {
        method = 'POST';
        endpoint = '/pending/' + id;
        body = { taskId: option, ...(id === 'release' && { confirmed: true }) };
      } else throw invalidCommand();
      break;
    case 'status':
      if (argv.length !== 1) throw invalidCommand();
      endpoint = '/status';
      break;
    case 'pool':
    case 'tool':
      if (argv.length !== 3 || !['on', 'off'].includes(option)) throw invalidCommand();
      if (command === 'tool') await checkToolName(id);
      method = 'PUT';
      endpoint = `/${command}s/${encodeId(id)}`;
      body = { enabled: option === 'on' };
      break;
    case 'cancel':
      if (argv.length !== 2) throw invalidCommand();
      method = 'POST';
      endpoint = `/tasks/${encodeId(id)}/cancel`;
      break;
    default:
      throw invalidCommand();
  }

  const connection = await readConnection();
  let result;
  try {
    result = await request(connection, method, endpoint, body);
  } catch (error) {
    throw command === 'cancel' ? taskError(error, id) : error;
  }
  if (command === 'tools' && id === '--available') {
    const held = (result.accounts ?? []).filter(account => account.pending);
    result = { tools: result.tools.filter(tool => tool.effective),
      // Accounts an unresolved submission keeps from sending, and why.
      ...(held.length && { pendingAccounts: held.map(({ displayName, id, reason, pending }) => ({ ...(displayName && { displayName }), id, reason, ...pending })) }) };
  }
  if (command === 'status') {
    const { localAccountStatus } = await import('./doctor.js');
    const accounts = localAccountStatus(dataHome());
    const notices = loginNotices(dataHome()).map(row => {
      const displayName = accounts.find(account => account.id === row.accountId)?.displayName;
      return displayName ? { displayName, ...row } : row;
    });
    result = {
      ...result,
      ...(accounts.length && { accounts }),
      loginNotices: notices,
      mcpUrl: connection.url + '/mcp',
      connectionFile: connection.connectionFile,
    };
  }

  return print(result, connection);
}
