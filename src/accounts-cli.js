import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { manageAccounts, OnboardError } from './gemini/onboard.js';

const usage = 'Usage: accounts-cli.js list | add <alias> --browser <unique-label> [--profile 0] | direct-check <alias> | direct-add <alias> | check <alias> | enable <alias> | disable <alias> | tasks-connect <alias> | tasks-reset <alias> | prioritize <alias> | accept <alias> <tool> <operation> --record <reference> | revoke <alias> <tool> <operation>';

async function confirmAcceptance(scope) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const challenge = 'ACCEPT ' + randomBytes(4).toString('hex');
    const answer = await reader.question(
      '用户登记的验收结论（服务尚未实测）\n' + JSON.stringify(scope, null, 2)
      + '\n请核对该账号和整个具体操作的独立原生功能、独立额度、专项额度与无额外收费记录。'
      + '\n确认登记请输入 ' + challenge + '，其他输入取消。\n',
      { signal: AbortSignal.timeout(300000) });
    return answer === challenge;
  } finally { reader.close(); }
}

export async function runAccountsCli(args, {
  home,
  stdout = console.log, stderr = console.error, open, inspect, probeModes, directProvider, confirm = confirmAcceptance,
  connectTasks,
} = {}) {
  try {
    let command;
    try {
      const { positionals, values, tokens } = parseArgs({
        args, allowPositionals: true, tokens: true,
        options: { browser: { type: 'string' }, profile: { type: 'string' }, record: { type: 'string' } },
      });
      const [action, id, name, operation] = positionals;
      const options = tokens.filter(token => token.kind === 'option');
      const add = action === 'add' && positionals.length === 2 && values.browser
        && !values.record && new Set(options.map(token => token.name)).size === options.length;
      const list = action === 'list' && positionals.length === 1 && !options.length;
      const manage = ['direct-check', 'direct-add', 'check', 'enable', 'disable', 'prioritize', 'tasks-connect', 'tasks-reset'].includes(action)
        && positionals.length === 2 && !options.length;
      const accept = action === 'accept' && positionals.length === 4 && options.length === 1 && values.record;
      const revoke = action === 'revoke' && positionals.length === 4 && !options.length;
      if (!add && !list && !manage && !accept && !revoke) throw new Error();
      command = { action, id, name, operation, ...values };
    } catch {
      throw new OnboardError(usage);
    }
    // tasks-connect works on the dedicated login, whose data directory the login command defaults to.
    const fallback = command.action === 'tasks-connect' ? 'Google AI Maximize Direct' : 'Google AI Maximize';
    home ??= path.resolve(process.env.GAM_HOME || path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), fallback));
    stdout(JSON.stringify(await manageAccounts(home, command,
      { open, inspect, probeModes, directProvider, confirm, connectTasks }), null, 2));
    return 0;
  } catch (error) {
    stderr(error instanceof OnboardError ? error.message : 'Local account management failed.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runAccountsCli(process.argv.slice(2));
}
