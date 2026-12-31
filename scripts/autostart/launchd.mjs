// The macOS counterpart of register.ps1 and rollback.ps1: a launch agent of the logged-in user
// that keeps supervise.mjs running. scripts/setup-mac.mjs uses it; run it by hand as
//   node scripts/autostart/launchd.mjs status | register [--start] | unregister
// See docs/release-direct.md.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { nodePath, sameFile } from '../../src/platform.js';

export const label = 'io.github.jiuhau.google-ai-maximize';
const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const domain = () => 'gui/' + userInfo().uid;
export const plistFile = () => join(homedir(), 'Library', 'LaunchAgents', label + '.plist');
export const supervisorOf = base => join(base, 'scripts', 'autostart', 'supervise.mjs');

const launchctl = (...args) => spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 30_000 });
const xml = text => text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

// Settings of the installing terminal that the service must see too. A launch agent starts with
// none of the user's own environment, where a Windows logon task inherits the user's variables.
const carried = ['GAM_HOME', 'GAM_PROXY'];

export function definition({ base = root, node = nodePath(), env = process.env } = {}) {
  const variables = { GAM_NODE: node, PATH: [dirname(node), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') };
  for (const name of carried) if (env[name]) variables[name] = env[name];
  return { Label: label, ProgramArguments: [node, supervisorOf(base)], WorkingDirectory: base,
    EnvironmentVariables: variables, RunAtLoad: true, KeepAlive: true, ProcessType: 'Interactive' };
}

function render(job) {
  const value = item => typeof item === 'boolean' ? (item ? '<true/>' : '<false/>')
    : Array.isArray(item) ? '<array>' + item.map(value).join('') + '</array>'
      : typeof item === 'object' ? '<dict>' + Object.entries(item).map(([key, inner]) => '<key>' + xml(key) + '</key>' + value(inner)).join('') + '</dict>'
        : '<string>' + xml(String(item)) + '</string>';
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0">' + value(job) + '</plist>\n';
}

// What is registered now: undefined when nothing is, otherwise the definition as the system
// reads it, whether it is running, and whether its owner has disabled it. A disabled agent
// keeps running until it is stopped, as a disabled Windows task does.
export function registered() {
  const file = plistFile();
  if (!existsSync(file)) return;
  let job;
  try {
    job = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
  } catch { throw Error('自启登记无法读取，未改动。请检查 ' + file); }
  const shown = launchctl('print', domain() + '/' + label);
  const loaded = shown.status === 0;
  const pid = loaded && /^\s*pid = (\d+)$/m.exec(shown.stdout)?.[1];
  const off = new RegExp('"' + label.replaceAll('.', '\\.') + '" => (?:disabled|true)')
    .test(launchctl('print-disabled', domain()).stdout ?? '');
  const running = loaded && /^\s*state = running$/m.test(shown.stdout);
  return { job, loaded, running, disabled: off, pid: pid ? Number(pid) : undefined,
    state: running ? 'Running' : off ? 'Disabled' : 'Ready' };
}

// Ours, for this installation and this Node.js under whichever of its names, and nothing else
// beside it.
export function matches(old, { base = root, node = nodePath() } = {}) {
  const job = old?.job;
  return Boolean(job) && job.Label === label && job.WorkingDirectory === base
    && Array.isArray(job.ProgramArguments) && job.ProgramArguments.length === 2
    && sameFile(job.ProgramArguments[0], node) && job.ProgramArguments[1] === supervisorOf(base);
}

const isLoaded = () => launchctl('print', domain() + '/' + label).status === 0;

export function register(options) {
  const file = plistFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, render(definition(options)), { mode: 0o644, flag: 'wx' });
}

export async function start() {
  if (!registered()) throw Error('尚未登记自启。');
  // launchd may still be letting go of the job that was just stopped: give it a moment.
  for (let attempt = 0; attempt < 6; attempt++) {
    const done = isLoaded() ? launchctl('kickstart', domain() + '/' + label) : launchctl('bootstrap', domain(), plistFile());
    if (done.status === 0) return;
    await delay(500);
  }
  throw Error('自启服务没有启动，请检查登记和服务日志。');
}

// Ends the supervisor and what it started, and leaves the registration in place. Only says so
// once the system has really let go of it.
export async function stop() {
  if (!isLoaded()) return;
  launchctl('bootout', domain() + '/' + label);
  for (let n = 0; n < 100 && isLoaded(); n++) await delay(100);
  if (isLoaded()) throw Error('自启服务没有停下，登记未改动。');
}

export async function unregister() {
  await stop();
  rmSync(plistFile(), { force: true });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.platform !== 'darwin') throw Error('这个脚本只用于 macOS，Windows 请用 register.ps1。');
    const action = process.argv[2];
    if (action === 'register') {
      if (/[\\/]\.worktrees[\\/]/.test(root)) throw Error('工作树会被删除，请从主目录检出登记：' + root);
      for (const need of ['node_modules/zod/package.json', 'direct/.venv/bin/python']) {
        if (!existsSync(join(root, need))) throw Error('缺少 ' + need + '。先在 ' + root + ' 运行 ./install.sh');
      }
      if (registered()) throw Error('已有自启登记，未覆盖。先运行 unregister。');
      register();
      if (process.argv.includes('--start')) await start();
      console.log('已登记 ' + plistFile() + '。日志在数据目录的 logs/serve.log。');
    } else if (action === 'unregister') {
      // The data directory stays as it is.
      await unregister();
      console.log('已停止并删除自启登记。客户端的 MCP 登记按各自的配置方式撤掉。');
    } else if (action === 'status') {
      const now = registered();
      console.log(now ? now.state + ' · ' + plistFile() : '未登记');
    } else throw Error('用法：node scripts/autostart/launchd.mjs status | register [--start] | unregister');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
