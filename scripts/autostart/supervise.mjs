// Keeps the service of this checkout running for the logon task made by register.ps1.
// See docs/release-direct.md. Stop it with rollback.ps1.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const home = resolve(process.env.GAM_HOME || join(
  process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Google AI Maximize Direct'));
// Only Google requests use a proxy, the project's own. Inherited proxies may be short-lived.
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(https?_proxy|all_proxy|gam_direct_python)$/i.test(key)));
env.GAM_HOME = home;
env.GAM_PROXY ||= 'http://127.0.0.1:7897';

const logs = join(home, 'logs');
const log = join(logs, 'serve.log');
mkdirSync(logs, { recursive: true });

function note(text) {
  appendFileSync(log, `[supervisor ${new Date().toISOString()}] ${text}\n`);
}

let wait = 500;
function run() {
  try {
    if (statSync(log).size > 5 * 1024 * 1024) renameSync(log, join(logs, 'serve.previous.log'));
  } catch { /* No log yet, or someone is reading it: rotate next time. */ }
  const output = openSync(log, 'a');
  const started = Date.now();
  // The extra argument tells rollback.ps1 which service processes are ours.
  const child = spawn(process.execPath, [join(root, 'src', 'main.js'), 'serve', '--supervised'],
    { cwd: root, env, stdio: ['ignore', output, output], windowsHide: true });
  closeSync(output);
  note(`service started, pid ${child.pid}`);
  child.on('error', error => note(error.message));
  child.once('close', (code, signal) => {
    // Back off while it keeps failing right away, for example when another copy holds the data.
    wait = Date.now() - started > 60_000 ? 1000 : Math.min(wait * 2, 300_000);
    note(`service exited (${signal ?? code}), restarting in ${wait / 1000} s`);
    setTimeout(run, wait);
  });
}
run();
