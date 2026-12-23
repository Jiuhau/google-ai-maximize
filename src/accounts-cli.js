import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { manageAccounts, OnboardError } from './gemini/onboard.js';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { setStudioAccount } from './aistudio.js';
import { runStudioSetup } from './aistudio-setup.js';
import { dataHome } from './data-home.js';

const usage = 'Usage: accounts-cli.js list | add <alias> --browser <unique-label> [--profile 0] | direct-check <alias> | direct-add <alias> | check <alias> | enable <alias> | disable <alias> | tasks-connect <alias> | tasks-reset <alias> | prioritize <alias> | aistudio-setup <alias> | aistudio-on <alias> | aistudio-off | accept <alias> <tool> <operation> --record <reference> | revoke <alias> <tool> <operation>';

// Its own small file, read on every use: works while the service runs.
async function manageStudio(home, id, setup) {
  if (id !== undefined && !accountReader(home, definitions)().accounts.some(a => a.id === id && a.transport === 'gemini-webapi' && a.enabled)) {
    throw new OnboardError('AI Studio needs an enabled account with a dedicated SDK login.');
  }
  // Agreeing to AI Studio's terms, if any are left, and one message to see that it works.
  if (setup && !await setup(home, id)) throw new OnboardError('AI Studio 没有开通，AI Studio 账号没有改动。');
  setStudioAccount(home, id);
  return { aistudio: id ?? null };
}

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
  connectTasks, setupStudio = runStudioSetup,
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
      const studio = !options.length && ((['aistudio-setup', 'aistudio-on'].includes(action) && positionals.length === 2)
        || (action === 'aistudio-off' && positionals.length === 1));
      if (!studio && !add && !list && !manage && !accept && !revoke) throw new Error();
      command = { action, id, name, operation, ...values };
    } catch {
      throw new OnboardError(usage);
    }
    home ??= dataHome();
    if (command.action.startsWith('aistudio-')) {
      stdout(JSON.stringify(await manageStudio(home, command.id, command.action === 'aistudio-setup' && setupStudio), null, 2));
      return 0;
    }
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
