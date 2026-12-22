// The one rule every entry point uses to find the data directory.
// direct/vault.py carries the same rule for the Python entry points.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function standardHomes(env) {
  const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return {
    service: resolve(base, 'Google AI Maximize Direct'),
    legacy: resolve(base, 'Google AI Maximize'),
  };
}

// Enrolled accounts make a directory somebody's own. Echo tasks and connection files do not.
const hasAccounts = home => ['accounts.json', 'direct'].some(name => existsSync(join(home, name)));

// GAM_HOME wins. Otherwise the released service's directory, unless only the old default holds
// accounts. Exactly one directory is ever used; data is not merged or moved.
export function dataHome(env = process.env) {
  if (env.GAM_HOME) return resolve(env.GAM_HOME);
  const { service, legacy } = standardHomes(env);
  return !hasAccounts(service) && hasAccounts(legacy) ? legacy : service;
}

// The old default when it also holds accounts but is not the one in use.
export function ignoredHome(env = process.env) {
  if (env.GAM_HOME) return undefined;
  const { legacy } = standardHomes(env);
  return dataHome(env) !== legacy && hasAccounts(legacy) ? legacy : undefined;
}
