import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { environmentKeys } from './gemini/direct.js';
import { loginMessage } from './login-status.js';
import { knownIds } from './notebook-contracts.js';
import { installer, venvPython } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'direct', 'notebook_worker.py');
const messages = {
  NOT_INSTALLED: '缺少 Notebook 组件，请在项目目录运行 ' + installer + '。',
  WORKER_TIMEOUT: 'Notebook 进程超时或中断。',
  INVALID_RESPONSE: '无法核实 Notebook 返回的结果。',
  DOWNLOAD_FAILED: '成品已生成，下载或保存失败。',
  NOT_READY: '成品还没有就绪。',
  INVALID_FILE: '文件不安全、格式不符或暂存失败，请检查本机 UTF-8 文本或 PDF（最多 10 MiB）及目录权限。',
  INVALID_URL: '无法确认网页地址公开可访问，请使用公开 HTTPS 网页。',
};

export function failure(code, remoteState, detail, ids = {}) {
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) code = 'INVALID_RESPONSE';
  const reason = typeof detail === 'string' && detail.trim()
    ? detail.replace(/https?:\/\/\S+/gi, '[链接已隐藏]').slice(0, 500) : messages[code] ?? '请检查账号、权限和用量。';
  const hint = ids.artifactId ? '使用原账号、notebookId 和 artifactId 调用 notebook.studio 的 get 取件。'
    : remoteState === 'notStarted' ? '未提交。' : '请在原账号只读核对笔记本记录，不要重发。';
  return Object.assign(Error(code + ': ' + reason + ' ' + hint), {
    code, remoteState, statusCode: 503, unsettled: remoteState === 'unknown',
  });
}

export function runWorker(home, request, { signal, spawnProcess = spawn, progress, writing }) {
  return new Promise((resolveResult, reject) => {
    const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
    if (signal.aborted) return reject(failure('WORKER_TIMEOUT', 'notStarted'));
    if (spawnProcess === spawn && (!existsSync(python) || !existsSync(script))) return reject(failure('NOT_INSTALLED', 'notStarted'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      environmentKeys.test(key) && !/^(https?|all)_proxy$/i.test(key)));
    if (existsSync(join(home, 'legacy-proxy'))) env.GAM_PROXY ||= 'http://127.0.0.1:7897';
    let child;
    try {
      child = spawnProcess(python, ['-I', '-B', script], {
        cwd: root, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...env, GAM_HOME: resolve(home), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } catch { return reject(failure('NOT_INSTALLED', 'notStarted')); }

    let submitted = false;
    let stopped;
    let size = 0;
    let line = '';
    let final;
    const stop = code => {
      if (stopped) return;
      stopped = code;
      child.kill();
    };
    const abort = () => stop('WORKER_TIMEOUT');
    signal.addEventListener('abort', abort, { once: true });
    function receive(raw) {
      const message = JSON.parse(raw);
      if (final || !message || typeof message !== 'object') throw Error();
      if (message.event === 'submitted') {
        submitted = true;
        if (message.ready !== undefined && typeof message.ready !== 'boolean') throw Error();
        progress(knownIds.parse(message), { submitted: true, ready: message.ready === true });
      } else if (typeof message.ok === 'boolean') final = message;
      else throw Error();
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stopped) return;
      size += Buffer.byteLength(chunk);
      if (size > 8 * 1024 * 1024) return stop('INVALID_RESPONSE');
      const lines = (line + chunk).split('\n');
      line = lines.pop();
      try { for (const raw of lines) receive(raw); } catch { stop('INVALID_RESPONSE'); }
    });
    child.stdout.on('error', () => stop('INVALID_RESPONSE'));
    child.stdin.on('error', () => stop('INVALID_RESPONSE'));
    child.on('error', () => stop('NOT_INSTALLED'));
    child.once('close', () => {
      signal.removeEventListener('abort', abort);
      const uncertain = submitted || (writing && stopped !== 'NOT_INSTALLED') ? 'unknown' : 'notStarted';
      try {
        if (stopped) return reject(failure(stopped, uncertain));
        if (line) receive(line);
        if (final.ok) return resolveResult(final.result);
        const { code, message, remoteState } = final.error;
        if (!['notStarted', 'unknown', 'completed'].includes(remoteState)) throw Error();
        const ids = knownIds.parse(final.error);
        // Preflight failures echo the input IDs. They are not submission receipts.
        if ((submitted || remoteState !== 'notStarted') && Object.keys(ids).length) progress(ids);
        const state = code === 'NOT_READY' || submitted && remoteState === 'notStarted' ? 'unknown' : remoteState;
        // Worker diagnostics can become task history or quota failure reasons.
        const detail = typeof message === 'string' && !/expectedIdentity|fileSha256/i.test(message)
          && ![request.expectedIdentity, request.fileSha256].some(value => value && message.includes(value)) ? message : undefined;
        reject(failure(code, state, code === 'LOGIN_REQUIRED' ? loginMessage(request.accountId, home) : detail, ids));
      } catch { reject(failure('INVALID_RESPONSE', uncertain)); }
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}
