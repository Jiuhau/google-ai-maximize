// MCP tools that only look: a task by its ID, and the allowance left. They answer at once, create no
// task and send nothing to Google that generates. Like reading tasks:///<id> and the `tools` command,
// they are not under the pool and tool switches, which decide what may be submitted.
// See docs/runtime.md.
import { taskContent } from './task-images.js';
import { localNames } from './account-names.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { describeIssues } from './refusals.js';
import { unfinished } from './task-state.js';
import { notebookPrices, quotaDetails } from './quota-status.js';
import { quotaLogins } from './quota-logins.js';
import { poolSupported } from './platform.js';

const maxWaitSeconds = 60; // Under the bridge's 75 s for one call and Codex's 90 s.
// How long the pools that read a real figure are given, all told, inside one allowance query.
const readQuotaMs = 20_000;
const poolIds = ['gemini', 'aistudio', 'aimode', 'flowmusic', 'flow', 'notebook'];
// The pools that read a real figure of their own. The others only know what their records say.
const counted = new Set(['gemini', 'flowmusic', 'flow', 'notebook']);
// Operations that cost no quota: an account left with only these cannot take new work.
const reads = new Set(['get', 'versions', 'status', 'list', 'history']);
const noNumbers = 'Google 不提供剩余额度';

const taskSchema = z.strictObject({
  id: z.string().min(1).max(128).describe('任务编号：工具调用返回的 id，不是 requestId'),
  waitSeconds: z.number().int().min(0).max(maxWaitSeconds).optional()
    .describe(`任务没结束时最多等这么多秒再返回，不填不等，最多 ${maxWaitSeconds}`),
});
const quotaSchema = z.strictObject({
  noBrowser: z.boolean().optional().describe('只用现有会话读取最新额度，不启动专用浏览器。会话失效时返回原因。'),
  pool: z.enum(poolIds).optional().describe('只看一个池：gemini（Gemini 网页版）、aistudio、aimode、flowmusic、flow、notebook。不填看全部'),
  accountId: z.string().min(1).max(128).optional().describe('只看一个账号，可填本机中文名或原 ID'),
});

const content = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function geminiAccount({ id, enabled, quotaState, supportedOperations, reason, windows, checkedAt, refreshing, pending }) {
  return {
    accountId: id,
    enabled,
    usable: Object.values(supportedOperations ?? {}).some(ops => ops.some(op => !reads.has(op))),
    ...(reason && { reason }),
    quotaState,
    ...(windows && { windows }),
    ...(checkedAt && { observedAt: checkedAt }),
    ...(refreshing && { refreshing }),
    ...(pending && { pendingTaskId: pending.taskId }),
  };
}

export function createQueries({ home, getTask, store, gemini, logins }, { pollMs = 500, freshWaitMs = 8000 } = {}) {
  const lifetime = new AbortController();

  // False once there is no point in waiting any longer.
  async function pause(ms, signal) {
    try {
      await delay(Math.max(1, ms), undefined, { signal });
      return true;
    } catch {
      return false;
    }
  }

  async function task({ id, waitSeconds = 0 }, signal, requestId) {
    let found = await getTask(id);
    if (found == null) {
      return { isError: true, ...content(`没有找到任务 ${id}。任务编号是工具调用返回的 id（不是 requestId，也不是 videoId 这类对象编号）。`) };
    }
    const deadline = performance.now() + waitSeconds * 1000;
    while (unfinished(found) && performance.now() < deadline
        && await pause(Math.min(pollMs, deadline - performance.now()), signal)) {
      found = await getTask(id) ?? found;
    }
    return taskContent(home, found, requestId);
  }

  // The same listing the `tools` command shows, probes and cache included. An answer still being
  // refreshed is waited for a little: before a large job an old number is of no use.
  async function geminiAccounts(signal, accountId, noBrowser) {
    try {
      if (noBrowser) return { accounts: (await gemini.readQuota(accountId, signal)).map(geminiAccount) };
      const until = performance.now() + freshWaitMs;
      let { accounts } = await gemini.describe(accountId);
      while (accounts.some(account => account.refreshing) && performance.now() < until
          && await pause(pollMs, signal)) {
        ({ accounts } = await gemini.describe(accountId));
      }
      return { accounts: accounts.map(geminiAccount) };
    } catch {
      return { accounts: [], note: '这次没读到 Gemini 账号状态，稍后再试' };
    }
  }

  // The pools that keep their own records: what those say, as in the `tools` command. A pool that
  // can read a real figure is asked for a fresh one, which costs no quota — but only while it is
  // switched on, and only for as long as one call may take: a reading that drags on must not take
  // the other pools' answers down with it.
  async function recordedAccounts(catalog, pool, enabled, signal, accountId, noBrowser) {
    const tools = catalog.tools.filter(row => row.pool === pool).map(row => store.getTool(row.id));
    const active = pool !== 'notebook' || tools.some(tool => store.isToolEnabled(tool));
    const read = enabled && active && counted.has(pool) && tools.map(tool => tool?.poolQuota).find(Boolean);
    let rows;
    let note;
    if (read) {
      const budget = AbortSignal.any([AbortSignal.timeout(readQuotaMs), ...(signal ? [signal] : [])]);
      try { rows = await read(budget, accountId, noBrowser); } catch { note = '这次没读到剩余额度，下面是上一次读到的'; }
    }
    rows ??= tools.map(tool => tool?.poolAccounts).find(Boolean)?.() ?? [];
    return { accounts: rows.map(({ id, enabled: on, ...rest }) => ({
      accountId: id, enabled: on, resting: Boolean(rest.quotaExhausted || rest.paused || rest.picturesExhausted), ...rest,
    })), note };
  }

  async function quota({ pool, accountId, noBrowser }, signal) {
    let names;
    try {
      names = localNames(home);
      if (accountId) accountId = names.resolve(accountId);
    } catch (error) { throw new McpError(ErrorCode.InvalidParams, error.message); }
    const catalog = store.describe();
    const pools = {};
    const needsLogin = new Set();
    const reconcile = quotaLogins(home, store);
    const readings = [];
    for (const id of pool ? [pool] : poolIds) {
      const on = catalog.pools.find(item => item.id === id)?.enabled === true;
      const { accounts, note } = id === 'gemini' ? await geminiAccounts(signal, accountId, noBrowser) : await recordedAccounts(catalog, id, on, signal, accountId, noBrowser);
      const shown = accountId === undefined ? accounts : accounts.filter(account => account.accountId === accountId);
      readings.push({ id, on, shown, note });
    }
    const notices = reconcile(readings, logins?.list(accountId) ?? []);
    for (const { id, on, shown, note } of readings) {
      for (const account of shown) {
        const alert = notices.find(row => row.pool === id && row.accountId === account.accountId);
        if (on && alert && account.enabled) {
          const { pool, accountId, state, checkedAt, message } = alert;
          account.loginNotice = names.show({ pool, accountId, state, checkedAt, message });
          if (state === 'unknown' && (alert.reason || alert.error)) {
            account.reason ??= '最近检查未通过，请核对原账号、授权和用量。';
            account.usable = false;
          }
        }
        if (account.reason?.startsWith('LOGIN_REQUIRED: ')) {
          needsLogin.add(id + '/' + account.accountId);
          account.reason = account.reason.slice('LOGIN_REQUIRED: '.length);
        }
      }
      const missing = notices.filter(row => row.pool === id && row.state === 'loginRequired'
        && !shown.some(account => account.accountId === row.accountId));
      const empty = !poolSupported(id) ? '这台电脑的系统暂不支持这个额度池'
        : accountId === undefined ? '没有开通账号' : '这个池里没有这个账号';
      pools[id] = {
        enabled: on,
        ...(!counted.has(id) && { remaining: noNumbers }),
        accounts: shown.map(names.show),
        ...(on && missing.length && { loginNotices: missing.map(names.show) }),
        ...((note || !shown.length) && { note: note ?? empty }),
      };
    }
    const now = Date.now();
    for (const row of pools.notebook?.accounts ?? []) {
      if (row.estimates === undefined) continue;
      const prices = pools.notebook.enabled && row.enabled && !row.reason && !pools.notebook.note
        && notebookPrices(row, now);
      if (prices?.length) row.estimates = prices;
      else delete row.estimates;
    }
    return { readAt: new Date(now).toISOString(), pools, insights: quotaDetails(pools, catalog, needsLogin, now) };
  }

  async function readQuota(input = {}, signal) {
    const parsed = quotaSchema.safeParse(input);
    if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, '请核对池、账号和 noBrowser。');
    const combined = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    return quota(parsed.data, combined);
  }

  const tool = (name, description, inputSchema, answer) => ({
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: true },
    async call(input, signal, requestId) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid tool input: ' + describeIssues(parsed.error.issues, input));
      }
      return answer(parsed.data, AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]), requestId);
    },
  });

  return {
    readQuota,
    // Added to the description of every tool that answers with a task.
    resultHint: '返回任务编号后，用查任务的工具 task.get 取结果。',
    tools: [
      tool('task.get', '按任务编号查六个池的状态、结果、错误和产物，小图附预览。'
        + '可以用 waitSeconds 等任务结束；只读，不会发送、重发或取消。', taskSchema, task),
      tool('quota.status', '看剩余额度，只读，不发生成请求。Gemini 网页版和 Notebook 分别给出每个账号 5 小时和每周的剩余百分比、重置时间、观测时间和能不能用；'
        + 'Flow Music 给出每个账号现在剩多少积分、档位和最近几次发放；'
        + 'Flow 给出每个账号剩余点数、档位和月度刷新时间；'
        + 'AI Studio 和 AI Mode 没有剩余数字。insights 给出单位、来源、恢复倒计时和登录指引。',
      quotaSchema, async (input, signal) => content(await quota(input, signal))),
    ],
    // Ends the waits, so that the service can stop.
    close() {
      lifetime.abort();
    },
  };
}
