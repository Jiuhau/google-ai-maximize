import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { manageAccounts, OnboardError } from './gemini/onboard.js';

const usage = 'Usage: accounts-cli.js list | add <alias> --browser <unique-label> [--profile 0] | check <alias> | enable <alias> | disable <alias> | prioritize <alias>';

export async function runAccountsCli(args, {
  home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google AI Maximize')),
  stdout = console.log, stderr = console.error, open, inspect,
} = {}) {
  try {
    let command;
    try {
      const { positionals, values, tokens } = parseArgs({
        args, allowPositionals: true, tokens: true,
        options: { browser: { type: 'string' }, profile: { type: 'string' } },
      });
      const [action, id] = positionals;
      const options = tokens.filter(token => token.kind === 'option');
      const add = action === 'add' && positionals.length === 2 && values.browser
        && new Set(options.map(token => token.name)).size === options.length;
      const list = action === 'list' && positionals.length === 1 && !options.length;
      const manage = ['check', 'enable', 'disable', 'prioritize'].includes(action)
        && positionals.length === 2 && !options.length;
      if (!add && !list && !manage) throw new Error();
      command = { action, id, ...values };
    } catch {
      throw new OnboardError(usage);
    }
    stdout(JSON.stringify(await manageAccounts(home, command, { open, inspect }), null, 2));
    return 0;
  } catch (error) {
    stderr(error instanceof OnboardError ? error.message : 'Local account management failed.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runAccountsCli(process.argv.slice(2));
}
