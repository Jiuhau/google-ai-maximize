import { loginMessage, loginTracker } from './login-status.js';
// The AI Mode pool: questions to the AI Mode of Google Search on the subscription's accounts.
// The part that talks to Google is direct/aimode.py: it works the web page to ask, and reads
// existing conversations over HTTP. See docs/aimode.md.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { aiModeAccounts, aiModeStatus, notePause, noteQuota, noteRest, noteSuccess, pausedPool, quotaUntil } from './aimode-accounts.js';
import { localTime } from './aistudio-accounts.js';
import { environmentKeys, recordTiming } from './gemini/direct.js';
import { refusal } from './refusals.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'direct', 'aimode.py');
const outputLimit = 8 * 1024 * 1024;
// Ends a worker that hangs. The slowest way, over the offer to link apps, opens the page twice and
// waits for both: its limits add up to about 7 and a half minutes, and reading the history after an
// unknown outcome comes on top.
const budgetMs = 10 * 60_000;

const filled = value => value.trim().length > 0;
const models = ['Hydrogen', 'Helium', 'Neon', 'Carbon'];

const common = {
  accountId: z.string().min(1).optional(),
  requestId: z.string().min(1).max(128).refine(filled, '不能为空白').describe('全局唯一，只有重试同一请求时沿用'),
};
// `operation` may be left out: then it is a new question, as before there was a second one.
const operations = {
  search: { query: z.string().min(1).max(8000).refine(filled, '不能为空白').describe('要问的问题'),
    model: z.enum(models).optional().describe('页面上的模型。不填不碰选择器，页面默认 Hydrogen'), ...common },
  get: { conversationId: z.string().min(1).max(200).refine(filled, '不能为空白').describe('AI Mode 对话标识'), ...common },
};
const searchSchema = z.strictObject({
  operation: z.enum(Object.keys(operations)).optional()
    .describe('search（默认）：发一个新问题，必填 query。get：只读取回一条已有对话，不发问，必填 conversationId'),
  ...common,
  query: operations.search.query.optional(),
  model: operations.search.model,
  conversationId: operations.get.conversationId.optional(),
}).superRefine((value, ctx) => {
  const { operation = 'search', ...input } = value;
  const result = z.strictObject(operations[operation]).safeParse(input);
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue(issue);
});
const reads = input => input.operation === 'get';

const reasons = {
  LOGIN_REQUIRED: '',
  ACCOUNT_BUSY: '该账号的专用浏览器或会话正在被别的程序使用，稍后再试。',
  BROWSER_UNAVAILABLE: '专用浏览器没能打开。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  INVALID_PROXY: '代理地址无效，请检查 GAM_PROXY。',
  INVALID_REQUEST: '请求内容无效。',
  NOT_INSTALLED: '缺少 Python 环境，请运行 uv sync --frozen --project direct --python 3.13。',
  CONSENT_REQUIRED: 'AI Mode 有需要账号本人同意的内容，服务不代点。',
  PAGE_CHANGED: 'Google 的页面或回复和预期不一样，可能改版了。',
  MODEL_UNAVAILABLE: '没能在页面上选中指定的模型。',
  VERIFICATION_REQUIRED: 'Google 要求人机验证（或提示 unusual traffic）。',
  QUOTA_EXHAUSTED: 'AI Mode 额度用完或被限速。',
  SEARCH_UNANSWERED: 'AI Mode 没有给出回答。',
  CONVERSATION_NOT_FOUND: '没有找到这条对话（只查得到列表第一页里的）。',
  READ_FAILED: '读取没有成功。',
  BINDING_CHANGED: '专用浏览器里登录的账号和原来的不一致。',
  REPLY_TIMEOUT: '已发出，到时限还没有回答完。',
  WORKER_TIMEOUT: '查询进程中断或超时。',
  WORKER_ERROR: '查询进程出错。',
};
const states = {
  notStarted: '没有发送，不耗额度。',
  completed: '已经发送过一次，服务不会自动重发。',
  unknown: '可能已经发送并耗了额度，结果没有拿到。服务不会自动重发；回答可能在这个账号的 AI Mode 历史记录里。',
};

export class AiModeError extends Error {
  // `note` is about the pool and its accounts: until when it rests, which one was given up.
  constructor(code, remoteState, detail, note = '', account) {
    // A code nobody listed is passed on as it is, rather than hidden behind a general one.
    const known = typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? code : 'WORKER_ERROR';
    if (known === 'LOGIN_REQUIRED') detail = undefined;
    const words = typeof detail === 'string' && detail.trim() ? `页面情况：${detail.trim().slice(0, 300)} ` : '';
    super(known === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED: ' + loginMessage(account) + states[remoteState]
      : `${known}: ${Object.hasOwn(reasons, known) ? reasons[known] : ''}${words}${note}${states[remoteState]}`);
    this.code = known;
    this.detail = detail;
    this.note = note;
    this.remoteState = remoteState;
    this.statusCode = remoteState === 'unknown' ? 409 : 503;
  }
}

const restingNote = pause => `整个池暂停到 ${localTime(pause.until)}，不换号重发，那之后用新的 requestId 再试；`
  + '本人已经处理好验证的话，运行 node src/accounts-cli.js aimode-on <账号别名...> 马上解除。';

// Only what the tool promises, and only when it is all there.
function isAnswer(result) {
  return typeof result?.text === 'string' && filled(result.text) && Array.isArray(result.sources)
    && result.sources.every(source => typeof source?.title === 'string' && typeof source.url === 'string' && /^https?:\/\//.test(source.url))
    && [result.model, result.conversationId].every(value => value === undefined || typeof value === 'string' && filled(value));
}

function parseReply(line) {
  const reply = JSON.parse(line);
  if (reply.ok === true && isAnswer(reply.result)) return reply;
  if (reply.ok === false && Object.hasOwn(states, reply.error?.remoteState)) return reply;
  throw new Error();
}

// One request, one process, speaking the same protocol as direct/aistudio.py.
function spawnWorker(home, request, signal, spawnProcess, onSubmitted) {
  return new Promise((resolveResult, reject) => {
    let submitted = false;
    const fail = (code, state = submitted ? 'unknown' : 'notStarted', detail, more) =>
      reject(Object.assign(new AiModeError(code, state, detail, undefined, request.accountId), more));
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
      if (!submitted && Buffer.concat(chunks).toString('utf8').startsWith('{"event":"submitted"}\n')) {
        submitted = true;
        // A note that cannot be saved only costs looking the answer up later.
        try { onSubmitted?.(); } catch {}
      }
    });
    child.stdin.on('error', () => stop('WORKER_ERROR'));
    child.on('error', () => stop('NOT_INSTALLED'));
    child.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (stopped) return fail(stopped);
      let reply;
      try { reply = parseReply(Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').at(-1)); }
      catch { return fail('WORKER_ERROR'); }
      if (reply.ok) return resolveResult(reply.result);
      const { code, remoteState, message, partial } = reply.error;
      // Once it has left, nobody may say it never did: that would allow sending it again.
      fail(code, submitted && remoteState === 'notStarted' ? 'unknown' : remoteState, message, partial === true && { partial: true });
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}

export function createAiModeTools(home, gemini, { spawnProcess = spawn, timeoutMs } = {}) {
  const logins = loginTracker(home);
  const runWorker = (home, request, ...rest) =>
    logins.track(request.accountId, spawnWorker(home, request, ...rest));
  // A pause that could not be saved still holds for as long as the service runs.
  let held;
  const paused = () => pausedPool(home) ?? (Date.parse(held?.until) > Date.now() ? held : undefined);
  function checkPause() {
    const pause = paused();
    if (pause) throw new AiModeError('VERIFICATION_REQUIRED', 'notStarted', undefined, restingNote(pause));
  }

  // A pause is not said here: the tool stays listed, so that a caller is told until when.
  function unavailable() {
    const ids = aiModeAccounts(home);
    if (!ids.length) return 'AI Mode 未开通：运行 node src/accounts-cli.js aimode-on <账号别名...>';
    if (!ids.some(id => gemini.dedicated(id))) return `AI Mode 指定的账号 ${ids.join('、')} 不存在、已停用或不是直连账号`;
  }

  // The accounts that can take it, in order. A single account and one the caller chose are always
  // tried: Google has the last word.
  function accounts(input) {
    const { accountId } = input;
    const ids = aiModeAccounts(home);
    if (accountId !== undefined) return [accountId];
    // A conversation is on one account: no other can take its place.
    if (reads(input)) return ids.slice(0, 1);
    return ids.length < 2 ? ids : ids.filter(id => gemini.dedicated(id) && !quotaUntil(home, id));
  }

  // Refused before anything is queued, with the account the task belongs to when not.
  function bind(input) {
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = aiModeAccounts(home);
    if (input.accountId !== undefined && !ids.includes(input.accountId)) {
      throw refusal(404, `AI Mode 只开通了账号 ${ids.join('、')}`);
    }
    if (input.accountId !== undefined && !gemini.dedicated(input.accountId)) {
      throw refusal(404, `AI Mode 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    if (reads(input) && input.accountId === undefined && ids.length > 1) {
      throw refusal(400, `get 要带 accountId（取 search 结果里的那个）：AI Mode 开通了 ${ids.join('、')}`);
    }
    checkPause();
    const [id] = accounts(input);
    if (id) return id;
    const used = ids.map(id => [id, quotaUntil(home, id)]).filter(([, until]) => until);
    throw new AiModeError('QUOTA_EXHAUSTED', 'notStarted', undefined,
      `${used.map(([id, until]) => `${id} 预计 ${localTime(until)} 恢复`).join('；')}。`);
  }

  async function attempt(request, { signal, assertEnabled, onProgress }) {
    const { accountId, action } = request;
    const startedAt = Date.now();
    let started = false;
    // A read changes nothing on the account, so it runs beside whatever holds it. Looking a question
    // up after a restart takes its turn: renewing the session then must not get in a new question's way.
    const occupy = action === 'get' ? (_, run) => run() : (id, run) => gemini.occupy(id, run);
    try {
      return await occupy(accountId, async () => {
        assertEnabled?.();
        // It may have waited for hours: the pool can be off, on another account or resting by now.
        if (!gemini.dedicated(accountId) || !aiModeAccounts(home).includes(accountId)) {
          throw Object.assign(new Error('AI Mode 已关闭或换了账号，没有发送。'), { statusCode: 409 });
        }
        checkPause();
        started = true;
        try {
          return await runWorker(home, request,
            AbortSignal.any([AbortSignal.timeout(timeoutMs ?? budgetMs), ...(signal ? [signal] : [])]), spawnProcess,
            // Kept with the task: should this process end now, the history is searched from then on.
            () => onProgress?.({ submittedAt: new Date().toISOString(), sentTo: accountId }));
        } catch (error) {
          if (error.code !== 'VERIFICATION_REQUIRED') throw error;
          // Noted before the account is let go, so that whatever waits for it does not send.
          const { pause, saved } = notePause(home, error.detail);
          if (!saved) held = pause;
          throw new AiModeError(error.code, error.remoteState, error.detail, restingNote(pause));
        }
      });
    } catch (error) {
      // Without a worker nothing can have been sent.
      throw started ? error : Object.assign(error, { remoteState: 'notStarted' });
    } finally {
      if (started) recordTiming(home, { at: new Date(startedAt).toISOString(), accountId,
        action: action === 'search' ? 'aimode' : `aimode-${action}`,
        totalMs: Date.now() - startedAt });
    }
  }

  const named = sources => sources.map(({ title, url }) => ({ title, url }));
  const answered = ({ text, sources, model, conversationId }, accountId) => ({ text, sources: named(sources), accountId,
    ...(model && { model }), ...(conversationId && { conversationId }) });

  // Reads one conversation. No question is asked, so nothing about the allowance is noted.
  async function read(input, context) {
    const { accountId } = context;
    const result = await attempt({ accountId, action: 'get', conversationId: input.conversationId }, context);
    const { conversationId, title, createdAt, text, sources, complete, turns } = result;
    return { conversationId, title, createdAt, text, sources: named(sources), accountId,
      ...(complete === false && { complete }),
      ...(turns && { turns: turns.map(turn => ({ ...turn, sources: named(turn.sources) })) }) };
  }

  // Goes on to the next account only when this one's allowance is certainly used up.
  async function work(input, context) {
    const { changeAccount } = context;
    const several = aiModeAccounts(home).length > 1;
    const left = [];
    let { accountId } = context;
    for (;;) {
      // Found out while this one was queued.
      const known = several && changeAccount && quotaUntil(home, accountId);
      try {
        if (known) {
          throw new AiModeError('QUOTA_EXHAUSTED', 'notStarted', undefined, `${accountId} 预计 ${localTime(known)} 恢复。`);
        }
        const result = await attempt({ accountId, action: 'search', query: input.query,
          ...(input.model && { model: input.model }) }, context);
        noteSuccess(home, accountId);
        return { ...answered(result, accountId), ...(left.length && { switchedFrom: left }) };
      } catch (error) {
        if (!(error instanceof AiModeError)) throw error;
        const limit = error.code === 'QUOTA_EXHAUSTED';
        // With part of an answer the request is not sent again, and the account only rests for a while.
        if (limit && !known) (error.partial ? noteRest : noteQuota)(home, accountId, error.detail);
        const gone = [...left.map(item => item.accountId), accountId];
        const next = limit && !error.partial && error.remoteState !== 'unknown' && several && changeAccount
          ? accounts(input).filter(id => !gone.includes(id)) : [];
        if (next.length) {
          left.push({ accountId, code: error.code });
          accountId = await changeAccount(next);
          continue;
        }
        if (!left.length) throw error;
        throw new AiModeError(error.code, error.remoteState, error.detail,
          `${error.note}这是账号 ${accountId} 的结果，之前因 ${left.map(item => `${item.accountId} ${item.code}`).join('、')} 换过号。`, accountId);
      }
    }
  }

  // For a question cut off with its process, after a restart: reads the account's history for it,
  // once and only reading. Nothing when that cannot be done, or not now.
  function lookBack({ id, tool, accountId, input, progress }, tasks) {
    if (reads(input) || progress?.sentTo !== accountId || !progress.submittedAt) return;
    // Another request may have asked the very same then: history cannot tell whose answer is whose.
    const sent = Date.parse(progress.submittedAt);
    if (tasks.some(other => other.id !== id && other.tool === tool && other.accountId === accountId
        && other.input.query === input.query && other.remoteState !== 'notStarted'
        && Date.parse(other.createdAt) <= sent + 300_000 && Date.parse(other.updatedAt) >= sent - 30_000)) return;
    if (paused() || !aiModeAccounts(home).includes(accountId) || !gemini.dedicated(accountId)) return;
    return async signal => answered(await attempt({ accountId, action: 'find', query: input.query,
      sentAt: sent / 1000, ...(input.model && { model: input.model }) }, { signal }), accountId);
  }

  return [{
    name: 'aimode.search',
    pool: 'aimode',
    group: '对话调研',
    description: '在 Google 搜索的 AI Mode 里提问，返回回答和来源链接，每次都是新提问，不能追问和附文件。可选模型。百科类问题可能没有来源链接。'
      + 'operation 不填就是提问；get 按对话标识只读取回已有对话，不发问。',
    operations: Object.keys(operations),
    viewOf: operation => ({ shape: operations[operation] }),
    inputSchema: searchSchema,
    unavailable,
    bind,
    accounts,
    concurrent: reads,
    lookBack,
    poolAccounts: () => logins.report(aiModeStatus(home, id => Boolean(gemini.dedicated(id)))),
    execute: (input, context) => (reads(input) ? read : work)(input, context),
  }];
}
