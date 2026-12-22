import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const usage = [
  'tools [--available]',
  'pool <id> on|off',
  'tool <id> on|off',
  'run <tool> <JSON|->',
  'get <id>',
  'list',
  'cancel <id>',
  'cleanup [--ids <id,id>] [--account <alias>] [--from <time>] [--to <time>] [--apply]',
  'pending [check <id> | release <id> --confirm]',
  'status',
  'help',
].join('\n');

function invalidCommand() {
  return new Error(`Invalid command or arguments. Usage:\n${usage}`);
}

function encodeId(id) {
  if (!id || id === '.' || id === '..') throw invalidCommand();
  return encodeURIComponent(id);
}

async function parseInput(input) {
  let source = input;
  if (input === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    source = Buffer.concat(chunks).toString('utf8');
  }

  try {
    return JSON.parse(source);
  } catch {
    throw new Error('Invalid JSON input.');
  }
}

function dataHome() {
  return path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google AI Maximize',
  ));
}

async function readConnection() {
  const connectionFile = path.join(dataHome(), 'connection.json');

  let connection;
  try {
    connection = JSON.parse(await readFile(connectionFile, 'utf8'));
  } catch {
    throw new Error('Cannot read connection.json. Start Google AI Maximize first.');
  }

  const { url, token } = connection ?? {};
  const port = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
  if (!port || port[0] !== url || Number(port[1]) > 65535 ||
      typeof token !== 'string' || token.match(/^[A-Za-z0-9._~+/-]+=*$/)?.[0] !== token) {
    throw new Error('Invalid connection.json.');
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
    result = cleanupReport(planCleanup(dataHome(), selector), { dryRun: true });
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
    throw new Error('Cannot connect to Google AI Maximize.');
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

export async function runCli(argv) {
  const [command, id, option] = argv;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    if (argv.length > 1) throw invalidCommand();
    const result = { usage };
    console.log(JSON.stringify(result));
    return result;
  }

  if (command === 'cleanup') return cleanup(argv.slice(1));

  let method = 'GET';
  let endpoint;
  let body;
  switch (command) {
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
    case 'list':
      if (argv.length !== 1) throw invalidCommand();
      endpoint = command === 'list' ? '/tasks' : '/' + command;
      break;
    case 'pool':
    case 'tool':
      if (argv.length !== 3 || !['on', 'off'].includes(option)) throw invalidCommand();
      method = 'PUT';
      endpoint = `/${command}s/${encodeId(id)}`;
      body = { enabled: option === 'on' };
      break;
    case 'run':
      if (argv.length !== 3 || !id) throw invalidCommand();
      method = 'POST';
      endpoint = '/tasks';
      body = { tool: id, input: await parseInput(option) };
      break;
    case 'get':
    case 'cancel':
      if (argv.length !== 2) throw invalidCommand();
      method = command === 'cancel' ? 'POST' : 'GET';
      endpoint = `/tasks/${encodeId(id)}${command === 'cancel' ? '/cancel' : ''}`;
      break;
    default:
      throw invalidCommand();
  }

  const connection = await readConnection();
  let result = await request(connection, method, endpoint, body);
  if (command === 'tools' && id === '--available') {
    const held = (result.accounts ?? []).filter(account => account.pending);
    result = { tools: result.tools.filter(tool => tool.effective),
      // Accounts an unresolved submission keeps from sending, and why.
      ...(held.length && { pendingAccounts: held.map(({ id, reason, pending }) => ({ id, reason, ...pending })) }) };
  }
  if (command === 'status') {
    result = {
      ...result,
      mcpUrl: connection.url + '/mcp',
      connectionFile: connection.connectionFile,
    };
  }

  result = redact(result, connection.token);
  console.log(JSON.stringify(result));
  return result;
}
