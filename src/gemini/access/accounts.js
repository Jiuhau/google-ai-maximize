import { directory } from '../../account-names.js';
import { loginMessage } from '../../login-status.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { definitions } from '../contracts.js';
import { published as modelNames } from '../model-names.js';
import { secondsFor } from '../media-options.js';
import { featureOperations, featureReads, impliedReads } from '../direct/registry.js';
import { longrunOperations, longrunReads } from '../longrun/registry.js';
import { installer } from '../../platform.js';

export function routes(registry) {
  const available = new Map();
  for (const contract of definitions) {
    const tool = registry.find(item => item.name === contract.name);
    if (!tool) continue;
    if (tool === contract) {
      available.set(tool.name, [...tool.operations]);
      continue;
    }
    const shape = tool.schemaFor(tool.operations).shape;
    const ops = contract.operations.filter(op => {
      if (!tool.operations.includes(op)) return false;
      // Do not publish a route through an incomplete/older registry (e.g. search without query).
      return Object.entries(contract.schemaFor([op]).shape)
        .every(([key, field]) => field.isOptional() || Object.hasOwn(shape, key));
    });
    if (ops.length) available.set(contract.name, ops);
  }
  return available;
}

export const implemented = routes(definitions);

export const directAlias = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
  .refine(id => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id));
// Operations implemented by the direct SDK worker. Everything else stays unavailable there.
export const directOperations = Object.freeze({
  'gemini.chat': ['new', 'continue'],
  'gemini.research': ['run', 'followUp', 'status', 'get'],
  'gemini.search': ['search'],
  'gemini.analyze': ['analyze', 'followUp'],
  ...featureOperations,
  ...longrunOperations,
});
export const directIdentity = z.string().regex(/^[a-f0-9]{64}$/);

// Only code-shaped values may reach a task error; anything else could carry private text.
const errorCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;

// The same code after a message was sent means something else than during a check.
export function directSubmissionReason(error, id) {
  return error?.code === 'WORKER_TIMEOUT' ? 'WORKER_TIMEOUT: 请求已发给 Google，等到时限也没有拿到结果。' : directProbeReason(error, id);
}

export function directProbeReason(error, id = error?.accountId) {
  switch (['AMBIGUOUS', 'LOOKALIKE'].includes(error?.reportedCode) ? error.reportedCode : error?.code) {
    case 'LOGIN_REQUIRED': return 'LOGIN_REQUIRED: ' + loginMessage(id);
    case 'ACCOUNT_BUSY': return 'ACCOUNT_BUSY: 请先关闭该账号的专用浏览器窗口。';
    case 'BROWSER_UNAVAILABLE': return 'BROWSER_UNAVAILABLE: 专用浏览器无法完成只读检查。';
    case 'INVALID_PROFILE': return 'INVALID_PROFILE: 专用浏览器目录无效。';
    case 'IDENTITY_MISMATCH': return 'SDK account identity mismatch';
    case 'NOT_INSTALLED':
    case 'ERR_MODULE_NOT_FOUND': return '缺少直连组件，请在项目目录运行 ' + installer + '。';
    case 'WORKER_TIMEOUT': return 'WORKER_TIMEOUT: 账号检查超时，没有提交任何内容，稍后会自动再查。';
    case 'AMBIGUOUS': return 'AMBIGUOUS: 找到不止一个相同内容的对话，分不清哪个是这次提交。';
    case 'LOOKALIKE': return 'LOOKALIKE: 提交的同一时刻有一个对不上的新对话或新提醒，不能断定没有提交，需要人工核对。';
    case 'QUOTA_UNKNOWN': return 'SDK quota evidence unavailable or expired';
    case 'QUOTA_EXHAUSTED': return 'SDK quota exhausted';
    case 'PAID_FALLBACK_UNKNOWN': return 'SDK paid fallback is unknown';
    case 'PAID_FALLBACK_ENABLED': return 'SDK paid fallback is enabled';
    case 'NOT_AUTHORIZED': return 'Local verification not authorized';
    case 'DUPLICATE_SUBMISSION': return 'Previous verification or submission requires review';
    case 'TURN_MISMATCH': return 'SDK conversation turn changed';
    case 'REPLY_LOST': return 'REPLY_LOST: Google 的回复超时或中断，没有收到完整结果，不要重发。';
    case 'UPLOAD_FAILED': return 'UPLOAD_FAILED: 文件上传失败，未提交。';
    case 'INVALID_FILE': return 'INVALID_FILE: 只接受一个本机 TXT（≤64 KiB）、PDF 或 PNG（≤4 MiB）。';
    case 'INVALID_RESPONSE': return 'SDK probe returned invalid evidence';
    case 'NO_DELIVERABLE': return 'NO_DELIVERABLE: Gemini 回复完了但没有给成品，也没说明是拒绝、当日上限还是容量不足，账号不受影响。下一步：用新的 requestId 再试一次，还是这样就换个说法或换账号。';
    case 'REFUSED': return 'REFUSED: Gemini 拒绝了这次请求，没有给成品，账号不受影响。下一步：改提示词后用新的 requestId 再试；内容本身没问题的话换账号试一次（账号受限时 Gemini 也会回这类套话）。';
    case 'CAPACITY_BUSY': return 'CAPACITY_BUSY: Google 容量不足或系统繁忙，没有给成品。这不是账号的当日上限，账号照常可用。下一步：过几分钟用新的 requestId 再试。';
    case 'INCOMPLETE_DELIVERABLE': return 'INCOMPLETE_DELIVERABLE: Gemini 交出的成品不完整（写到一半就停了），没有交付。生成时额度已经用掉，账号不受影响；需要成品请用新的 requestId 重新生成。';
    case 'SEARCH_UNANSWERED': return 'SEARCH_UNANSWERED: Gemini 这次没能联网搜索或没有给出来源，不算有效回答。额度可能已经用掉，账号不受影响；需要的话换个问法，用新的 requestId 再搜。';
    case 'TOOL_LIMIT': return 'TOOL_LIMIT: 这个账号的这个工具已达 Gemini 当日上限，24 小时内的新请求改用其他账号。本次不重发。';
    case 'INVALID_REQUEST': return 'INVALID_REQUEST: 直连账号不支持请求里的某个参数或参数组合。请只保留必填参数，其余要求写进提示词。';
    case 'DOWNLOAD_FAILED': return 'DOWNLOAD_FAILED: 成品已在 Gemini 生成（额度已用掉），这次取件失败。稍后再执行 get，不要重发。';
    case 'UNUSABLE_REPLY': return 'UNUSABLE_REPLY: Gemini 回了内容，但整理不成要求的结构，额度已经用掉，账号不受影响。下一步：用新的 requestId 重新生成，或把数量、题型要求放宽。';
    default: return (errorCode(error?.reportedCode) ?? errorCode(error?.code) ?? 'UNKNOWN_ERROR')
      + ': 直连请求失败，没有对应的说明，请按错误码排查。';
  }
}

const label = z.string().min(1).max(256).regex(/^[^\s@\p{Cc}]+$/u);
export const acceptanceSchema = z.record(z.string(), z.strictObject({
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  record: z.string().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/),
  confirmedAt: z.iso.datetime(),
}));

export function acceptanceBinding(account, name, op) {
  return createHash('sha256').update(JSON.stringify([
    account.id, account.identity, account.transport ?? 'browser', account.browser, account.profile ?? null, name, op,
  ])).digest('hex');
}

export const automaticSchema = z.strictObject({
  binding: directIdentity,
  excluded: z.array(z.string()),
  pendingPools: z.array(z.enum(['aimode', 'flow', 'flowmusic', 'aistudio'])),
});

export function effectiveVerified(account) {
  if (account.transport === 'gemini-webapi' && account.automatic) {
    const { binding, excluded } = account.automatic;
    if (binding !== acceptanceBinding(account, 'direct', 'automatic')) return {};
    return Object.fromEntries(Object.entries(directOperations).map(([name, ops]) => [
      name, ops.filter(op => !excluded.includes(name + '.' + op)),
    ]).filter(([, ops]) => ops.length));
  }
  if (account.transport === 'gemini-webapi' && account.acceptance === undefined) return {};
  if (account.acceptance === undefined) return account.verified ?? {};
  if (account.transport && account.transport !== 'browser' && account.transport !== 'gemini-webapi') return {};
  const verified = Object.fromEntries(Object.entries(account.verified ?? {}).map(([name, ops]) => [
    name, ops.filter(op => (account.transport !== 'gemini-webapi' || directOperations[name]?.includes(op)) && account.acceptance[name + '.' + op]?.binding === acceptanceBinding(account, name, op)),
  ]).filter(([, ops]) => ops.length));
  if (account.transport === 'gemini-webapi') {
    for (const name of impliedReads) {
      if (verified[name]) verified[name] = [...new Set([...verified[name], ...featureReads[name]])];
    }
  }
  return verified;
}

const accountSchema = z.strictObject({
  id: label,
  displayName: z.string().optional(),
  transport: z.enum(['browser', 'local', 'gemini-webapi']).default('browser'),
  browser: z.string().min(1).max(256).regex(/^[^\p{Cc}]+$/u).refine(v => v.trim() === v).optional(),
  endpoint: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
    .refine(v => Number(v.split(':').at(-1)) <= 65535).optional(),
  tokenEnv: z.string().regex(/^GAM_LOCAL_[A-Z0-9_]{1,100}$/).optional(),
  profile: z.string().regex(/^\d+$/).optional(),
  identity: label,
  enabled: z.boolean().default(false),
  acceptance: acceptanceSchema.optional(),
  automatic: automaticSchema.optional(),
  verified: z.record(z.string(), z.array(z.string())).default({}),
}).refine(a => a.transport === 'local'
  ? Boolean(a.endpoint && a.tokenEnv)
  : a.transport === 'gemini-webapi'
    ? !a.browser && !a.profile && !a.endpoint && !a.tokenEnv && directAlias.safeParse(a.id).success && directIdentity.safeParse(a.identity).success
    : Boolean(a.browser && !a.endpoint && !a.tokenEnv));
const configSchema = z.strictObject({ accounts: z.array(accountSchema) });

export function accountReader(home, definitions) {
  const filename = path.join(home, 'accounts.json');
  const known = new Map(definitions.map(d => [d.name, d.operations]));
  let previous;
  let current;

  function parse(source) {
    const { accounts } = configSchema.parse(JSON.parse(source.replace(/^\uFEFF/, '')));
    directory(accounts);
    const ids = new Set();
    const identities = new Set();
    for (const account of accounts) {
      if (ids.has(account.id) || identities.has(account.identity)) throw new Error();
      ids.add(account.id);
      identities.add(account.identity);
      for (const [name, ops] of Object.entries(account.verified)) {
        const allowed = known.get(name);
        if (!allowed || new Set(ops).size !== ops.length || ops.some(op => !allowed.includes(op))) {
          throw new Error();
        }
      }
    }
    return { accounts: accounts.map(account => ({ ...account, verified: effectiveVerified(account) })) };
  }

  // A different snapshot gets new account objects, so old probes cannot populate its cache.
  return function read() {
    let source;
    try {
      source = readFileSync(filename, 'utf8');
    } catch (error) {
      previous = undefined;
      return { accounts: [], reason: error.code === 'ENOENT' ? 'No accounts configured' : 'Cannot read account configuration' };
    }
    if (source !== previous) {
      previous = source;
      try {
        current = parse(source);
      } catch {
        current = { accounts: [], reason: 'Invalid account configuration' };
      }
    }
    return current;
  };
}

const probeSchema = z.object({
  identity: label,
  checkedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  windows: z.array(z.object({
    kind: z.enum(['5h', 'week']),
    remainingPercent: z.number().min(0).max(100),
    resetAt: z.iso.datetime({ offset: true }).optional(),
  })).max(2),
});
const capabilitySchema = z.object({
  capabilities: z.record(z.string(), z.array(z.string())),
  model: z.string().min(1).refine(value => value.trim() === value).optional(),
});

export function unavailable(account, reason) {
  return {
    id: account.id, ...(account.transport === 'gemini-webapi' && { transport: account.transport }), enabled: account.enabled, paidFallbackAllowed: false,
    quotaState: 'unknown', balanceState: 'error', supportedOperations: {}, reason,
  };
}

export function assess(account, response, registry = implemented) {
  if (!account.enabled) return unavailable(account, 'Disabled');
  const now = Date.now();
  const result = probeSchema.safeParse(response);
  if (!result.success || result.data.identity !== account.identity) {
    return unavailable(account, 'Account or quota verification failed');
  }
  const direct = account.transport === 'gemini-webapi';
  if (direct && response.authenticated !== true) return unavailable(account, 'SDK login not verified');
  const { windows, checkedAt, expiresAt } = result.data;
  if (direct && (checkedAt === undefined || expiresAt === undefined)) {
    return unavailable(account, 'Missing SDK evidence timestamps');
  }
  // Untimed providers report a fresh observation. Never restart a provider's TTL on receipt.
  if ((checkedAt === undefined) !== (expiresAt === undefined) || checkedAt > now) {
    return unavailable(account, 'Invalid quota timestamps');
  }
  const observed = checkedAt ?? now;
  if (!direct && windows.length !== 2) return unavailable(account, 'Account or quota verification failed');
  if (new Set(windows.map(w => w.kind)).size !== 2) return unavailable(account, direct ? 'SDK quota evidence unavailable or incomplete' : 'Incomplete quota windows');
  const expires = Math.min(observed + 15_000, expiresAt ?? Infinity,
    ...windows.filter(w => w.resetAt).map(w => Date.parse(w.resetAt)));
  if (!(expires > Date.now())) return unavailable(account, 'Expired quota evidence');

  const exhausted = windows.some(w => w.remainingPercent === 0);
  const features = capabilitySchema.safeParse(response);
  const { capabilities, model } = features.data ?? {};
  const supportedOperations = {};
  const billingSafe = response.paidFallbackDisabled === true;
  // Reading back a submitted object costs nothing, so an empty quota must not hide it.
  const readable = (name, op) => direct && ((name === 'gemini.research' && ['status', 'get'].includes(op))
    || featureReads[name]?.includes(op) === true || longrunReads[name]?.includes(op) === true);
  if (features.success && (!direct || model)) {
    for (const [name, ops] of registry) {
      if (direct && !Object.hasOwn(directOperations, name)) continue;
      const supported = ops.filter(op => ((billingSafe && !exhausted) || readable(name, op)) && account.verified[name]?.includes(op) && capabilities[name]?.includes(op)
        && (!activatesSchedule(name, op) || response.schedulePaidFallbackDisabled === true));
      if (supported.length) supportedOperations[name] = supported;
    }
  }
  let reason;
  if (!billingSafe) reason = 'Paid fallback is enabled or unverified';
  else if (exhausted) reason = 'Quota exhausted';
  else if (direct && (!features.success || !model || !capabilities['gemini.chat']?.some(op => ['new', 'continue'].includes(op)))) reason = 'SDK chat capability or model unavailable';
  else if (!Object.keys(supportedOperations).length) reason = 'No verified operation available';
  return {
    id: account.id, ...(direct && { transport: account.transport }), enabled: true, paidFallbackAllowed: false, quotaBucketId: 'gemini',
    quotaState: exhausted ? 'exhausted' : 'available', balanceState: 'reported',
    windows, checkedAt: new Date(observed).toISOString(), expiresAt: new Date(expires).toISOString(),
    supportedOperations, ...(model && { model }), ...(reason && { reason }),
    // The models a subscription account may be asked for by name.
    ...(direct && features.data?.model && Array.isArray(response.models)
      && { models: response.models.filter(name => modelNames.models.includes(name)),
        videoSeconds: secondsFor(response.models) }),
  };
}

export function activatesSchedule(name, op) {
  return name === 'gemini.schedule' && ['create', 'update', 'resume'].includes(op);
}
