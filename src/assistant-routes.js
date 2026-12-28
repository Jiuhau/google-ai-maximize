// The caller resolves intent. Never interpret a user's prompt as routing instructions.
import { notebookPrices } from './quota-status.js';
import { estimateQuota } from './quota-insights.js';
import { videoSeconds } from './gemini/media-options.js';
import { ultraSeconds } from './flow.js';

const book = { accountId: 'example', notebookId: 'example-book' };
const prompt = { prompt: '描述春天的湖面' };
const image = { prompt: '画一幅湖面水彩画' };
const query = { query: '候鸟如何导航？' };
const music = { prompt: '轻快的原创钢琴小曲' };
const route = (tool, fields, why) => ({
  tool, pool: tool.split('.')[0], fields, why,
});
const studio = operation => route('notebook.studio', { ...book, operation }, '只使用原账号、原笔记本的就绪来源。');

export const routes = {
  chat: [route('gemini.chat', { operation: 'new', ...prompt }, '使用 Gemini 订阅窗口。'),
    route('aistudio.generate', prompt, 'AI Studio 支持系统指令和采样设置。')],
  structured: [route('aistudio.generate', { ...prompt,
    outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } }, '用 outputSchema 约束输出，先核对结构。')],
  search: [route('aimode.search', { operation: 'search', ...query }, 'Google 搜索 AI Mode 独立额度。'),
    route('gemini.search', { operation: 'search', ...query }, 'Gemini 联网搜索，支持域名筛选。')],
  research: [route('gemini.research', { operation: 'run', topic: '候鸟导航机制' }, '深度调研可能较久，按任务号等待。')],
  image: [route('flow.image', image, '不花点数，使用独立的每日图片额度，剩余张数未知。'),
    route('gemini.image', { operation: 'generate', ...image }, '用订阅窗口作图，不花积分。'),
    route('aistudio.image', image, 'AI Studio 独立额度，不用付费密钥。')],
  video: [route('gemini.video', { operation: 'generate', ...prompt }, '10 秒或 15 秒，15 秒需要 Ultra。'),
    route('aistudio.video', prompt, '固定 10 秒，先确认 Drive 设置。'),
    route('flow.video', { ...prompt, model: 'omni-1.2-flash', resolution: '360p', count: 1 },
      '3–15 秒，超过 10 秒需要 Ultra。核对单段报价和预算后再决定。')],
  music: [route('gemini.music', { operation: 'song', ...music }, '使用订阅窗口。'),
    route('aistudio.music', music, '使用 AI Studio 音乐额度。'),
    route('flowmusic.song', { operation: 'create', ...music }, '制作整曲，消耗 Flow Music 积分。')],
  speech: [route('aistudio.speech', { text: '春天来了。' }, '把文字转为语音。')],
  notebook: [route('notebook.ask', { ...book, question: '概括主要结论' }, '按原笔记本来源问答。')],
  table: [route('notebook.ask', { ...book, question: '按地区列出降雨量', outputFormat: 'csv' },
    '新表只问答一次，按问答扣量。progress.table.ok=false 时读取原回答和引用，不再生成。')],
  slides: [route('gemini.slides', { operation: 'create', ...prompt }, '从提示生成演示稿。'), studio('slides')],
  report: [studio('report')],
  mindMap: [studio('mindMap')],
  quiz: [studio('quiz')],
  flashcards: [studio('flashcards')],
  infographic: [studio('infographic')],
};

export function example(candidate, { durationSeconds, maxCredits } = {}) {
  const args = { ...candidate.fields, requestId: 'example-replace-once' };
  if (candidate.tool.endsWith('.video')) args.durationSeconds = durationSeconds ?? (candidate.pool === 'flow' ? 5 : 10);
  if (candidate.tool === 'flow.video') args.maxCredits = maxCredits ?? 30;
  return args;
}

const refresh = '额度未知或记录过期，请用 quota.status 刷新并核对权限。';
const pending = '任务未决，先用 task.get 查原任务，不换号、不重发。';
const login = '核对原账号和该池授权，仅在本人要求登录时调用 account.login。';

// Never return a raw account, quota message, identifier or provider text.
function blocked(row, candidate, args, cost) {
  const { tool, pool } = candidate;
  if (!row.enabled) return '账号停用，请本人核对账号设置。';
  if (row.pending || row.pendingTaskId) return pending;
  if (row.loginNotice?.state === 'loginRequired' || row.reason?.startsWith('LOGIN_REQUIRED')) return login;
  if (row.paused) return '暂停提交，请查 quota.status 的恢复时间或由本人处理验证。';
  if (row.quotaExhausted || row.quotaState === 'exhausted' || (tool === 'flow.image' && row.picturesExhausted))
    return '额度用完，查 quota.status 等待重置。';
  if (row.loginNotice && row.loginNotice.state !== 'ok') return refresh;
  if (row.availability === 'unavailable') return '账号或额度不可用，请核对 quota.status 的恢复说明。';
  if (pool === 'flowmusic' && row.availability !== 'available') return refresh;
  if (pool === 'flow' && (!Number.isFinite(row.credits) ||
      (row.readAt && Date.now() - Date.parse(row.readAt.replace(' ', 'T')) >= 20_000))) return refresh;
  if (row.reason?.toLowerCase().includes('paid fallback')) return '未确认关闭额外扣费，停止提交，请本人核对订阅设置。';
  if (row.stale || row.cached || row.refreshing || row.reason || row.usable === false ||
      row.cannot?.some(item => item.what === tool || item.what === args.model)) return refresh;
  if (pool === 'gemini') {
    if (row.quotaState !== 'available' || !(Date.parse(row.expiresAt) > Date.now())) return refresh;
    if (!row.supportedOperations?.[tool]?.includes(args.operation)) return '账号不支持该操作，请核对权限和额外扣费开关。';
    if (args.durationSeconds === 15 && !row.videoSeconds?.includes(15)) return '需有 15 秒权限的 Ultra 账号。';
  }
  if (pool === 'notebook') {
    if (row.usable !== true || notebookPrices(row) === null) return refresh;
    if (estimateQuota(tool, args, row).sufficient === false) return 'Google 预估该操作额度不足，请查 quota.status 等待恢复。';
  }
  if (tool === 'flow.video' && args.durationSeconds >= ultraSeconds && row.tier !== 'ultra') return '超过 10 秒需 Ultra。';
  if (cost != null && (!Number.isFinite(row.credits) || row.credits < cost)) return '余额不足或未知，请查 quota.status。';
}

async function inspect(env, pool, accountId, signal) {
  // Gemini's public summary intentionally omits per-operation and video permissions.
  if (pool === 'gemini') return env.gemini.readQuota(accountId, signal);
  const result = await env.readQuota({ pool, accountId, noBrowser: true }, signal);
  const data = result.pools[pool];
  if (!data?.enabled || data.note && data.accounts.length) throw Error();
  const details = result.insights?.[pool]?.accounts ?? [];
  return data.accounts.map(row => ({ ...row,
    availability: details.find(item => item.accountId === row.accountId)?.availability }));
}

export async function recommend(env, input, tools, permissions, signal) {
  const rejected = [];
  const budget = AbortSignal.timeout(45_000);
  signal = signal ? AbortSignal.any([budget, signal]) : budget;
  for (const candidate of routes[input.intent]) {
    const { tool, pool, why } = candidate;
    if (input.pool && input.pool !== pool) continue;
    const schema = tools.get(tool)?.inputSchema;
    const args = example(candidate, input);
    const reject = reason => rejected.push({ tool, reason });
    if (pool === 'gemini' && args.durationSeconds && !videoSeconds.includes(args.durationSeconds)) {
      reject(why); continue;
    }
    if (!schema) { reject('工具未开放，请查 assistant.guide 的 status 核对开关。'); continue; }
    const paid = tool === 'flow.video' || tool === 'flowmusic.song';
    if (paid && input.maxCredits === 0) { reject('预算为零，排除积分工具。'); continue; }
    const parsed = schema.safeParse(args);
    if (!parsed.success) { reject('当前参数不支持。' + why); continue; }
    try {
      const quote = estimateQuota(tool, args);
      let cost = null;
      if (paid) {
        if (!Number.isFinite(quote.estimate) || quote.estimate <= 0) {
          reject('无法确认积分成本，先查 quota.estimate。'); continue;
        }
        cost = quote.estimate;
        if (cost > (args.maxCredits ?? input.maxCredits ?? Infinity)) {
          reject('预计消耗 ' + cost + '，超过预算。'); continue;
        }
      }
      const eligible = new Set();
      for (const [id, states] of permissions) {
        const state = states.find(s => s.pool === pool)?.state;
        if (state === 'configured' || state === 'verified') eligible.add(id);
      }
      if (!eligible.size) {
        reject('未确认可用账号。先查 assistant.guide 的 status 核对账号开关和授权。' + login);
        continue;
      }
      const accounts = (await inspect(env, pool, input.accountId, signal)).filter(row => eligible.has(row.accountId ?? row.id));
      const failures = accounts.map(row => blocked(row, candidate, parsed.data, cost));
      if (failures.includes(pending) && failures.every(Boolean)) {
        reject(pending);
        return { recommendation: null, rejected, next: pending };
      }
      if (!accounts.length || failures.every(Boolean)) {
        reject([...new Set(failures)].join(' ') || login); continue;
      }
      const selected = input.accountId && pool === 'notebook'
        ? estimateQuota(tool, args, accounts[failures.findIndex(reason => !reason)]) : quote;
      return { recommendation: { tool, example: args, why, estimatedCredits: cost ?? 0,
        usage: selected.reason,
        ...(input.accountId && { account: '只用本次指定账号，示例中补上或替换 accountId。' }),
        ...(pool === 'notebook' && selected.estimate != null && { estimatedPercent: selected.estimate }),
        ...(paid && { confirmation: '先让本人确认积分预算，估算不代表实际扣费。' }),
        ...(['aistudio', 'aimode'].includes(pool) && { quota: '仅有本机记录，Google 不提供剩余数字，提交前仍需核对授权。' }) },
        rejected };
    } catch {
      if (signal?.aborted) throw Error();
      reject(refresh);
    }
  }
  return { recommendation: null, rejected, next: '没有符合条件的工具。核对意图、池、预算和时长，不自动放宽限制或发送。' };
}
