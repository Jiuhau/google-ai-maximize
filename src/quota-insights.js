import { z } from 'zod';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { localNames } from './account-names.js';
import { changePrice, priceOf, settings, upscalePrice, upscales, videoModels, imageModels } from './flow.js';
import { definitions } from './gemini/contracts.js';
import { songCredits, models as musicModels } from './flowmusic.js';
import { notebookPrices } from './quota-status.js';

const pools = ['gemini', 'notebook', 'flow', 'flowmusic', 'aimode', 'aistudio'];
const known = new Set([...definitions.map(d => d.name),
  'notebook.manage', 'notebook.sources', 'notebook.ask', 'notebook.studio',
  'flow.video', 'flow.image', 'flow.upscale', 'flow.edit', 'flow.extend', 'flowmusic.song',
  'aistudio.generate', 'aistudio.video', 'aistudio.image', 'aistudio.music', 'aistudio.speech',
  'aistudio.transcribe', 'aimode.search']);
const normalize = name => name.replace('_', '.');
const toolName = z.string().max(80).regex(/^[a-z]+[._][a-zA-Z0-9]+$/);
const operation = z.string().max(48).regex(/^[a-zA-Z][a-zA-Z0-9]*$/);
const estimateSchema = z.strictObject({
  tool: toolName.describe('工具名，例如 flow.video。只传计价参数，无需提示词或账号。'),
  operation: operation.optional(),
  accountId: z.string().trim().min(1).max(128).optional().describe('仅 Notebook。明确指定后只读现有会话下该账号的单项预估'),
  mode: z.enum(['fast', 'deep']).optional().describe('Notebook researchStart 的研究模式'),
  model: z.string().min(1).max(80).optional(),
  durationSeconds: z.int().positive().max(3600).optional(),
  resolution: z.string().min(1).max(24).optional(),
  count: z.int().positive().max(4).optional(),
  maxCredits: z.int().min(0).max(2000).optional().describe('Flow 的点数上限，不改变提交设置'),
  tier: z.enum(['ultra', 'pro']).optional().describe('假定的账号档位，不读取账号'),
});

function readOnly(tool, op) {
  if (tool === 'aimode.search') return op === 'get';
  if (tool === 'flowmusic.song') return ['get', 'stems'].includes(op);
  if (tool === 'notebook.manage') return ['list', 'get', 'search', 'favorites'].includes(op);
  if (tool === 'notebook.studio') return ['list', 'get', 'downloadAll'].includes(op);
  if (tool === 'notebook.sources') return ['list', 'checkDrive', 'researchStatus'].includes(op);
  return ['get', 'versions', 'status', 'list', 'history'].includes(op)
    && definitions.find(d => d.name === tool)?.operations.includes(op);
}

function flowEstimate(tool, input) {
  const { model, resolution, durationSeconds: seconds, count = 1, tier } = input;
  const invalid = { reason: '该工具不支持这组计价参数，无法预估。' };
  if (input.operation || (tool !== 'flow.video' && input.count !== undefined)) return invalid;
  if (tool === 'flow.image') {
    if (seconds || input.maxCredits !== undefined || (model && !imageModels.includes(model))
        || (resolution && !['1K', '2K'].includes(resolution))) return invalid;
    return { estimate: 0, requiresQuote: false, reason: 'Flow 作图免点，仍受作图限额限制。' };
  }
  if (tool === 'flow.upscale') {
    if (model || seconds || (resolution && !upscales.includes(resolution))) return invalid;
    if (!resolution || resolution === '2K') return { reason: '需查看原片下载菜单报价，无法预估。' };
    return { estimate: upscalePrice(resolution), reason: resolution === '4K'
      ? '4K 仅 Ultra，按放大价目表估算，以原片菜单为准。' : '十秒内原片通常免点，以原片菜单为准。' };
  }
  if (input.maxCredits === 0 || (seconds !== undefined && (seconds < 3 || seconds > 15))) return invalid;
  const limit = seconds > 10 ? '超过十秒按十秒双倍计，仅 Ultra。' : '';
  if (tool !== 'flow.video') {
    if (resolution || (model && model !== videoModels[0]) || (tool === 'flow.extend' && seconds > 10)) return invalid;
    if (tool === 'flow.edit' && !seconds) return { reason: '未指定时长，需按原片报价，无法预估。' };
    const durationSeconds = seconds ?? 4;
    return { estimate: changePrice({ durationSeconds }), reason: '改片或延长按每秒 3 点估算，共 '
      + durationSeconds + ' 秒。' + limit + '以确认框为准。' };
  }
  if (model && !videoModels.includes(model)) return invalid;
  const params = settings({ ...input, model: model ?? videoModels[0], count });
  if (model === 'veo-3.1-lite') {
    if (seconds || resolution) return invalid;
    const reason = '按段计价，Ultra 每段 5 点，Pro 每段 10 点，共 ' + count + ' 段，以确认框为准。';
    return tier ? { estimate: priceOf(params, tier), reason }
      : { range: [priceOf(params, 'ultra'), priceOf(params, 'pro')], reason };
  }
  if (!['360p', '720p'].includes(params.resolution)) return invalid;
  return { estimate: priceOf(params, tier), reason: params.resolution + ' 每秒 '
    + (params.resolution === '720p' ? 3 : 1) + ' 点，' + params.durationSeconds + ' 秒 × '
    + count + ' 段。' + limit + '以确认框为准。' };
}

function notebookOperation(tool, { operation, mode }) {
  if (tool === 'notebook.ask') return operation ?? 'ask';
  if (tool === 'notebook.sources') {
    if (operation === 'researchStart') return { fast: 'researchFast', deep: 'researchDeep' }[mode];
    if (['researchFast', 'researchDeep'].includes(operation)) return operation;
  }
  if (tool === 'notebook.studio' && !['ask', 'researchFast', 'researchDeep'].includes(operation)) return operation;
}

function notebookEstimate(base, input, row) {
  const value = { ...base, costType: 'window', unit: '%' };
  const hint = '请用 quota.status 查看 Notebook 对应账号的 estimates，或指定账号重新预估。';
  if (!row) return { ...value, reason: hint };
  const notice = row.loginNotice;
  const unobserved = notice?.state === 'unknown' && !notice.reason && !notice.error;
  const mismatch = input.accountId && row.accountId && input.accountId !== row.accountId && input.accountId !== row.displayName;
  if (mismatch || !row.enabled || row.reason || row.error || (row.usable === false && !row.quotaExhausted)
      || (notice && notice.state !== 'ok' && !unobserved)) {
    return { ...value, reason: '请核对账号开关、登录状态和访问权限。' + hint };
  }
  const estimates = notebookPrices(row);
  if (!estimates) return { ...value, reason: '快照过期或缺少观测时间。' + hint };
  const op = notebookOperation(base.tool, input);
  const item = estimates.find(entry => entry.operation === op);
  const note = '仅为 Google 预估，适用窗口未明确，非实扣，提交前仍须核对两窗余量。';
  if (!item) return { ...value, estimates, observedAt: row.observedAt,
    reason: '未找到该操作的唯一有效预估。请核对 operation 和研究模式 mode。' + hint + note };
  return { ...value, estimates, observedAt: row.observedAt, estimate: item.percent, sufficient: item.sufficient,
    reason: (item.sufficient ? '' : 'Google 提示此项额度不足。') + note };
}

// Pure planning aid. Callers may reuse a quota row they already hold.
export function estimateQuota(name, input = {}, row) {
  const tool = normalize(name);
  const pool = known.has(tool) ? tool.split('.')[0] : null;
  const base = { tool, pool, costType: 'unknown', unit: null, estimate: null, maxCredits: null,
    requiresQuote: false, reason: '无可靠计价资料，无法预估。' };
  if (!pool) return base;
  if (pool === 'flow') {
    const maxCredits = tool === 'flow.image' ? null : input.maxCredits ?? (tool === 'flow.upscale' ? 60 : 30);
    const quote = { ...base, costType: 'credits', unit: 'Flow 点数', requiresQuote: true, maxCredits,
      ...flowEstimate(tool, input) };
    if (maxCredits !== null && quote.estimate !== null) quote.exceedsCap = quote.estimate > maxCredits;
    return quote;
  }
  if (readOnly(tool, input.operation)) return { ...base, costType: 'free', estimate: 0,
    reason: '查询、取件或拆音轨，不扣生成额度。' };
  if (pool === 'flowmusic') {
    const op = input.operation ?? 'create';
    if (!['create', 'remix', 'extend', 'replace'].includes(op)) return base;
    if ((input.model && (!Object.hasOwn(musicModels, input.model) || (op !== 'create' && input.model !== 'lyria-4')))
        || [input.durationSeconds, input.resolution, input.maxCredits, input.count].some(value => value !== undefined)) {
      return { ...base, reason: '音乐按操作计量，无法按这组参数预估。' };
    }
    return { ...base, costType: 'credits', unit: '音乐积分', estimate: songCredits,
      reason: op === 'create' ? '按一首 ' + songCredits + ' 积分估算。' : '同类操作曾扣 60 token（5 积分），非固定价，以对话流水为准。' };
  }
  if (pool === 'notebook') return notebookEstimate(base, input, row);
  if (pool === 'gemini') return { ...base, costType: 'window', unit: '%',
    reason: '订阅按 5 小时及每周窗口计量，单次比例不可预估。' };
  return { ...base, reason: '受平台用量限制，无单次计价或余量数字，不可预估。' };
}

const dimensions = ['account', 'pool', 'tool', 'operation'];
const instant = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const usageSchema = z.strictObject({
  period: z.enum(['today', 'week', 'custom']).optional().describe('本机今天、本周（周一起）或自定区间'),
  from: instant.optional().describe('含起点，本地日期或带时区的 ISO 时间'),
  to: instant.optional().describe('不含终点，本地日期或带时区的 ISO 时间'),
  accountId: z.string().min(1).max(128).optional().describe('本机账号名或 ID'),
  pool: z.enum(pools).optional(),
  tool: toolName.optional(),
  operation: operation.optional(),
  groupBy: z.array(z.enum(dimensions)).min(1).max(dimensions.length).optional(),
});

function invalid(message) {
  throw new McpError(ErrorCode.InvalidParams, message);
}

function bounds({ period, from, to }, now) {
  if (period === 'custom' || from || to) {
    if (!from || !to || (period && period !== 'custom')) invalid('自定时间请同时提供 from、to，并使用 custom。');
    const parse = value => Date.parse(value.length === 10 ? value + 'T00:00:00' : value);
    if (!(parse(from) < parse(to))) invalid('结束时间必须晚于开始时间。');
    return [parse(from), parse(to)];
  }
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'week') start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  const end = new Date(start);
  end.setDate(end.getDate() + (period === 'week' ? 7 : 1));
  return [+start, +end];
}

function counters() {
  return { tasks: 0, succeeded: 0, pending: 0, notStarted: 0, free: 0, missing: 0, billed: 0,
    actual: { flowCredits: null, musicTokens: null, musicCredits: null } };
}

const amount = n => Number.isFinite(n) && n >= 0;

// Flow creditsCharged and ordinary song creditsSpent come from balance differences.
// Only a turn receipt or settled conversation usage belongs to a single task.
function add(row, task, op) {
  row.tasks++;
  if (task.status === 'succeeded') row.succeeded++;
  const result = task.result;
  if (task.remoteState === 'notStarted') row.notStarted++;
  else if (['queued', 'running'].includes(task.status)) row.pending++;
  else if (readOnly(task.tool, op)) row.free++;
  else if (task.tool.startsWith('flow.') && amount(result?.creditsReceipt)) {
    row.billed++;
    row.actual.flowCredits = (row.actual.flowCredits ?? 0) + result.creditsReceipt;
  } else if (task.tool === 'flowmusic.song' && result?.creditsSettled !== false && amount(result?.tokensSpent)) {
    row.billed++;
    row.actual.musicTokens = (row.actual.musicTokens ?? 0) + result.tokensSpent;
    row.actual.musicCredits = Math.round(row.actual.musicTokens / 12 * 100) / 100;
  } else row.missing++;
}

function usage({ home, store }, input) {
  const [from, to] = bounds(input, Date.now());
  const groupBy = input.groupBy ?? dimensions;
  if (new Set(groupBy).size !== groupBy.length) invalid('分组字段不能重复。');
  let account;
  try { account = input.accountId && localNames(home).resolve(input.accountId); }
  catch { invalid('请核对本机账号名。'); }
  const tool = input.tool && normalize(input.tool);
  const totals = counters();
  const groups = new Map();
  // The store has one row per task and a UNIQUE requestId. Attempts, progress and
  // repeated fetches of that row are not additional bills.
  for (const task of store.list()) {
    const created = Date.parse(task.createdAt);
    if (!(from <= created && created < to) || !known.has(task.tool)) continue;
    const pool = task.tool.split('.')[0];
    const op = operation.safeParse(task.input?.operation).data
      ?? ({ 'flowmusic.song': 'create', 'aimode.search': 'search', 'notebook.ask': 'ask' }[task.tool] ?? null);
    const id = typeof task.accountId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(task.accountId) ? task.accountId : null;
    if ((account && id !== account) || (input.pool && pool !== input.pool)
        || (tool && task.tool !== tool) || (input.operation && input.operation !== op)) continue;
    const values = { account: id, pool, tool: task.tool, operation: op };
    const fields = Object.fromEntries(groupBy.map(key => [key, values[key]]));
    const key = JSON.stringify(fields);
    if (!groups.has(key)) groups.set(key, { ...fields, ...counters() });
    add(groups.get(key), task, op);
    add(totals, task, op);
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), groupBy,
    totals, groups: [...groups.values()],
    basis: '按本机任务创建时间和最终绑定账号统计，每个任务一次。仅计 Flow 小票和音乐对话流水（12 token 折 1 音乐积分）。'
      + '无流水的消耗未知，余额差、报价及窗口变化不计实扣。' };
}

export function makeQuotaInsights(env) {
  async function estimate({ tool, ...input }, signal) {
    const base = estimateQuota(tool, input);
    if (!input.accountId || base.pool !== 'notebook' || base.costType === 'free') return base;
    try {
      const accountId = localNames(env.home).resolve(input.accountId);
      const result = await env.readQuota({ pool: 'notebook', accountId, noBrowser: true }, signal);
      signal?.throwIfAborted();
      const pool = result.pools.notebook;
      if (!pool.enabled) return { ...base, reason: 'Notebook 池已关闭，请先核对开关。' };
      if (pool.note && pool.accounts.length) return { ...base, reason: '读取失败，旧快照不可用。' + base.reason };
      const rows = pool.accounts.filter(row => row.accountId === accountId);
      if (rows.length !== 1) return { ...base, reason: '未找到唯一账号，请核对账号名和登录状态。' + base.reason };
      return estimateQuota(tool, { ...input, accountId }, rows[0]);
    } catch {
      signal?.throwIfAborted();
      return { ...base, reason: '无法读取，请核对本机账号及 Notebook 会话。' + base.reason };
    }
  }

  function query(name, description, inputSchema, answer) {
    return { name, description, inputSchema, annotations: { readOnlyHint: true },
      async call(input, signal) {
        signal?.throwIfAborted();
        const parsed = inputSchema.safeParse(input);
        if (!parsed.success) invalid('请核对工具参数、时间格式和字段范围，勿传提示词或凭据。');
        const result = await answer(parsed.data, signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } };
  }
  return { tools: [
    query('quota.estimate', '预估单次费用类型、积分、上限或报价要求。仅指定 Notebook 账号时只读现有会话查单项百分比。非实扣，不授权提交。',
      estimateSchema, estimate),
    query('quota.usage', '按本机今天、本周或指定区间，分账号、池、工具和操作统计任务、实扣及缺失。不推算余额差。',
      usageSchema, input => usage(env, input)),
  ] };
}
