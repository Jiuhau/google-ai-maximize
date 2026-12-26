// MCP tools that only look: a task by its ID, and the allowance left. They answer at once, create no
// task and send nothing to Google that generates. Like reading tasks:///<id> and the `tools` command,
// they are not under the pool and tool switches, which decide what may be submitted.
// See docs/runtime.md.
import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { describeIssues } from './refusals.js';
import { unfinished } from './task-state.js';

const maxWaitSeconds = 60; // Under the bridge's 75 s for one call and Codex's 90 s.
const poolIds = ['gemini', 'aistudio', 'aimode', 'flowmusic'];
// The pools that publish a real figure of their own.
const counted = new Set(['gemini', 'flowmusic']);
// Operations that cost no quota: an account left with only these cannot take new work.
const reads = new Set(['get', 'versions', 'status', 'list', 'history']);
const noNumbers = 'Google 不提供剩余额度';

const taskSchema = z.strictObject({
  id: z.string().min(1).max(128).describe('任务编号：工具调用返回的 id，不是 requestId'),
  waitSeconds: z.number().int().min(0).max(maxWaitSeconds).optional()
    .describe(`任务没结束时最多等这么多秒再返回，不填不等，最多 ${maxWaitSeconds}`),
});
const quotaSchema = z.strictObject({
  pool: z.enum(poolIds).optional().describe('只看一个池：gemini（Gemini 网页版）、aistudio、aimode、flowmusic。不填看全部'),
  accountId: z.string().min(1).max(128).optional().describe('只看一个账号'),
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

export function createQueries({ getTask, store, gemini }, { pollMs = 500, freshWaitMs = 8000 } = {}) {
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

  async function task({ id, waitSeconds = 0 }, signal) {
    let found = await getTask(id);
    if (found == null) {
      return { isError: true, ...content(`没有找到任务 ${id}。任务编号是工具调用返回的 id（不是 requestId，也不是 videoId 这类对象编号）。`) };
    }
    const deadline = performance.now() + waitSeconds * 1000;
    while (unfinished(found) && performance.now() < deadline
        && await pause(Math.min(pollMs, deadline - performance.now()), signal)) {
      found = await getTask(id) ?? found;
    }
    return content(found);
  }

  // The same listing the `tools` command shows, probes and cache included. An answer still being
  // refreshed is waited for a little: before a large job an old number is of no use.
  async function geminiAccounts(signal) {
    try {
      const until = performance.now() + freshWaitMs;
      let { accounts } = await gemini.describe();
      while (accounts.some(account => account.refreshing) && performance.now() < until
          && await pause(pollMs, signal)) {
        ({ accounts } = await gemini.describe());
      }
      return { accounts: accounts.map(geminiAccount) };
    } catch {
      return { accounts: [], note: '这次没读到 Gemini 账号状态，稍后再试' };
    }
  }

  // The pools that keep their own records: what those say, as in the `tools` command. One that can
  // read a real figure reads it first, so that nobody plans a large job on an old note.
  async function recordedAccounts(catalog, pool, signal) {
    const tools = catalog.tools.filter(row => row.pool === pool).map(row => store.getTool(row.id));
    const refresh = tools.map(tool => tool.refreshQuota).find(Boolean);
    if (refresh) {
      try { await refresh(signal); } catch { /* The listing says when it was last read. */ }
    }
    const status = tools.map(tool => tool.poolAccounts).find(Boolean);
    return { accounts: (status?.() ?? []).map(({ id, enabled, ...rest }) => ({
      accountId: id, enabled, resting: Boolean(rest.quotaExhausted || rest.paused), ...rest,
    })) };
  }

  async function quota({ pool, accountId }, signal) {
    const catalog = store.describe();
    const pools = {};
    for (const id of pool ? [pool] : poolIds) {
      const { accounts, note } = id === 'gemini' ? await geminiAccounts(signal) : await recordedAccounts(catalog, id, signal);
      const shown = accountId === undefined ? accounts : accounts.filter(account => account.accountId === accountId);
      const empty = accountId === undefined ? '没有开通账号' : '这个池里没有这个账号';
      pools[id] = {
        enabled: catalog.pools.find(item => item.id === id)?.enabled === true,
        ...(!counted.has(id) && { remaining: noNumbers }),
        accounts: shown,
        ...((note || !shown.length) && { note: note ?? empty }),
      };
    }
    return content({ readAt: new Date().toISOString(), pools });
  }

  const tool = (name, description, inputSchema, answer) => ({
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: true },
    async call(input, signal) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid tool input: ' + describeIssues(parsed.error.issues, input));
      }
      return answer(parsed.data, AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]));
    },
  });

  return {
    // Added to the description of every tool that answers with a task.
    resultHint: '返回任务编号后，用查任务的工具 task.get 取结果。',
    tools: [
      tool('task.get', '按任务编号查状态、结果、错误和产物，内容和资源 tasks:///<id> 相同，三个池的任务都能查。'
        + '可以用 waitSeconds 等任务结束；只读，不会发送、重发或取消。', taskSchema, task),
      tool('quota.status', '看剩余额度，只读，不发生成请求。Gemini 网页版给出每个账号 5 小时和每周的剩余百分比、重置时间、观测时间和能不能用；'
        + 'Flow Music 给出每个账号现在剩多少积分、档位和最近几次发放；'
        + 'AI Studio 和 AI Mode 没有剩余数字，只列账号是否启用、是否在歇、歇到什么时候。', quotaSchema, quota),
    ],
    // Ends the waits, so that the service can stop.
    close() {
      lifetime.abort();
    },
  };
}
