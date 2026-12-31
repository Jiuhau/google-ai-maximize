// What differs between Windows and macOS for the Node entry points. direct/seal.py and
// direct/dedicated_browser.py hold the same for the Python ones.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const windows = process.platform === 'win32';
export const mac = process.platform === 'darwin';

// Where this user's applications keep local data. direct/vault.py carries the same rule.
export function localData(env = process.env) {
  if (windows) return env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const home = env.HOME || homedir();
  return mac ? join(home, 'Library', 'Application Support') : env.XDG_DATA_HOME || join(home, '.local', 'share');
}

// The interpreter of the project's own Python environment.
export function venvPython(root) {
  return windows ? join(root, 'direct', '.venv', 'Scripts', 'python.exe') : join(root, 'direct', '.venv', 'bin', 'python');
}

// How messages name the installer of this system, and one repair with it.
export const installer = windows ? '.\\install.cmd' : './install.sh';
export const installerFix = target => windows ? '.\\install.cmd -Fix ' + target : './install.sh --fix ' + target;

// An absolute path of a local file as a tool accepts it: on a drive, or from the root.
// Never a network share.
export function localPath(suffix = '', flags = '') {
  return new RegExp((windows ? '^[A-Za-z]:[\\\\/]' : '^/(?!/)') + '[^"\\r\\n]+' + suffix + '$', flags);
}

// A sample path of the examples as this system writes one: C:/example/a.txt on Windows,
// /Users/me/example/a.txt elsewhere. Only ever applied to the examples' own made-up paths.
export const samplePath = path => windows ? path : '/Users/me/' + path.slice(3).replaceAll('\\', '/');

// macOS reaches these three through links at the root of the sealed system volume. They are
// the system's own and cannot be redirected, unlike a link somewhere in a user's directories,
// so a path through one is taken as the place it leads to.
export function systemPath(path) {
  return mac && typeof path === 'string' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(path) ? '/private' + path : path;
}

// These three pools work their pages through Windows UI Automation (direct/aistudio.py).
// Nothing drives those pages on another system yet, so there they are neither offered nor opened.
// GAM_ALL_POOLS=1 leaves them in: for the tests, which stand in for the page, and for whoever
// writes that driver. direct/login_pools.py reads the same switch.
const windowsOnlyPools = new Set(['aistudio', 'aimode', 'flow']);
export const poolSupported = pool => windows || !windowsOnlyPools.has(pool) || process.env.GAM_ALL_POOLS === '1';
export const unsupportedPool = 'AI Studio、AI Mode 和 Flow 靠 Windows 界面自动化操作网页，这台电脑的系统暂不支持。Gemini、Notebook 和 Flow Music 可以照常使用。';

// The name Node.js was started under, where the launcher passed it on. A package manager keeps
// that name while the file behind it moves with every upgrade, and process.execPath names the file.
// After an upgrade that name leads to the new file while a running process still names the old
// one, which may be gone: so the name wins whenever it leads anywhere. Windows has no such names.
export function nodePath(env = process.env) {
  if (windows || !env.GAM_NODE || !isAbsolute(env.GAM_NODE)) return process.execPath;
  try {
    if (statSync(env.GAM_NODE).isFile()) return env.GAM_NODE;
  } catch { /* gone */ }
  return process.execPath;
}

// Two names of one file, as a package manager's links are.
export function sameFile(one, other) {
  try { return realpathSync(one) === realpathSync(other); } catch { return false; }
}

// What setup.ps1, setup-runtime.ps1 and setup-stop.ps1 do on Windows, scripts/setup-mac.mjs does
// under the same names, with --fix service where PowerShell takes -Fix service.
export function setupScript(root, name, args = []) {
  return [process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'setup-mac.mjs'), name,
    ...args.map(arg => /^-[A-Z]/.test(arg) ? '--' + arg.slice(1).toLowerCase() : arg)]];
}

// Programs as a PATH lists them here.
export const commandNames = name => windows ? [name + '.exe', name + '.cmd'] : [name];

const browsers = windows ? [['Google', 'Chrome', 'Application', 'chrome.exe']]
  : [['Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome']];

// Chrome where its installer puts it. direct/dedicated_browser.py looks in the same places.
export function chromeInstalled(env = process.env) {
  const bases = windows ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
    : ['/Applications', join(env.HOME || homedir(), 'Applications')];
  return bases.some(base => base && browsers.some(parts => existsSync(join(base, ...parts))));
}
