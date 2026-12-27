import { localNames } from './account-names.js';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { manageAccounts, OnboardError } from './gemini/onboard.js';
import { accountReader } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { forgetNotes, setStudioAccounts, studioAccounts, studioStatus } from './aistudio-accounts.js';
import { aiModeStatus, forgetNotes as forgetAiModeNotes, pauseMinutes, restMinutes, setAiModeAccounts } from './aimode-accounts.js';
import { flowMusicStatus, forgetNotes as forgetFlowMusicNotes, setFlowMusicAccounts } from './flowmusic-accounts.js';
import { flowStatus, forgetNotes as forgetFlowNotes, setFlowAccounts } from './flow-accounts.js';
import { failoverStatus, setFailover } from './gemini/access/failover.js';
import { autoCleanupStatus, maxDelayMinutes, setAutoCleanup } from './gemini/auto-cleanup.js';
import { runStudioSetup } from './aistudio-setup.js';
import { dataHome } from './data-home.js';

const usage = 'Usage: accounts-cli.js list | add <alias> --browser <unique-label> [--profile 0] | direct-check <alias> | direct-add <alias> | check <alias> | enable <alias> | disable <alias> | tasks-connect <alias> | tasks-reset <alias> | prioritize <alias> | aistudio-setup <alias> | aistudio-on <alias> [<alias>...] | aistudio-status | aistudio-off | aimode-on <alias> [<alias>...] [--pause-minutes <minutes>] [--rest-minutes <minutes>] | aimode-status | aimode-off | flowmusic-on <alias> [<alias>...] | flowmusic-status | flowmusic-off | flow-on <alias> [<alias>...] | flow-status | flow-off | failover-on | failover-off | failover-status | autoclean-on | autoclean-off | autoclean-status | autoclean-after <minutes> | accept <alias> <tool> <operation> --record <reference> | revoke <alias> <tool> <operation>';

// Enabled, with a dedicated SDK login.
const usableIn = home => id => accountReader(home, definitions)().accounts.some(a => a.id === id && a.transport === 'gemini-webapi' && a.enabled);

// Its own small files, read on every use: works while the service runs.
function manageAiMode(home, action, ids, pause, rest) {
  const usable = usableIn(home);
  const settings = () => ({ pauseMinutes: pauseMinutes(home), restMinutes: restMinutes(home) });
  if (action === 'aimode-status') return { aimode: aiModeStatus(home, usable), ...settings() };
  if (!ids.every(usable)) throw new OnboardError('AI Mode needs an enabled account with a dedicated SDK login.');
  forgetAiModeNotes(home, ids);
  setAiModeAccounts(home, ids, pause, rest);
  return { aimode: ids.length > 1 ? ids : ids[0] ?? null, ...settings() };
}

// Its own small file, read on every use: works while the service runs.
function manageFlowMusic(home, action, ids) {
  const usable = usableIn(home);
  if (action === 'flowmusic-status') return { flowmusic: flowMusicStatus(home, usable) };
  if (!ids.every(usable)) throw new OnboardError('Flow Music needs an enabled account with a dedicated SDK login.');
  // A balance read for an earlier sign-in means nothing.
  forgetFlowMusicNotes(home, ids);
  setFlowMusicAccounts(home, ids);
  return { flowmusic: ids.length > 1 ? ids : ids[0] ?? null };
}

// The same, for the Flow video credits.
function manageFlow(home, action, ids) {
  const usable = usableIn(home);
  if (action === 'flow-status') return { flow: flowStatus(home, usable) };
  if (!ids.every(usable)) throw new OnboardError('Flow needs an enabled account with a dedicated SDK login.');
  forgetFlowNotes(home, ids);
  setFlowAccounts(home, ids);
  return { flow: ids.length > 1 ? ids : ids[0] ?? null };
}

async function manageStudio(home, action, ids, setup) {
  const usable = usableIn(home);
  if (action === 'aistudio-status') return { aistudio: studioStatus(home, usable) };
  if (!ids.every(usable)) throw new OnboardError('AI Studio needs an enabled account with a dedicated SDK login.');
  if (action === 'aistudio-setup') {
    // Agreeing to AI Studio's terms, if any are left, and one message to see that it works.
    if (!await setup(home, ids[0])) throw new OnboardError('AI Studio 没有开通，AI Studio 账号没有改动。');
  }
  // What was noted of them may have changed, so they start over.
  forgetNotes(home, ids);
  // One more account goes behind those already there. aistudio-on names them all, in order.
  const named = action === 'aistudio-setup' ? [...new Set([...studioAccounts(home), ...ids])] : ids;
  setStudioAccounts(home, named);
  return { aistudio: named.length > 1 ? named : named[0] ?? null };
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
        options: { browser: { type: 'string' }, profile: { type: 'string' }, record: { type: 'string' },
          'pause-minutes': { type: 'string' }, 'rest-minutes': { type: 'string' } },
      });
      const [action, id, name, operation] = positionals;
      const options = tokens.filter(token => token.kind === 'option');
      const add = action === 'add' && positionals.length === 2 && values.browser
        && !values.record && values['pause-minutes'] === undefined && values['rest-minutes'] === undefined
        && new Set(options.map(token => token.name)).size === options.length;
      const list = action === 'list' && positionals.length === 1 && !options.length;
      const manage = ['direct-check', 'direct-add', 'check', 'enable', 'disable', 'prioritize', 'tasks-connect', 'tasks-reset'].includes(action)
        && positionals.length === 2 && !options.length;
      const accept = action === 'accept' && positionals.length === 4 && options.length === 1 && values.record;
      const revoke = action === 'revoke' && positionals.length === 4 && !options.length;
      const studio = !options.length && ((action === 'aistudio-setup' && positionals.length === 2)
        || (action === 'aistudio-on' && positionals.length > 1 && new Set(positionals).size === positionals.length)
        || (['aistudio-off', 'aistudio-status'].includes(action) && positionals.length === 1));
      // A pause or a rest is at least a minute and at most a week.
      const length = option => ['pause-minutes', 'rest-minutes'].includes(option.name)
        && /^[1-9]\d{0,4}$/.test(option.value) && Number(option.value) <= 10080;
      const aiMode = action === 'aimode-on'
        ? positionals.length > 1 && new Set(positionals).size === positionals.length && options.every(length)
          && new Set(options.map(token => token.name)).size === options.length
        : ['aimode-off', 'aimode-status'].includes(action) && positionals.length === 1 && !options.length;
      const flowMusic = !options.length && ((action === 'flowmusic-on' && positionals.length > 1
          && new Set(positionals).size === positionals.length)
        || (['flowmusic-off', 'flowmusic-status'].includes(action) && positionals.length === 1));
      const flow = !options.length && ((action === 'flow-on' && positionals.length > 1 && new Set(positionals).size === positionals.length)
        || (['flow-off', 'flow-status'].includes(action) && positionals.length === 1));
      const failover = ['failover-on', 'failover-off', 'failover-status'].includes(action)
        && positionals.length === 1 && !options.length;
      // A delay of whole minutes, from none at all up to a week.
      const autoclean = !options.length && (action === 'autoclean-after'
        ? positionals.length === 2 && /^(0|[1-9]\d{0,4})$/.test(id) && Number(id) <= maxDelayMinutes
        : ['autoclean-on', 'autoclean-off', 'autoclean-status'].includes(action) && positionals.length === 1);
      if (!aiMode && !studio && !flowMusic && !flow && !add && !list && !manage && !accept && !revoke && !failover && !autoclean) throw new Error();
      command = { action, id, name, operation, ids: positionals.slice(1), ...values };
    } catch {
      throw new OnboardError(usage);
    }
    home ??= dataHome();
    // Read on every request, so this takes effect at once, service running or not.
    if (command.action.startsWith('failover-')) {
      stdout(JSON.stringify(command.action === 'failover-status'
        ? failoverStatus(home) : setFailover(home, command.action === 'failover-on'), null, 2));
      return 0;
    }
    // Also read on every sweep, so a change takes effect without restarting the service.
    if (command.action.startsWith('autoclean-')) {
      const change = { 'autoclean-on': { enabled: true }, 'autoclean-off': { enabled: false },
        'autoclean-after': { delayMinutes: Number(command.id) } }[command.action];
      stdout(JSON.stringify(change ? setAutoCleanup(home, change) : autoCleanupStatus(home), null, 2));
      return 0;
    }
    const poolResult = value => {
      const [pool, action] = command.action.split('-');
      const marker = join(home, pool + '.off');
      if (action === 'off') writeFileSync(marker, '');
      if (action === 'on' || action === 'setup') rmSync(marker, { force: true });
      if (action === 'status' && Array.isArray(value[pool])) value[pool] = value[pool].map(localNames(home).show);
      stdout(JSON.stringify(value, null, 2));
    };
    if (command.action.startsWith('aimode-')) {
      const [pause, rest] = ['pause-minutes', 'rest-minutes'].map(name => command[name] && Number(command[name]));
      poolResult(manageAiMode(home, command.action, command.ids, pause, rest));
      return 0;
    }
    if (command.action.startsWith('flowmusic-')) {
      poolResult(manageFlowMusic(home, command.action, command.ids));
      return 0;
    }
    if (command.action.startsWith('flow-')) {
      poolResult(manageFlow(home, command.action, command.ids));
      return 0;
    }
    if (command.action.startsWith('aistudio-')) {
      poolResult(await manageStudio(home, command.action, command.ids, setupStudio));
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
