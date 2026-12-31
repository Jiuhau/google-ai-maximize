import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';
import { installer, setupScript, windows } from './platform.js';

const source = resolve(fileURLToPath(new URL('..', import.meta.url)));

// The installer's own script of that name: setup.ps1 on Windows, setup-mac.mjs elsewhere.
function powershell(root, script, args = []) {
  const [program, argv] = windows
    ? [join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', script), ...args]]
    : setupScript(root, script.replace(/\.ps1$/, ''), args);
  const result = spawnSync(program, argv, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error();
}

function inside(base, file) {
  const path = relative(base, file);
  return !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path);
}

// Prepare a fast forward without moving .git, worktrees, ignored data or local settings.
// Only advance the branch after the replacement service passed its health check.
function fastForward(root, stage) {
  const git = (cwd, ...args) => {
    const child = spawnSync(windows ? 'git.exe' : 'git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
    if (child.status !== 0) throw Error();
    return child.stdout.trim();
  };
  const before = git(root, 'rev-parse', 'HEAD');
  const after = git(stage, 'rev-parse', 'HEAD');
  if (git(root, 'branch', '--show-current') !== 'main' || git(root, 'status', '--porcelain')) throw Error();
  git(root, 'fetch', '--no-tags', '--no-write-fetch-head', stage, after);
  git(root, 'merge-base', '--is-ancestor', before, after);
  git(root, 'read-tree', '-m', '-u', before, after);
  return {
    commit() { git(root, 'update-ref', '-m', 'Update installation', 'refs/heads/main', after, before); },
    undo() { git(root, 'read-tree', '-m', '-u', after, before); },
  };
}

export function prepare({ home, root, stage, checkOnly = false, run = path => powershell(path, 'setup-runtime.ps1'),
  verify, deactivate, offline, startOnly, note = console.log }) {
  if ((inside(root, home) && (stage || home !== join(root, '.rehearsal'))) || inside(home, root) || (stage && (inside(stage, home) || inside(home, stage)))) {
    throw Error('安装目录和数据目录必须分开。');
  }
  mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'instance-lock.sqlite'));
  try {
    try { db.exec('BEGIN EXCLUSIVE'); }
    catch { throw Error('服务仍在运行或数据目录被占用，未替换程序。'); }
    if (checkOnly) return;
    const fresh = !existsSync(root) || (!existsSync(join(root, 'node_modules'))
      && !existsSync(join(root, 'direct', '.venv')) && (!stage || readdirSync(root).length === 0));
    const saved = [];
    const id = randomUUID();
    const gitUpdate = stage && existsSync(join(root, '.git'));
    let revision;
    let verifying = false;
    function preserve(path) {
      if (!existsSync(path)) return;
      if (lstatSync(path).isSymbolicLink()) throw Error();
      const backup = stage && !gitUpdate ? path + '.previous-' + id
        : join(dirname(root), basename(root) + '.previous-' + id + '-' + basename(path));
      renameSync(path, backup);
      saved.push([path, backup]);
      note('回退备份 ' + backup);
    }
    try {
      if (startOnly) {
        if (!verify) throw Error();
      } else if (stage && !gitUpdate) {
        preserve(root);
        renameSync(stage, root);
      } else {
        if (gitUpdate) revision = fastForward(root, stage);
        preserve(join(root, 'node_modules'));
        preserve(join(root, 'direct', '.venv'));
      }
      if (!startOnly) run(root);
      if (verify) {
        db.exec('ROLLBACK');
        verifying = true;
        verify(root);
      }
      revision?.commit();
    } catch {
      try {
        if (verifying) {
          let retry = false;
          try { deactivate?.(root); }
          catch { if (!offline) throw Error(); retry = true; }
          db.exec('BEGIN EXCLUSIVE');
          if (retry) offline(root);
        }
        revision?.undo();
        for (const [path, backup] of saved.reverse()) {
          if (existsSync(path)) renameSync(path, backup + '.failed');
          renameSync(backup, path);
        }
      } catch {
        throw Object.assign(Error('自动回退未完成，请保留备份，关闭占用程序后按文档还原。'), { unsafeRollback: true });
      }
      if (fresh && existsSync(join(root, installer))) throw Error('首次安装未完成。请在已下载的程序目录运行 ' + installer + ' 续装。');
      if (fresh) throw Error('首次安装未完成，请重新运行原安装命令。');
      throw Error('安装失败，已保留原有版本和数据。');
    }
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const home = dataHome();
    if (process.env.GAM_REPAIR_HOME && resolve(process.env.GAM_REPAIR_HOME) !== home) throw Error('修复数据目录不一致。');
    if (process.argv[2] === 'check') {
      if (!existsSync(join(home, 'instance-lock.sqlite'))) process.exit(0);
      prepare({ home, root: source, checkOnly: true });
    } else {
      const startOnly = process.argv[2] === 'start';
      const target = startOnly || process.argv[2] === 'local' ? undefined : process.argv[2];
      if (target) {
        const suffix = source.slice(resolve(target).length);
        if (!source.startsWith(resolve(target)) ||
            !/^\.download-[\da-f-]{36}([\\/]google-ai-maximize-main)?$/i.test(suffix)) throw Error('无效的更新目录。');
      }
      const activate = process.argv[3];
      const root = target ? resolve(target) : source;
      process.env.GAM_SETUP_TRANSACTION = randomUUID();
      try {
        prepare({ home, root, startOnly, stage: target ? source : undefined,
          ...(activate && {
            verify: path => powershell(path, 'setup.ps1', ['-Fix', 'service']),
            deactivate: path => powershell(path, 'setup.ps1', ['-Rollback', activate]),
            offline: path => powershell(path, 'setup.ps1', ['-Rollback', activate, '-Offline']),
          }) });
      } finally {
        try { unlinkSync(join(root, process.env.GAM_SETUP_TRANSACTION + '.tmp')); } catch { /* no new task */ }
      }
    }
  } catch (error) {
    console.error(error.code ? '检查服务或安装目录失败，未完成安装。' : error.message);
    process.exitCode = error.unsafeRollback ? 2 : 1;
  }
}
