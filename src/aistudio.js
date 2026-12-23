// The AI Studio web pool: text generation on the subscription's own AI Studio allowance, through
// the page in the account's dedicated browser. See docs/aistudio.md and direct/aistudio.py.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { environmentKeys, recordTiming } from './gemini/direct.js';
import { refusal } from './refusals.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'direct', 'aistudio.py');
const outputLimit = 8 * 1024 * 1024;
// The worker's own limits: 45 s for the page, 600 s for the reply, and the steps around them.
// It reports what it knows when one is reached; this only ends a worker that hangs.
const budgetMs = 12 * 60_000;

// Text models the page offers to a Pro account without an API key (2026-12-23).
export const studioModels = ['gemini-4-hydrogen', 'gemini-helium', 'gemini-4-neon', 'gemini-3.8-flash',
  'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'];

const inputSchema = z.strictObject({
  prompt: z.string().min(1).max(100_000).refine(value => value.trim().length > 0, '不能为空白'),
  model: z.enum(studioModels).default(studioModels[0]),
  thinking: z.enum(['minimal', 'low', 'medium', 'high', 'extraHigh']).optional()
    .describe('不填用模型自己的默认档；各模型支持的档位不同，不支持时报 UNSUPPORTED_SETTING，不发送'),
  webSearch: z.boolean().optional().describe('联网搜索，不填就是开'),
  accountId: z.string().min(1).optional(),
  requestId: z.string().min(1).max(128).refine(value => value.trim().length > 0, '不能为空白')
    .describe('全局唯一，只有重试同一请求时沿用'),
});

const reasons = {
  LOGIN_REQUIRED: '专用浏览器里的登录已失效，请运行 direct-check.cmd --login 重新登录。',
  ACCOUNT_BUSY: '该账号的专用浏览器或会话正在被别的程序使用，稍后再试。',
  BROWSER_UNAVAILABLE: '专用浏览器没能打开。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  INVALID_PROXY: '代理地址无效，请检查 GAM_PROXY。',
  INVALID_REQUEST: '请求内容无效。',
  NOT_INSTALLED: '缺少 Python 环境，请运行 uv sync --frozen --project direct --python 3.13。',
  CONSENT_REQUIRED: 'AI Studio 有需要账号本人处理的页面，请本人在专用浏览器里打开 AI Studio 处理。',
  MODEL_UNAVAILABLE: '这个账号的页面上用不了这个模型。',
  UNSUPPORTED_SETTING: '这个模型不支持所选的设置。',
  PAID_KEY: '页面可能选了付费 API 密钥，为避免扣费没有发送。',
  PAGE_CHANGED: 'AI Studio 页面和预期不一样，可能改版了。',
  VERIFICATION_REQUIRED: 'Google 要求人机验证，需要本人在专用浏览器里处理。',
  STUDIO_QUOTA_EXHAUSTED: 'AI Studio 网页额度用完或被限速，等页面写的时间过后再用。',
  PERMISSION_DENIED: 'Google 拒绝了这次生成（页面提示权限不足）。',
  STUDIO_ERROR: 'AI Studio 报错，没有给出回复。',
  STUDIO_EMPTY: 'AI Studio 停下来了，但没有给出回复。',
  STUDIO_UNCONFIRMED: '已按运行，但没能确认结果。',
  REPLY_TIMEOUT: '已发出，等了 10 分钟还没有生成完。',
  WORKER_TIMEOUT: '操作网页的进程中断或超时。',
  WORKER_ERROR: '操作网页的进程出错。',
};
const states = {
  notStarted: '没有发送，不耗额度。',
  completed: '已经发送过一次，服务不会自动重发。',
  unknown: '可能已经发送并耗了额度，结果没有拿到，服务也没有办法取回。服务不会自动重发。',
};

export class StudioError extends Error {
  constructor(code, remoteState, detail) {
    const known = Object.hasOwn(reasons, code) ? code : 'WORKER_ERROR';
    const words = typeof detail === 'string' && detail.trim() ? `页面情况：${detail.trim().slice(0, 300)} ` : '';
    super(`${known}: ${reasons[known]}${words}${states[remoteState]}`);
    this.code = known;
    this.remoteState = remoteState;
    this.statusCode = remoteState === 'unknown' ? 409 : 503;
  }
}

const settingsFile = home => join(home, 'aistudio.json');

// Which account this pool may use. Kept apart from the operations accepted in accounts.json:
// those stand for a readable quota, which AI Studio does not offer.
export function studioAccount(home) {
  try {
    const { accountId } = JSON.parse(readFileSync(settingsFile(home), 'utf8'));
    return typeof accountId === 'string' && accountId ? accountId : undefined;
  } catch { return undefined; }
}

export function setStudioAccount(home, accountId) {
  const file = settingsFile(home);
  if (accountId === undefined) return rmSync(file, { force: true });
  const temporary = `${file}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ accountId }) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

function parseReply(line) {
  const reply = JSON.parse(line);
  if (reply.ok === true && typeof reply.result?.text === 'string' && reply.result.text.trim()
      && ['markdown', 'plain'].includes(reply.result.format) && Array.isArray(reply.result.sources)) return reply;
  if (reply.ok === false && Object.hasOwn(states, reply.error?.remoteState)) return reply;
  throw new Error();
}

// One prompt, one process. Killing it also ends its browser.
function runWorker(home, request, signal, spawnProcess) {
  return new Promise((resolveResult, reject) => {
    let submitted = false;
    const fail = (code, state = submitted ? 'unknown' : 'notStarted', detail) => reject(new StudioError(code, state, detail));
    const python = process.env.GAM_DIRECT_PYTHON || join(root, 'direct', '.venv', 'Scripts', 'python.exe');
    if (spawnProcess === spawn && !existsSync(python)) return fail('NOT_INSTALLED');
    if (signal.aborted) return fail('WORKER_TIMEOUT');
    let child;
    try {
      child = spawnProcess(python, ['-I', worker], {
        cwd: root, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => environmentKeys.test(key))),
          GAM_HOME: resolve(home), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } catch { return fail('NOT_INSTALLED'); }
    const chunks = [];
    let size = 0;
    let stopped;
    const stop = code => { stopped ??= code; child.kill(); };
    const abort = () => stop('WORKER_TIMEOUT');
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > outputLimit) return stop('WORKER_ERROR');
      chunks.push(chunk);
      if (!submitted && Buffer.concat(chunks).toString('utf8').startsWith('{"event":"submitted"}\n')) submitted = true;
    });
    child.stdin.on('error', () => stop('WORKER_ERROR'));
    child.on('error', () => stop('NOT_INSTALLED'));
    child.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (stopped) return fail(stopped);
      let reply;
      try { reply = parseReply(Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').at(-1)); }
      catch { return fail('WORKER_ERROR'); }
      if (reply.ok) resolveResult(reply.result);
      else fail(reply.error.code, reply.error.remoteState, reply.error.message);
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}

export function createStudioTool(home, gemini, { spawnProcess = spawn, timeoutMs = budgetMs } = {}) {
  function unavailable() {
    const id = studioAccount(home);
    if (!id) return 'AI Studio 未开通：运行 node src/accounts-cli.js aistudio-on <账号别名>';
    if (!gemini.dedicated(id)) return `AI Studio 指定的账号 ${id} 不存在、已停用或不是直连账号`;
  }

  return {
    name: 'aistudio.generate',
    pool: 'aistudio',
    group: '对话调研',
    description: '用订阅在 AI Studio 网页的每日额度生成文字，可选模型和思考档位；和 Gemini Apps 的额度分开算，每次都是新对话。',
    inputSchema,
    unavailable,

    // The account the task belongs to, so that it queues with everything else done with it.
    bind(input) {
      const reason = unavailable();
      if (reason) throw refusal(404, reason);
      const id = studioAccount(home);
      if (input.accountId !== undefined && input.accountId !== id) {
        throw refusal(404, `AI Studio 只开通了账号 ${id}`);
      }
      return id;
    },

    async execute(input, { signal, accountId, assertEnabled }) {
      const { prompt, model, thinking, webSearch } = input;
      const startedAt = Date.now();
      let worker;
      try {
        return await gemini.occupy(accountId, () => {
          assertEnabled?.();
          // It may have waited for hours: the pool can be off or on another account by now.
          if (unavailable() || studioAccount(home) !== accountId) {
            throw Object.assign(new Error('AI Studio 已关闭或换了账号，没有发送。'), { statusCode: 409 });
          }
          worker = runWorker(home, { accountId, prompt, model, ...(thinking && { thinking }),
            ...(webSearch !== undefined && { webSearch }) },
          AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]), spawnProcess);
          return worker;
        });
      } catch (error) {
        // Without a worker nothing can have been sent.
        throw worker ? error : Object.assign(error, { remoteState: 'notStarted' });
      } finally {
        if (worker) recordTiming(home, { at: new Date(startedAt).toISOString(), accountId, action: 'aistudio', model,
          totalMs: Date.now() - startedAt });
      }
    },
  };
}
