// Keeps the service of this checkout running for the logon task made by register.ps1, or for
// the launch agent made by launchd.mjs. See docs/release-direct.md. Stop it with rollback.ps1
// or `launchd.mjs unregister`.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, closeSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataHome } from '../../src/data-home.js';
import { nodePath } from '../../src/platform.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rehearse = process.argv.includes('--rehearse');
const home = rehearse ? join(root, '.rehearsal') : dataHome();
// Only Google requests use a proxy, the project's own. Inherited proxies may be short-lived.
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(https?_proxy|all_proxy|gam_direct_python)$/i.test(key)));
env.GAM_HOME = home;
if (rehearse) env.GAM_LOGIN_REHEARSAL = '1';
if (existsSync(join(home, 'legacy-proxy'))) env.GAM_PROXY ||= 'http://127.0.0.1:7897';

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
  const child = spawn(nodePath(), [join(root, 'src', 'main.js'), 'serve', '--supervised'],
    // Windows ends the service with this process. Elsewhere it watches this pipe close instead.
    { cwd: root, env, stdio: [process.platform === 'win32' ? 'ignore' : 'pipe', output, output], windowsHide: true });
  child.stdin?.on('error', () => {});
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
