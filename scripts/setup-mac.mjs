// The macOS installer behind install.sh and `gmax doctor --fix`. One file does what setup.ps1,
// setup-deps.ps1, setup-lock.ps1, setup-runtime.ps1 and setup-stop.ps1 do on Windows, in the same
// order and with the same refusals; src/setup-update.js and src/setup-drain.js call it back under
// those names. Usage:
//   setup [--fix service|environment|claude|codex|cursor] [--destination DIR]
//   setup --rollback existing|new [--offline]      (inside an update only)
//   setup-runtime
//   setup-stop --root DIR [--expected STAMP --since MS] [--offline]
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromeInstalled, nodePath, sameFile, venvPython } from '../src/platform.js';
import { findCommand, gmaxCommand, gmaxLauncher, gmaxLink } from '../src/setup-clients.js';
import * as agent from './autostart/launchd.mjs';

const source = resolve(fileURLToPath(new URL('..', import.meta.url)));
// The Node.js this runs under, by the name that lasts. Once an autostart is registered for the
// same file under another of its names, that name is the one the running service carries.
let node = nodePath();
function registration() {
  const old = agent.registered();
  const named = old?.job?.ProgramArguments?.[0];
  if (typeof named === 'string' && sameFile(named, node)) node = named;
  return old;
}
const quiet = '--disable-warning=ExperimentalWarning';
const busy = '无法确认服务空闲。请等排队、生成、后台取件、工作流和登录完成后重试。';
const unsafe = '无法确认本机服务和自启登记属于当前用户且可安全停止。';

class Stop extends Error {}
const fail = message => { throw new Stop(message); };

function options(argv) {
  const found = {};
  for (let i = 0; i < argv.length; i++) {
    const name = /^--(fix|destination|rollback|root|expected|since|offline)$/.exec(argv[i])?.[1];
    if (!name) fail('不认识的安装参数 ' + argv[i] + '。');
    found[name] = name === 'offline' ? true : argv[++i] ?? fail('参数 --' + name + ' 缺少取值。');
  }
  return found;
}

// A child that talks to the terminal itself. True when it ended well.
function run(program, args, extra = {}) {
  return spawnSync(program, args, { stdio: 'inherit', ...extra }).status;
}
const ok = (program, args, extra = {}) =>
  spawnSync(program, args, { stdio: 'ignore', timeout: 60_000, ...extra }).status === 0;

// ---- What must be on the machine. ----

// Each missing piece with the command that installs it, as the owner will see and approve it.
function missing() {
  const tools = { ...process.env, PATH: dirname(node) + delimiter + process.env.PATH };
  const list = [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(major > 24 || major === 24 && minor >= 14) || !ok('npm', ['--version'], { env: tools })) {
    list.push(['Node.js 24.14 或以上', 'brew', ['install', 'node']]);
  }
  if (!ok('uv', ['--version'])) {
    list.push(['uv', 'brew', ['install', 'uv']], ['Python 3.13', 'uv', ['python', 'install', '3.13']]);
  } else if (!ok('uv', ['python', 'find', '3.13', '--no-python-downloads'])) {
    list.push(['Python 3.13', 'uv', ['python', 'install', '3.13']]);
  }
  if (!chromeInstalled()) list.push(['Google Chrome', 'brew', ['install', '--cask', 'google-chrome']]);
  return list;
}

const line = ([, program, args]) => program + ' ' + args.join(' ');

async function approval() {
  const list = missing();
  if (!list.length) return;
  console.log('缺少或版本不符合要求的软件');
  for (const item of list) console.log(line(item));
  if (list.some(([, program]) => program === 'brew') && !findCommand(process.env, ['brew'])) {
    fail('未找到 Homebrew。请先安装 Homebrew 或手动安装以上软件，再重新运行。');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail('未明确同意，未安装软件。请在交互终端重新运行。');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try { answer = await terminal.question('是否安装以上缺项并继续？输入 YES 同意，回车取消：'); }
  finally { terminal.close(); }
  if (answer !== 'YES') fail('未明确同意，未安装软件。请在交互终端重新运行。');
  return list.map(line);
}

function installPackages(approved) {
  if (!approved) return;
  const now = missing();
  if (now.some(item => !approved.includes(line(item)))) fail('缺少的软件清单已变化，请重新运行并确认。');
  for (const [name, program, args] of now) {
    if (run(program, args) !== 0) fail(name + ' 安装失败或已取消，请检查下载和安装权限后重试。');
  }
  const left = missing();
  if (left.length) fail('安装后仍缺少 ' + left.map(([name]) => name).join('、') + '，请检查版本和 PATH，新开终端重试。');
}

// ---- Locks. ----

// Logins hold a read transaction on this database (withLoginLock in src/login-tool.js). This
// exclusive one fails while any login is open and keeps new ones out until it is closed.
function openMaintenance(directory) {
  const refused = '登录或维护进行中，或数据目录无法安全加锁。请保持当前服务，稍后重试。';
  try {
    if (!directory.startsWith('/') || directory === '/') throw Error();
    mkdirSync(directory, { recursive: true });
    const lock = join(directory, 'mcp-maintenance.lock');
    const info = lstatSync(lock, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.size !== 0 || info.nlink !== 1)) throw Error();
    const db = new DatabaseSync(join(directory, 'mcp-maintenance.sqlite'), { timeout: 0 });
    try { db.exec('BEGIN EXCLUSIVE'); }
    catch (error) { db.close(); throw error; }
    return db;
  } catch { fail(refused); }
}

// (pid, parent, start, command line) of this user's processes.
function processes() {
  // Dates in the plain form whatever language the terminal speaks, and names as they are
  // written: without a UTF-8 locale ps spells every non-ASCII letter of a path as an escape.
  const text = execFileSync('/bin/ps', ['-x', '-ww', '-o', 'pid=,ppid=,lstart=,command='],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' }, maxBuffer: 64 * 1024 * 1024 });
  return text.split('\n').flatMap(row => {
    // lstart is five words: Thu Dec 31 16:02:11 2026
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(row);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), started: match[3].replace(/\s+/g, ' '), command: match[4] }] : [];
  });
}

// A login that belongs to this installation, or one whose place cannot be told, stops the installer.
function assertNoLogin(root, rows = processes()) {
  const message = '发现登录或无法确认独立登录已退出，请等登录结束、关闭旧登录终端再试。';
  const ours = ['direct/login.py', 'src/finish-login.js', 'src/login-cli.js'].map(script => join(root, script));
  const command = join(root, 'src', 'main.js').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mainLogin = new RegExp(command + '\\s+login(\\s|$)');
  // Named from a working directory, which may well be this one.
  const relative = /(^|\s)(?:\.\/)?(?:direct\/login\.py|src\/finish-login\.js|src\/login-cli\.js|src\/main\.js\s+login)(\s|$)/;
  // The script a login window was opened with (launchTerminal in src/login-tool.js).
  const window = /\/login-windows\/[a-f0-9-]{36}\.command(\s|$)/;
  for (const row of rows) {
    if (row.pid === process.pid) continue;
    if (window.test(row.command) || relative.test(row.command) || mainLogin.test(row.command)
        || ours.some(script => row.command.includes(script))) fail(message);
  }
}

// ---- The service. ----

const serviceUp = root => ok(node, [join(root, 'src', 'main.js'), 'status'], { timeout: 15_000 });

async function waitForService(root) {
  for (let n = 0; n < 30; n++) {
    await delay(500);
    if (serviceUp(root)) return true;
  }
  return false;
}

// The supervisor of this installation and the service it started, and nothing else.
function serviceProcesses(root, rows) {
  const names = [...new Set([node, process.execPath])];
  const exact = suffix => {
    const found = rows.filter(row => names.some(name => row.command === name + ' ' + suffix));
    if (found.length !== 1) fail(unsafe);
    return found[0];
  };
  return { guard: () => exact(agent.supervisorOf(root)), server: () => exact(join(root, 'src', 'main.js') + ' serve --supervised') };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function gone(pid, patience = 2000) {
  for (const deadline = Date.now() + patience; alive(pid) && Date.now() < deadline;) await delay(50);
  return !alive(pid);
}

async function end(...pids) {
  for (const pid of pids) {
    if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* just ended */ } }
    if (!await gone(pid)) fail(unsafe);
  }
}

// TCP sockets of a process on the loopback address, as lsof names them.
function sockets(pid) {
  const shown = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-FnT'], { encoding: 'utf8' });
  const found = [];
  for (const row of (shown.stdout ?? '').split('\n')) {
    if (row.startsWith('n')) found.push({ name: row.slice(1), state: '' });
    else if (row.startsWith('TST=') && found.length) found.at(-1).state = row.slice(4);
  }
  return found;
}

async function setupStop({ root, expected, since, offline }) {
  if (!root) fail(unsafe);
  const old = registration();
  if (!old?.running || !agent.matches(old, { base: root, node })) fail(unsafe);
  const rows = processes();
  const find = serviceProcesses(root, rows);
  const guard = find.guard();
  if (guard.pid !== old.pid) fail(unsafe);
  if (offline) {
    // Only used if readiness failed and the installer holds the service's instance lock
    // again. No worker may be active under the failed supervisor.
    if (!process.env.GAM_SETUP_TRANSACTION || rows.some(row => row.parent === guard.pid)) fail(unsafe);
    await agent.stop();
    return end(guard.pid);
  }
  const server = find.server();
  if (server.parent !== guard.pid || Date.parse(server.started) < Date.parse(guard.started)) fail(unsafe);
  assertNoLogin(root, rows);
  const listening = sockets(server.pid).filter(row => row.state === 'LISTEN' && row.name.startsWith('127.0.0.1:'));
  if (listening.length !== 1) fail(unsafe);
  const port = listening[0].name.slice('127.0.0.1:'.length);
  const stamp = [guard.pid, Date.parse(guard.started), server.pid, Date.parse(server.started), port].join('-');
  if (!expected) {
    const helper = join(source, 'src', 'setup-drain.js');
    const home = spawnSync(node, [quiet, helper, 'home'], { encoding: 'utf8' });
    if (home.status !== 0 || !home.stdout.trim()) fail(unsafe);
    const file = join(home.stdout.trim(), 'connection.json');
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 16384) fail(unsafe);
    // The helper asks the service to stop taking work, then calls this script back with the stamp.
    const drained = spawnSync(node, [quiet, helper, root, String(server.pid), port, stamp],
      { input: readFileSync(file), stdio: ['pipe', 'inherit', 'inherit'] });
    if (drained.status !== 0) fail(unsafe);
    return;
  }
  // The request that asked for the drain is closing at this very moment: give it that moment.
  let open;
  for (let n = 0; n < 20; n++) {
    open = sockets(server.pid).filter(row => row.name.startsWith('127.0.0.1:' + port + '->') && row.state === 'ESTABLISHED');
    if (!open.length) break;
    await delay(50);
  }
  if (stamp !== expected || open.length) fail(unsafe);
  const age = Date.now() - Number(since);
  if (!(age >= 0 && age <= 8500)) fail(unsafe);
  await agent.stop();
  await end(guard.pid, server.pid);
}

// ---- Dependencies of the project itself. ----

function setupRuntime() {
  const env = { ...process.env, PATH: dirname(node) + delimiter + process.env.PATH,
    UV_PROJECT_ENVIRONMENT: join(source, 'direct', '.venv') };
  if (run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: source, env }) !== 0) fail('Node.js 依赖下载或安装失败。');
  if (run('uv', ['sync', '--frozen', '--project', 'direct', '--python', '3.13', '--no-python-downloads'], { cwd: source, env }) !== 0) {
    fail('Python 依赖安装失败，请检查网络和 Python 3.13。');
  }
  if (run(node, [quiet, 'scripts/migrate.mjs'], { cwd: source, env }) !== 0) fail('账号迁移失败。');
}

// ---- The gmax command. ----

// Windows adds the installation's bin folder to the user's PATH. Here a launcher goes where
// user commands live, naming this installation and the Node.js it was installed with.
function setCommand(root) {
  const file = gmaxLink(process.env);
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true });
  const text = gmaxLauncher(node, root);
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) {
    const fresh = file + '.' + process.pid;
    writeFileSync(fresh, text, { mode: 0o755 });
    chmodSync(fresh, 0o755);
    renameSync(fresh, file);
  }
  if ((process.env.PATH ?? '').split(delimiter).includes(folder)) return;
  // zsh is the login shell of every macOS user unless they changed it.
  const profile = join(homedir(), '.zprofile');
  const entry = 'export PATH="$HOME/.local/bin:$PATH"';
  if (!existsSync(profile) || !readFileSync(profile, 'utf8').includes(entry)) {
    appendFileSync(profile, '\n# Google AI Maximize: the gmax command\n' + entry + '\n');
  }
  console.log('已把 ' + folder + ' 加进 ' + profile + ' 的 PATH，新开终端后可以用 gmax。');
}

function commandFree(root) {
  const { command, onPath } = gmaxCommand(process.env, root);
  return !command || onPath;
}

// ---- Install, update and repair. ----

async function setup({ fix, destination, rollback, offline }) {
  if (fix && !['service', 'environment', 'claude', 'codex', 'cursor'].includes(fix)) fail('未知修复目标。');
  if (rollback && !['existing', 'new'].includes(rollback)) fail('未知回退方式。');
  const root = destination ? resolve(destination) : source;
  if (process.env.GAM_INSTALL_REHEARSAL === '1') fail('演练安装目前只在 Windows 上提供。');
  if (/[\\/]\.worktrees[\\/]/.test(root)) fail('请在主目录运行安装，临时工作树不能用于自启。');
  if (process.getuid() === 0) fail('请用普通用户运行安装，不要加 sudo。');
  const old = registration();
  const recorded = old?.job?.EnvironmentVariables?.GAM_HOME ?? '';
  if (old && (process.env.GAM_HOME ?? '') !== recorded) {
    fail('当前终端的 GAM_HOME 和自启登记的不一致。请清除临时 GAM_HOME，或设成登记的值后再装。');
  }
  if (destination && (fix || source === root)) fail('不能在此模式切换版本。');
  if (['claude', 'codex', 'cursor'].includes(fix)) {
    if (run(node, [join(root, 'src', 'setup-clients.js'), fix], { env: { ...process.env, GAM_NODE: node } }) !== 0) {
      fail('客户端修复未完成，请核对登记和服务状态。');
    }
    return;
  }
  if (!commandFree(root) && fix !== 'service') fail('已有其他程序使用 gmax，请检查 PATH 中的同名命令后重试。');
  if (old && !agent.matches(old, { base: root, node })) {
    fail(old.job?.WorkingDirectory === root ? '自启指向另一份 Node.js，请检查自启登记和 PATH。'
      : '已有其他同名自启登记，未覆盖。请检查原安装目录。');
  }
  const running = Boolean(old?.running);
  const disabled = Boolean(old?.disabled);
  if (rollback) {
    if (!process.env.GAM_SETUP_TRANSACTION || !old) return;
    if (running) await setupStop({ root, offline });
    if (rollback === 'new' && existsSync(join(root, process.env.GAM_SETUP_TRANSACTION + '.tmp'))) await agent.unregister();
    return;
  }
  let deferred;
  if (fix !== 'service') {
    if (running) deferred = await approval();
    else installPackages(await approval());
  }

  if (fix === 'environment' && !deferred && existsSync(join(root, 'node_modules', 'zod', 'package.json'))
      && ok(venvPython(root), ['-I', '-B', '-c', 'import notebooklm,gemini_webapi'])) {
    setCommand(root);
    console.log('环境已检查，请新开终端。');
    return;
  }
  const transaction = process.env.GAM_SETUP_TRANSACTION;
  const child = { ...process.env, GAM_NODE: node };
  let maintenance;
  try {
    if (fix !== 'service' || !transaction) {
      const home = spawnSync(node, [quiet, join(source, 'src', 'setup-drain.js'), 'home', 'check'], { encoding: 'utf8' });
      if (home.status !== 0 || !home.stdout.trim()) fail('无法确认数据目录。');
      maintenance = openMaintenance(home.stdout.trim());
    }
    if (fix === 'service') {
      if (running) {
        if (!serviceUp(root)) fail(busy);
        console.log('服务已连接，无需重启。');
        return;
      }
      if (disabled) fail('已手动禁用自启，未修改设置。请先用 launchctl enable 启用它。');
      if (!transaction) {
        assertNoLogin(root);
        if (run(node, [quiet, join(root, 'src', 'setup-update.js'), 'start', old ? 'existing' : 'new'], { env: child }) !== 0) {
          fail('服务修复失败，请检查服务日志。');
        }
        return;
      }
      if (serviceUp(root)) fail('已有服务连接，未重复启动。请核对自启登记。');
      if (run(node, [quiet, join(root, 'src', 'setup-update.js'), 'check'], { env: child }) !== 0) fail(busy);
      if (!old) {
        agent.register({ base: root, node });
        if (/^[a-f0-9-]{36}$/.test(transaction)) writeFileSync(join(root, transaction + '.tmp'), '', { flag: 'wx' });
      }
      await agent.start();
      if (await waitForService(root)) { console.log('服务已连接。'); return; }
      fail('服务未就绪，请检查服务日志。');
    }

    // Running although disabled: its owner is in the middle of something.
    if (running && disabled) fail(busy);
    let unsafeRollback = false;
    try {
      if (running) await setupStop({ root });
      assertNoLogin(root);
      if (deferred) {
        if (run(node, [quiet, join(source, 'src', 'setup-update.js'), 'check'], { env: child }) !== 0) fail(busy);
        installPackages(deferred);
        assertNoLogin(root);
      }
      console.log('检查服务独占锁，安装项目锁定的依赖……');
      const args = [quiet, join(source, 'src', 'setup-update.js'), destination ? root : 'local'];
      if (!disabled && (!fix || running)) args.push(old ? 'existing' : 'new');
      const status = run(node, args, { env: child });
      if (status === 2) unsafeRollback = true;
      if (status !== 0) fail('项目安装未完成，请检查以上提示。');
    } catch (error) {
      if (running && !unsafeRollback) {
        // Put the old service back if nothing about its registration changed meanwhile.
        const now = agent.registered();
        if (now && !now.running && !now.disabled && agent.matches(now, { base: root, node })) {
          await agent.start();
          if (!await waitForService(root)) fail('更新未完成，原服务也未恢复响应。请检查服务日志。');
        }
      }
      throw error;
    }
    setCommand(root);
    if (fix === 'environment') return;
    if (disabled) { console.log('更新完成。已保留手动禁用状态，未启动或验证服务。'); return; }
    if (run(node, [join(root, 'src', 'setup-clients.js')], { env: child }) !== 0) {
      fail('服务已启动，客户端连接仍需检查。请运行 gmax doctor。');
    }
    console.log('安装完成。重开已登记的 AI 客户端，说「登录」。');
  } finally {
    maintenance?.close();
  }
}

try {
  if (process.platform !== 'darwin') fail('这个脚本只用于 macOS，Windows 请运行 .\\install.cmd。');
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'setup') await setup(options(rest));
  else if (mode === 'setup-runtime') setupRuntime();
  else if (mode === 'setup-stop') await setupStop(options(rest));
  else fail('用法见 scripts/setup-mac.mjs 开头。');
} catch (error) {
  console.error(error instanceof Stop ? error.message : '安装未完成：' + (error?.message ?? error));
  process.exitCode = 1;
}
