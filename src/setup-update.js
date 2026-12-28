import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';

const source = resolve(fileURLToPath(new URL('..', import.meta.url)));

function install(root) {
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'setup-runtime.ps1')],
    { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error();
}

function inside(base, file) {
  const path = relative(base, file);
  return !isAbsolute(path) && !/^\.\.(?:[\\/]|$)/.test(path);
}

// The same exclusive transaction as serve(). Never stop a supervisor or its child.
// Keep the lock through both publish and rollback, including account migration.
export function prepare({ home, root, stage, checkOnly = false, run = install, note = console.log }) {
  if ((inside(root, home) && (stage || home !== join(root, '.rehearsal'))) || inside(home, root) || (stage && (inside(stage, home) || inside(home, stage)))) {
    throw Error('安装目录和数据目录必须分开。');
  }
  mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(join(home, 'instance-lock.sqlite'));
  try {
    try { db.exec('BEGIN EXCLUSIVE'); }
    catch { throw Error('服务仍在运行或数据目录被占用，未替换程序。'); }
    if (checkOnly) return;
    const saved = [];
    const id = randomUUID();
    function preserve(path) {
      if (!existsSync(path)) return;
      if (lstatSync(path).isSymbolicLink()) throw Error();
      const backup = stage ? path + '.previous-' + id
        : join(dirname(root), basename(root) + '.previous-' + id + '-' + basename(path));
      renameSync(path, backup);
      saved.push([path, backup]);
      note('回退备份 ' + backup);
    }
    try {
      if (stage) {
        preserve(root);
        renameSync(stage, root);
      } else {
        preserve(join(root, 'node_modules'));
        preserve(join(root, 'direct', '.venv'));
      }
      run(root);
    } catch {
      try {
        for (const [path, backup] of saved.reverse()) {
          if (existsSync(path)) renameSync(path, backup + '.failed');
          renameSync(backup, path);
        }
      } catch { throw Error('自动回退未完成，请保留备份，关闭占用程序后按文档还原。'); }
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
      const target = process.argv[2];
      if (target) {
        const suffix = source.slice(resolve(target).length);
        if (!source.startsWith(resolve(target)) ||
            !/^\.download-[\da-f-]{36}([\\/]google-ai-maximize-main)?$/i.test(suffix)) throw Error('无效的更新目录。');
      }
      prepare({ home, root: target ? resolve(target) : source, stage: target ? source : undefined });
    }
  } catch (error) {
    console.error(error.code ? '检查服务或安装目录失败，未完成安装。' : error.message);
    process.exitCode = 1;
  }
}
