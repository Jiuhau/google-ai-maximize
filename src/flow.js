import { submissionGate } from './submission-gate.js';
import { loginMessage, loginTracker, loginTime } from './login-status.js';
// The Flow pool: videos and pictures made with the subscription's Google Flow credits.
// Credits are read straight over HTTP (direct/flow_read.py); generating works the page in the
// account's dedicated browser (direct/flow.py), because Flow wants a token its own script
// computes. See docs/flow.md.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { localTime } from './aistudio-accounts.js';
import { inspectImage } from './aistudio-image.js';
import { flowAccounts, flowStatus, freshMs, noteBalance, notePictures, picturesUntil, savedBalance, tierOf } from './flow-accounts.js';
import { readNamedFile } from './gemini/assets.js';
import { material } from './gemini/attachments.js';
import { environmentKeys, recordTiming } from './gemini/direct.js';
import { inspectMedia } from './gemini/features/media-bytes.js';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { sensitiveFile, sensitivePath } from './gemini/sensitive.js';
import { refusal } from './refusals.js';
import { installer, localPath, venvPython } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'direct', 'flow.py');
const reader = join(root, 'direct', 'flow_read.py');
const outputLimit = 8 * 1024 * 1024;
// The worker's own limits: a minute for the page, 4 for the agent to answer, 15 to generate and
// 3 to download each piece. This only ends a worker that hangs.
const budgetMs = 30 * 60_000;
const readBudgetMs = 3 * 60_000;
const fileLimit = 1024 ** 3;

export const videoModels = ['omni-1.2-flash', 'veo-3.1-lite'];
// Which of them may change a piece already made. Veo is not among them: it is priced by the
// clip, not by the second (5 credits on Ultra, 10 on Pro), so the per-second reckoning a change
// is turned down by would be wrong for it, and nobody has seen Veo change a piece at all.
// Letting it through would mean refusing requests that would have fitted. Once it has been
// tried on a real piece, adding it here and a rate beside it is all it takes.
export const changeModels = ['omni-1.2-flash'];
export const imageModels = ['nano-banana-3', 'nano-banana-2.1', 'nano-banana-2-lite'];
// What a finished video may be enlarged to. Which of them a piece is offered depends on the size
// it was made at and on the plan; the page's own download menu has the last word.
export const upscales = ['720p', '1080p', '2K', '4K'];
// How many seconds Flow's own 「延续镜头」 offers to add to a piece (read off its slider,
// 2026-12-26). Asking for anything else would only be turned down by the page.
export const extendSeconds = { least: 3, most: 10 };
const defaultExtend = 4;
const referenceTypes = ['.png', '.jpg', '.jpeg', '.webp'];
const maxReferences = 3;
const referenceBytes = 20 * 1024 * 1024;
const ratios = ['16:9', '9:16'];
const imageRatios = ['8:1', '4:1', '21:9', '16:9', '3:2', '4:3', '5:4', '1:8', '1:4', '9:16', '2:3', '3:4', '4:5', '1:1'];
const resolutions = ['360p', '720p'];
const imageResolutions = ['1K', '2K'];
// Lengths over 10 seconds are offered to Ultra plans only (price table, 2026-12-26).
export const ultraSeconds = 11;
const maxSeconds = 15;
const defaultSeconds = 5;
const defaultCap = 30;
// Enough for one 4K enlargement, which is the only one that costs anything.
const defaultUpscaleCap = 60;

// The length and resolution as they will be asked for. Veo Lite has neither: its page decides,
// and a setting that cannot take effect is not accepted.
export function settings(input) {
  if (input.model === 'veo-3.1-lite') return { model: input.model, count: input.count };
  return { model: input.model, count: input.count,
    durationSeconds: input.durationSeconds ?? defaultSeconds, resolution: input.resolution ?? '360p' };
}

// What Flow's own price table says one video costs (read 2026-12-26; the page has the last word,
// and this is only used to turn a request down before it is sent).
const perSecond = { '360p': 1, '720p': 3 };
export function priceOf(input, tier) {
  const { model, durationSeconds, resolution, count } = settings(input);
  const one = model === 'veo-3.1-lite' ? (tier === 'ultra' ? 5 : 10)
    // Beyond 10 seconds the table charges twice the ten-second price.
    : perSecond[resolution] * Math.min(durationSeconds, 10) * (durationSeconds > 10 ? 2 : 1);
  return one * count;
}

// Flow's price table for an enlargement (read 2026-12-26): up to 1080p is free for a video of ten
// seconds or less, 4K is 50 credits and Ultra only. Used to turn a request down before it is sent;
// the figure in the page's own menu entry is what the worker goes by.
export const upscalePrice = size => (size === '4K' ? 50 : 0);

// What changing a piece costs. The picture size is not the caller's to pick here — asked plainly
// for 360p the agent still quoted the 720p rate (2026-12-26: 3 seconds, 9 credits; 4 seconds,
// 12) — so that is the rate reckoned with. Used to turn a request down before it is sent; the
// figure in the agent's own question is what the worker goes by. A length left open is reckoned
// at the shortest it could be, which is the least this could cost.
const changeRate = perSecond['720p'];
export function changePrice(input) {
  const seconds = input.durationSeconds ?? extendSeconds.least;
  return changeRate * Math.min(seconds, 10) * (seconds > 10 ? 2 : 1);
}

const filled = value => value.trim().length > 0;
const requestId = z.string().min(1).max(128).refine(filled, '不能为空白')
  .describe('全局唯一，只有重试同一请求时沿用');
const accountId = z.string().min(1).optional().describe('指定账号。指定了就只用它，不换号');

const picturePath = z.string().max(250).regex(localPath());
const references = z.array(picturePath).min(1).max(maxReferences).optional()
  .describe('参考图，本机 PNG/JPEG/WebP 绝对路径，最多 3 张，每张 20 MB 以内，会上传到 Flow 素材库');
const picturesFor = input => input.referenceImages ?? [input.firstFrame, input.lastFrame].filter(Boolean);

const videoSchema = z.strictObject({
  prompt: z.string().min(1).max(10_000).refine(filled, '不能为空白').describe('视频内容，镜头和声音也写在这里'),
  model: z.enum(videoModels).default(videoModels[0]),
  durationSeconds: z.number().int().min(3).max(maxSeconds).optional()
    .describe(`时长（秒），3 到 ${maxSeconds}，不填 ${defaultSeconds}；${ultraSeconds} 秒起只有 Ultra 账号能用。veo-3.1-lite 不收这一项`),
  resolution: z.enum(resolutions).optional().describe('分辨率，不填 360p。veo-3.1-lite 不收这一项'),
  aspectRatio: z.enum(ratios).default('16:9').describe('宽:高'),
  count: z.number().int().min(1).max(4).default(1).describe('这次生成几段，1 到 4'),
  referenceImages: references,
  firstFrame: picturePath.optional().describe('首帧图绝对路径，上传到 Flow。仅指示智能体并核对复述，不保证锁帧，不与参考图混用'),
  lastFrame: picturePath.optional().describe('尾帧图绝对路径，同首帧规则，须搭配 firstFrame'),
  maxCredits: z.number().int().min(1).max(2000).default(defaultCap)
    .describe(`最多花多少点。Flow 自己算出的点数超过它就不批准，不花点；不填是 ${defaultCap}`),
  accountId,
  requestId,
}).superRefine((input, context) => {
  if (input.lastFrame && !input.firstFrame) {
    context.addIssue({ code: 'custom', path: ['firstFrame'], message: '尾帧需要搭配首帧，请补上首帧图' });
  }
  if (input.referenceImages && (input.firstFrame || input.lastFrame)) {
    context.addIssue({ code: 'custom', path: ['referenceImages'], message: '普通参考图和首尾帧不能同时使用，请只选一种' });
  }
  if (input.model !== 'veo-3.1-lite') return;
  for (const name of ['durationSeconds', 'resolution']) {
    if (input[name] !== undefined) {
      context.addIssue({ code: 'custom', path: [name], message: 'veo-3.1-lite 的时长和分辨率由网页自己定，不能指定' });
    }
  }
});

const imageSchema = z.strictObject({
  referenceImages: references,
  prompt: z.string().min(1).max(10_000).refine(filled, '不能为空白').describe('画面内容'),
  model: z.enum(imageModels).default(imageModels[0]),
  aspectRatio: z.enum(imageRatios).default('16:9').describe('宽:高'),
  resolution: z.enum(imageResolutions).default('1K').describe('分辨率'),
  thinking: z.enum(['low', 'medium', 'high']).optional().describe('思考等级，不填用页面上的默认档'),
  accountId,
  requestId,
});

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const upscaleSchema = z.strictObject({
  projectId: uuid.describe('作品所在的 Flow 项目编号，取自生成结果的 projectId'),
  mediaId: uuid.describe('作品编号，取自生成结果 artifacts 里的 mediaId'),
  accountId: z.string().min(1).describe('做出这件作品的账号。放大只能在同一个账号里做，所以必填'),
  resolution: z.enum(upscales).optional()
    .describe('放大到哪一档，不填用这件作品能用的最便宜、最小的那一档。Flow 按原片大小和账号档位决定给哪几档；4K 只有 Ultra 有'),
  maxCredits: z.number().int().min(0).max(2000).default(defaultUpscaleCap)
    .describe(`最多花多少点。Flow 在菜单里写明的点数超过它就不按，不花点；不填是 ${defaultUpscaleCap}。到 1080p 的放大通常是 0 点`),
  requestId,
});

// What both ways of changing a finished piece need: which piece, in whose account, and a cap.
const onPiece = {
  projectId: uuid.describe('作品所在的 Flow 项目编号，取自生成结果的 projectId'),
  mediaId: uuid.describe('作品编号，取自生成结果 artifacts 里的 mediaId'),
  accountId: z.string().min(1).describe('做出这件作品的账号。只能在同一个账号里改，所以必填'),
  model: z.enum(changeModels).default(changeModels[0])
    .describe(`改片只支持 ${changeModels.join('、')}；veo-3.1-lite 按段计价、改片也没有实测过，暂不收`),
  maxCredits: z.number().int().min(1).max(2000).default(defaultCap)
    .describe(`最多花多少点。Flow 算出的点数超过它就按拒绝，不花点；不填是 ${defaultCap}`),
  requestId,
};

const editSchema = z.strictObject({
  ...onPiece,
  prompt: z.string().min(1).max(10_000).refine(filled, '不能为空白').describe('要怎么改这段视频'),
  durationSeconds: z.number().int().min(3).max(maxSeconds).optional()
    .describe(`改出来的新片多长（秒），3 到 ${maxSeconds}，不填跟着原片走；${ultraSeconds} 秒起只有 Ultra 账号能用`),
});

const extendSchema = z.strictObject({
  ...onPiece,
  prompt: z.string().min(1).max(10_000).refine(filled, '不能为空白').describe('延长出来的那几秒里要发生什么'),
  durationSeconds: z.number().int().min(extendSeconds.least).max(extendSeconds.most).default(defaultExtend)
    .describe(`往后延长几秒，${extendSeconds.least} 到 ${extendSeconds.most}（Flow 自己给的档），不填 ${defaultExtend}`),
});

const reasons = {
  LOGIN_REQUIRED: '',
  ACCOUNT_BUSY: '该账号的专用浏览器或会话正在被别的程序使用，稍后再试。',
  BROWSER_UNAVAILABLE: '专用浏览器没能打开。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  INVALID_PROXY: '代理地址无效，请检查 GAM_PROXY。',
  INVALID_REQUEST: '请求内容无效。',
  NOT_INSTALLED: '缺少 Python 环境，请在项目目录运行 ' + installer + '。',
  CONSENT_REQUIRED: 'Flow 弹出了需要账号本人处理的窗口，服务不代点。',
  PAGE_CHANGED: 'Flow 页面和预期不一样，可能改版了。',
  VERIFICATION_REQUIRED: 'Google 要求人机验证，需要本人在专用浏览器里处理。',
  UNSUPPORTED_SETTING: 'Flow 的设置面板里没有所选的项，或没能切过去。',
  FLOW_TIER_REQUIRED: '这个参数只有 Ultra 账号能用。',
  FLOW_CREDITS_EXHAUSTED: 'Flow 点数不够。',
  FLOW_COST_TOO_HIGH: '这次要花的点数超过了 maxCredits。',
  FLOW_COST_UNCLEAR: 'Flow 没把这次要花多少点说清楚（说了不止一个，或者数字读不出来），没有批准。',
  FLOW_UNEXPECTED_COST: '作图不该花点，Flow 却问起了点数，已按拒绝。',
  FLOW_PARAMS_MISMATCH: 'Flow 复述的参数和请求对不上，没有批准。',
  FLOW_NO_CONFIRMATION: 'Flow 没有弹出花点确认框。',
  FLOW_CONFIRM_OFF: 'Flow 这个项目的“生成前先确认”被关掉了。',
  FLOW_IMAGE_QUOTA_EXHAUSTED: 'Flow 今天的图片额度用完了。',
  FLOW_UPLOAD_FAILED: '参考图没能传进 Flow。',
  FLOW_REFUSED: 'Flow 不肯生成这个内容。',
  FLOW_ERROR: 'Flow 报错，没有给出成品。',
  FLOW_TIMEOUT: '已批准，到时限还没有生成完。',
  FLOW_UNCONFIRMED: '按了批准，但没能确认结果。',
  DOWNLOAD_FAILED: '成品已经生成，但没能下载保存。',
  READ_FAILED: '没能读到 Flow 的点数，可以稍后再试。',
  BINDING_CHANGED: '专用浏览器里登录的账号和原来登记的不一致。',
  WORKER_TIMEOUT: '操作网页的进程中断或超时。',
  WORKER_ERROR: '操作网页的进程出错。',
};
const states = {
  notStarted: '没有发送，不花点。',
  completed: '已经发送过一次，服务不会自动重发。',
  unknown: '可能已经花了点，结果没有拿到。服务不会自动重发；成品可能在这个账号 Flow 的项目里。',
};

export class FlowError extends Error {
  constructor(code, remoteState, detail, note = '', account) {
    const known = Object.hasOwn(reasons, code) ? code : 'WORKER_ERROR';
    if (known === 'LOGIN_REQUIRED') detail = undefined;
    const words = typeof detail === 'string' && detail.trim() ? `页面情况：${detail.trim().slice(0, 300)} ` : '';
    super(known === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED: ' + loginMessage(account) + states[remoteState]
      : `${known}: ${reasons[known]}${words}${note}${states[remoteState]}`);
    this.code = known;
    this.detail = detail;
    this.remoteState = remoteState;
    this.statusCode = remoteState === 'unknown' ? 409 : 503;
  }
}

// The next midnight in Pacific time, where Google resets its daily allowances.
function nextPacificDay(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23',
    hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(now);
  const value = type => Number(parts.find(item => item.type === type).value);
  return now + (86_400 - (value('hour') * 3600 + value('minute') * 60 + value('second'))) * 1000;
}

const longVideo = input => (settings(input).durationSeconds ?? 0) >= ultraSeconds;

// A caller's own pictures, judged before anything is queued: the same local-file rule as every
// other read, so this service's own data directory, a parent-directory step and anything that
// looks like a key, a cookie or a browser profile are all out.
export function checkReferences(home, files = []) {
  for (const [index, file] of files.entries()) {
    const source = resolve(file);
    const step = relative(resolve(home), source);
    // As in assets.js: a step that stays inside this service's own data directory is not a step out.
    const outside = Boolean(step) && (step.startsWith('..' + sep) || step === '..' || isAbsolute(step));
    if (sensitivePath(source)) throw refusal(400, `referenceImages：第 ${index + 1} 张 ${sensitiveFile().message}`);
    let stat;
    try { stat = statSync(source, { throwIfNoEntry: false }); }
    catch { throw refusal(400, '无法读取参考图，请检查文件权限，再选择本机图片。'); }
    const problem = file.split(/[\\/]/).includes('..') ? '路径里不能有 ..'
      : !outside ? '在本服务的数据目录里，不读'
        : !referenceTypes.includes(extname(source).toLowerCase()) ? '不是 PNG、JPEG 或 WebP 图片'
          : !stat ? '找不到' : !stat.isFile() ? '不是文件' : !stat.size ? '是空文件'
            : stat.size > referenceBytes ? `超过 ${referenceBytes / 1024 / 1024} MB 上限` : undefined;
    if (problem) throw refusal(400, `referenceImages：第 ${index + 1} 张${problem}，请重新选择本机图片。`);
  }
}

// The same pictures again, read through and written into the staging directory the worker uploads
// from. Only the names cross over, so no path a caller gave reaches the browser. The names carry
// a fresh random word every time: Flow keeps uploads in a list of its own, and the worker finds
// this call's picture there by name, so a name used before would match the older one.
async function stageReferences(home, stage, files = []) {
  const names = [];
  const once = randomBytes(5).toString('hex');
  for (const [index, file] of files.entries()) {
    const asset = await readNamedFile(home, file, name => (referenceTypes.includes(extname(name).toLowerCase()) ? referenceBytes : 0));
    const { kind } = material(asset);
    if (kind !== 'image') throw refusal(400, `referenceImages：第 ${index + 1} 张不是图片，请换用 PNG、JPEG 或 WebP`);
    names.push(`ref-${once}-${index + 1}${extname(asset.filename).toLowerCase()}`);
    writeFileSync(join(stage, names.at(-1)), asset.bytes, { flag: 'wx', mode: 0o600 });
  }
  return names;
}

const isBalance = result => typeof result?.credits === 'number' && typeof result.tier === 'string';
const isWork = result => Array.isArray(result?.files) && result.files.length > 0 && Array.isArray(result.pieces);

function parseReply(line, accepts) {
  const reply = JSON.parse(line);
  if (reply.ok === true && accepts(reply.result)) return reply;
  if (reply.ok === false && Object.hasOwn(states, reply.error?.remoteState)) return reply;
  throw new Error();
}

// One call, one process, speaking the same protocol as direct/aistudio.py.
function spawnWorker(home, script, request, accepts, signal, spawnProcess, onSubmitted) {
  return new Promise((resolveResult, reject) => {
    let submitted = false;
    const fail = (code, state = submitted ? 'unknown' : 'notStarted', detail) =>
      reject(new FlowError(code, state, detail, undefined, request.accountId));
    const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
    if (spawnProcess === spawn && !existsSync(python)) return fail('NOT_INSTALLED');
    if (signal.aborted) return fail('WORKER_TIMEOUT');
    let child;
    try {
      child = spawnProcess(python, ['-I', script], {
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
        try { onSubmitted?.(); } catch { /* Only costs the note. */ }
      }
    });
    child.stdin.on('error', () => stop('WORKER_ERROR'));
    child.on('error', () => stop('NOT_INSTALLED'));
    child.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (stopped) return fail(stopped);
      let reply;
      try { reply = parseReply(Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').at(-1), accepts); }
      catch { return fail('WORKER_ERROR'); }
      if (reply.ok) return resolveResult(reply.result);
      const { code, remoteState, message } = reply.error;
      // Once the spend is approved nobody may say it never was: that would allow a second one.
      fail(code === 'PUBLIC_ERROR_UNUSUAL_ACTIVITY' ? 'VERIFICATION_REQUIRED' : code,
        submitted && remoteState === 'notStarted' ? 'unknown' : remoteState, message);
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}

export function createFlowTools(home, gemini, { spawnProcess = spawn, timeoutMs } = {}) {
  const gate = submissionGate(home, 'flow');
  const logins = loginTracker(home);
  const runWorker = (home, script, request, ...rest) =>
    logins.track(request.accountId, spawnWorker(home, script, request, ...rest), request.action !== 'balance');
  // The last reading of each account, so that a listing and a request a moment apart read once.
  const recent = new Map();

  async function readBalance(id, { signal, force = false, noBrowser } = {}) {
    const held = recent.get(id);
    if (!force && held && held.at >= loginTime(home, id) && held.at + freshMs > Date.now()) return held.promise;
    const promise = gate.observe(() => runWorker(home, reader, { action: 'balance', accountId: id, ...(noBrowser && { noBrowser }) }, isBalance,
      AbortSignal.any([AbortSignal.timeout(readBudgetMs), ...(signal ? [signal] : [])]), spawnProcess))
      .then(balance => {
        noteBalance(home, id, balance);
        return balance;
      });
    promise.catch(() => { if (recent.get(id)?.promise === promise) recent.delete(id); });
    recent.set(id, { at: Date.now(), promise });
    return promise;
  }

  function unavailable() {
    const ids = flowAccounts(home);
    if (!ids.length) return 'Flow 未开通：运行 node src/accounts-cli.js flow-on <账号别名...>';
    if (!ids.some(id => gemini.dedicated(id))) return `Flow 指定的账号 ${ids.join('、')} 不存在、已停用或不是直连账号`;
  }

  // Which accounts may take this request, in order, going by the last reading of each. The one
  // with the most credits left goes first: the worker reads the figure again before it sends, so
  // an old one never costs anything, but an old one left in front would keep sending every
  // request to an account that ran out.
  function accounts(input, pictures) {
    const ids = flowAccounts(home);
    if (input.accountId !== undefined) return [input.accountId];
    if (ids.length < 2) return ids;
    const usable = ids.filter(id => gemini.dedicated(id) && (pictures ? !picturesUntil(home, id) : fits(id, input)));
    if (pictures) return usable;
    const left = id => savedBalance(home, id)?.credits;
    return usable.slice().sort((one, other) => (left(other) ?? Infinity) - (left(one) ?? Infinity));
  }

  // A length over ten seconds is an Ultra setting; an account whose plan is not known yet is
  // tried all the same, and the page has the last word.
  const fits = (id, input) => !longVideo(input) || tierOf(home, id) !== 'pro';

  function bind(input, pictures) {
    gate.check();
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = flowAccounts(home);
    if (input.accountId !== undefined && !ids.includes(input.accountId)) {
      throw refusal(404, `Flow 只开通了账号 ${ids.join('、')}`);
    }
    if (input.accountId !== undefined && !gemini.dedicated(input.accountId)) {
      throw refusal(404, `Flow 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    const [id] = accounts(input, pictures);
    if (id) return id;
    if (pictures) {
      const used = ids.map(one => [one, picturesUntil(home, one)]).filter(([, until]) => until);
      throw new FlowError('FLOW_IMAGE_QUOTA_EXHAUSTED', 'notStarted', undefined,
        `${used.map(([one, until]) => `${one} 预计 ${localTime(until)} 恢复`).join('；')}。`);
    }
    throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
      `${settings(input).durationSeconds} 秒的视频只有 Ultra 账号能做，开通的账号里没有。`);
  }

  // Everything that can be settled before a single credit is at stake.
  async function guard(input, accountId, signal) {
    let balance;
    try {
      balance = await readBalance(accountId, { signal, force: true });
    } catch (error) {
      // Without a number there is no way to tell whether this would overspend.
      throw error instanceof FlowError ? error : new FlowError('READ_FAILED', 'notStarted');
    }
    if (longVideo(input) && balance.tier !== 'ultra') {
      throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
        `${accountId} 是 ${balance.tier} 档，做不了 ${settings(input).durationSeconds} 秒的视频，未发送。`);
    }
    const wanted = priceOf(input, balance.tier);
    if (wanted > input.maxCredits) {
      throw new FlowError('FLOW_COST_TOO_HIGH', 'notStarted', undefined,
        `按 Flow 的价目表这次约 ${wanted} 点，超过 maxCredits ${input.maxCredits}，未发送。`);
    }
    if (balance.credits < wanted) {
      throw new FlowError('FLOW_CREDITS_EXHAUSTED', 'notStarted', undefined,
        `${accountId} 还剩 ${balance.credits} 点，这次约要 ${wanted} 点`
        + `${balance.refreshAt ? `，${localTime(balance.refreshAt * 1000)} 恢复` : ''}，未发送。`);
    }
    return { balance, wanted };
  }

  // One request, from the reading that lets it go ahead to the reading that says what it cost.
  // Both belong inside the account's turn: read outside it, "before" can be another request's
  // "after", and what this one is said to have cost would be somebody else's spending too.
  async function send(request, context, accountId, action, prepare) {
    const startedAt = Date.now();
    let started = false;
    function checkAccount() {
      context.assertEnabled?.();
      // It may have waited for hours: the pool can be off or on other accounts by now.
      if (!gemini.dedicated(accountId) || !flowAccounts(home).includes(accountId)) {
        throw Object.assign(new Error('Flow 已关闭或换了账号，没有发送。'), { statusCode: 409 });
      }
    }
    try {
      return await gemini.occupy(accountId, () => gate.run(context.signal, async before => {
        checkAccount();
        started = true;
        const result = await runWorker(home, worker, { accountId, ...request }, isWork,
          AbortSignal.any([AbortSignal.timeout(timeoutMs ?? budgetMs), ...(context.signal ? [context.signal] : [])]),
          spawnProcess,
          () => context.onProgress?.({ submittedAt: new Date().toISOString(), sentTo: accountId }));
        return { ...result, ...(before && await charged(accountId, before, context.signal)) };
      }, () => {
        checkAccount();
        return prepare?.();
      }));
    } catch (error) {
      // Without a worker nothing can have been sent.
      throw started ? error : Object.assign(error, { remoteState: 'notStarted' });
    } finally {
      if (started) recordTiming(home, { at: new Date(startedAt).toISOString(), accountId, action,
        model: request.model, totalMs: Date.now() - startedAt });
    }
  }

  // What the account had before and after, so the result says what this really cost.
  async function charged(accountId, before, signal) {
    try {
      const after = await readBalance(accountId, { signal, force: true });
      return { creditsBefore: before.credits, creditsAfter: after.credits,
        creditsCharged: Math.max(0, Math.round((before.credits - after.credits) * 1000) / 1000),
        ...(after.refreshAt && { creditsRefreshAt: new Date(after.refreshAt * 1000).toISOString() }) };
    } catch {
      // The work is done and saved; an unreadable balance only costs the accounting.
      return { creditsBefore: before.credits, creditsAfter: null, creditsCharged: null };
    }
  }

  const common = { pool: 'flow', unavailable,
    poolAccounts: () => gate.report(logins.report(flowStatus(home, id => Boolean(gemini.dedicated(id))))),
    // Reading nothing at all is reported, so the answer can say its figures are from the last
    // time rather than from now.
    async poolQuota(signal, only, noBrowser) {
      const ids = flowAccounts(home).filter(id => (!only || id === only) && gemini.dedicated(id));
      const tried = await Promise.allSettled(ids.map(id => readBalance(id, { signal, noBrowser, force: noBrowser })));
      if (ids.length && tried.every(one => one.status === 'rejected')) throw tried[0].reason;
      return gate.report(logins.report(flowStatus(home, id => Boolean(gemini.dedicated(id)))));
    } };

  const video = {
    ...common,
    name: 'flow.video',
    group: '创作',
    description: '用订阅在 Google Flow 的点数生成视频，可选模型、时长、分辨率、比例和段数，必有花点确认和上限保护；'
      + '和 Gemini 网页版、AI Studio 的额度分开算，点数能查到实数。',
    inputSchema: videoSchema,
    accounts: input => accounts(input, false),
    bind(input) {
      const id = bind(input, false);
      checkReferences(home, picturesFor(input));
      return id;
    },
    execute(input, context) {
      const { prompt, aspectRatio, maxCredits } = input;
      return withStage(home, async stage => {
        const referenceFiles = await stageReferences(home, stage, picturesFor(input));
        const result = await send({ action: 'video', prompt, aspectRatio, maxCredits,
          ...settings(input), ...(input.firstFrame && { frameMode: input.lastFrame ? 'firstLast' : 'first' }),
          ...(referenceFiles.length && { referenceFiles }), stagingDir: stage },
        context, context.accountId, 'flow-video',
        async () => (await guard(input, context.accountId, context.signal)).balance);
        const artifacts = result.files.map((file, index) => {
          const bytes = stagedBytes(stage, file, fileLimit);
          if (!bytes) throw new FlowError('DOWNLOAD_FAILED', 'completed');
          let path;
          try { path = context.writeArtifact(file.name, bytes); } catch { throw new FlowError('DOWNLOAD_FAILED', 'completed'); }
          return { path, filename: file.name, mimeType: 'video/mp4', sizeBytes: bytes.length,
            ...result.pieces[index], ...measure(bytes) };
        });
        return { ...describe(result), accountId: context.accountId, artifacts, ...spending(result),
          ...(input.firstFrame && { frameMode: 'agent', frameNote: '智能体已复述帧位置，未锁定画面，请检查成片首尾。' }) };
      });
    },
  };

  const image = {
    ...common,
    name: 'flow.image',
    group: '创作',
    description: 'Flow 里作图：走 Flow 单独的每日图片额度，不花 Flow 点数，可选模型、比例、分辨率和思考等级。'
      + '和 gemini.image、aistudio.image 是三份不同的额度。',
    inputSchema: imageSchema,
    accounts: input => accounts(input, true),
    bind(input) {
      const id = bind(input, true);
      checkReferences(home, input.referenceImages);
      return id;
    },
    execute(input, context) {
      const { prompt, model, aspectRatio, resolution, thinking } = input;
      return withStage(home, async stage => {
        const referenceFiles = await stageReferences(home, stage, input.referenceImages);
        let result;
        try {
          result = await send({ action: 'image', prompt, model, aspectRatio, resolution, count: 1,
            ...(referenceFiles.length && { referenceFiles }), ...(thinking && { thinking }), stagingDir: stage }, context, context.accountId, 'flow-image',
          // A picture costs no credits. The figures are still read on both sides, so the result
          // can show it really cost nothing rather than say so.
          () => readBalance(context.accountId, { signal: context.signal, force: true }).catch(error => {
            if (error.code === 'VERIFICATION_REQUIRED') throw error;
            return null;
          }));
        } catch (error) {
          if (error?.code === 'FLOW_IMAGE_QUOTA_EXHAUSTED') {
            notePictures(home, context.accountId, error.detail, nextPacificDay());
          }
          throw error;
        }
        const artifacts = result.files.map((file, index) => {
          const bytes = stagedBytes(stage, file, fileLimit);
          const picture = bytes && inspectImage(bytes);
          if (!picture) throw new FlowError('DOWNLOAD_FAILED', 'completed');
          let path;
          try { path = context.writeArtifact(file.name, bytes); } catch { throw new FlowError('DOWNLOAD_FAILED', 'completed'); }
          return { path, filename: file.name, sizeBytes: bytes.length, ...result.pieces[index], ...picture };
        });
        return { ...describe(result), accountId: context.accountId, artifacts, ...spending(result) };
      });
    },
  };

  // 4K is an Ultra setting. A plan that has not been read yet is tried all the same; the page,
  // and the figure it writes into its own menu, have the last word.
  const enlarges = (id, size) => size !== '4K'
    || (savedBalance(home, id)?.models?.upsample4k ?? tierOf(home, id) !== 'pro');

  function bindUpscale(input) {
    gate.check();
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = flowAccounts(home);
    if (!ids.includes(input.accountId)) throw refusal(404, `Flow 只开通了账号 ${ids.join('、')}`);
    if (!gemini.dedicated(input.accountId)) {
      throw refusal(404, `Flow 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    if (!enlarges(input.accountId, input.resolution)) {
      throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
        `放大到 ${input.resolution} 只有 Ultra 账号能做，${input.accountId} 不是。`);
    }
    return input.accountId;
  }

  async function guardUpscale(input, accountId, signal) {
    let balance;
    try {
      balance = await readBalance(accountId, { signal, force: true });
    } catch (error) {
      throw error instanceof FlowError ? error : new FlowError('READ_FAILED', 'notStarted');
    }
    if (input.resolution === '4K' && (balance.models?.upsample4k ?? balance.tier === 'ultra') !== true) {
      throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
        `${accountId} 是 ${balance.tier} 档，做不了 4K 高清重塑，未发送。`);
    }
    const wanted = upscalePrice(input.resolution);
    if (wanted > input.maxCredits) {
      throw new FlowError('FLOW_COST_TOO_HIGH', 'notStarted', undefined,
        `按 Flow 的价目表放大到 ${input.resolution} 约 ${wanted} 点，超过 maxCredits ${input.maxCredits}，未发送。`);
    }
    if (balance.credits < wanted) {
      throw new FlowError('FLOW_CREDITS_EXHAUSTED', 'notStarted', undefined,
        `${accountId} 还剩 ${balance.credits} 点，这次约要 ${wanted} 点`
        + `${balance.refreshAt ? `，${localTime(balance.refreshAt * 1000)} 恢复` : ''}，未发送。`);
    }
    return balance;
  }

  const upscale = {
    ...common,
    name: 'flow.upscale',
    group: '创作',
    description: '把 Flow 里已经做好的视频高清重塑到更大的分辨率（1080p、4K 等，看原片大小和账号档位），'
      + '点数由 Flow 自己在菜单里写明，超过上限就不按；成品另存一份，不改原作品。',
    inputSchema: upscaleSchema,
    accounts: input => [input.accountId],
    bind: bindUpscale,
    execute(input, context) {
      const { projectId, mediaId, resolution, maxCredits } = input;
      return withStage(home, async stage => {
        const result = await send({ action: 'upscale', projectId, mediaId, maxCredits,
          ...(resolution && { resolution }), stagingDir: stage }, context, context.accountId, 'flow-upscale',
        () => guardUpscale(input, context.accountId, context.signal));
        const artifacts = result.files.map((file, index) => {
          const bytes = stagedBytes(stage, file, fileLimit);
          if (!bytes) throw new FlowError('DOWNLOAD_FAILED', 'completed');
          let path;
          try { path = context.writeArtifact(file.name, bytes); } catch { throw new FlowError('DOWNLOAD_FAILED', 'completed'); }
          return { path, filename: file.name, mimeType: 'video/mp4', sizeBytes: bytes.length,
            ...result.pieces[index], ...measure(bytes) };
        });
        return { ...describe(result), accountId: context.accountId, artifacts, ...spending(result) };
      });
    },
  };

  // Which account may take this: only the one that holds the piece, and for a long new piece
  // only an Ultra plan. A plan not read yet is tried all the same; the page has the last word.
  function bindChange(input) {
    gate.check();
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = flowAccounts(home);
    if (!ids.includes(input.accountId)) throw refusal(404, `Flow 只开通了账号 ${ids.join('、')}`);
    if (!gemini.dedicated(input.accountId)) {
      throw refusal(404, `Flow 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    if ((input.durationSeconds ?? 0) >= ultraSeconds && tierOf(home, input.accountId) === 'pro') {
      throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
        `${input.durationSeconds} 秒的视频只有 Ultra 账号能做，${input.accountId} 不是。`);
    }
    return input.accountId;
  }

  async function guardChange(input, accountId, signal) {
    let balance;
    try {
      balance = await readBalance(accountId, { signal, force: true });
    } catch (error) {
      throw error instanceof FlowError ? error : new FlowError('READ_FAILED', 'notStarted');
    }
    if ((input.durationSeconds ?? 0) >= ultraSeconds && balance.tier !== 'ultra') {
      throw new FlowError('FLOW_TIER_REQUIRED', 'notStarted', undefined,
        `${accountId} 是 ${balance.tier} 档，做不了 ${input.durationSeconds} 秒的视频，未发送。`);
    }
    const wanted = changePrice(input);
    if (wanted > input.maxCredits) {
      throw new FlowError('FLOW_COST_TOO_HIGH', 'notStarted', undefined,
        `按 Flow 改片的价钱这次至少 ${wanted} 点，超过 maxCredits ${input.maxCredits}，未发送。`);
    }
    if (balance.credits < wanted) {
      throw new FlowError('FLOW_CREDITS_EXHAUSTED', 'notStarted', undefined,
        `${accountId} 还剩 ${balance.credits} 点，这次至少要 ${wanted} 点`
        + `${balance.refreshAt ? `，${localTime(balance.refreshAt * 1000)} 恢复` : ''}，未发送。`);
    }
    return balance;
  }

  // Rewriting a piece and carrying it on are the same errand with a different sentence: the
  // worker opens the piece, hands it to the agent of its own project, and nothing is spent until
  // the agent's own figure fits under the cap. Neither saves a second piece: Flow has no "save
  // as", so the piece keeps its number and gains a version, and the old one lives on only in the
  // editor's history.
  function changeTool({ name, action, description, inputSchema }) {
    return {
      ...common,
      name,
      group: '创作',
      description,
      inputSchema,
      accounts: input => [input.accountId],
      bind: bindChange,
      execute(input, context) {
        const { projectId, mediaId, prompt, model, durationSeconds, maxCredits } = input;
        return withStage(home, async stage => {
          const result = await send({ action, projectId, mediaId, prompt, model, count: 1, maxCredits,
            ...(durationSeconds !== undefined && { durationSeconds }), stagingDir: stage },
          context, context.accountId, `flow-${action}`,
          () => guardChange(input, context.accountId, context.signal));
          const artifacts = result.files.map((file, index) => {
            const bytes = stagedBytes(stage, file, fileLimit);
            if (!bytes) throw new FlowError('DOWNLOAD_FAILED', 'completed');
            let path;
            try { path = context.writeArtifact(file.name, bytes); } catch { throw new FlowError('DOWNLOAD_FAILED', 'completed'); }
            return { path, filename: file.name, mimeType: 'video/mp4', sizeBytes: bytes.length,
              ...result.pieces[index], ...measure(bytes) };
          });
          return { ...describe(result), accountId: context.accountId, artifacts, ...spending(result) };
        });
      },
    };
  }

  const edit = changeTool({
    name: 'flow.edit', action: 'edit', inputSchema: editSchema,
    description: '按文字说明改 Flow 里已经做好的一段视频：走这件作品自己的智能体对话，'
      + '有花点确认和上限保护。改出来的是在原作品上加一个版本，作品编号不变，Flow 没有另存为，'
      + '要保留原片请先下载。',
  });

  const extend = changeTool({
    name: 'flow.extend', action: 'extend', inputSchema: extendSchema,
    description: '把 Flow 里已经做好的一段视频往后延长几秒（3 到 10 秒，Flow 自己给的档）：'
      + '走这件作品自己的智能体对话，有花点确认和上限保护。延长出来的是在原作品上加一个版本，'
      + '作品编号不变，Flow 没有另存为，要保留原片请先下载。',
  });

  return [video, image, upscale, edit, extend];
}

// What the account held before and after, as read inside its own turn.
function spending({ creditsBefore, creditsAfter, creditsCharged, creditsRefreshAt }) {
  if (creditsBefore === undefined) return {};
  return { creditsBefore, creditsAfter, creditsCharged, ...(creditsRefreshAt && { creditsRefreshAt }) };
}

// What the worker saw, without the file bookkeeping.
function describe({ projectId, count, generationSeconds, creditsQuoted, creditsReceipt, agentSummary, confirmText,
  resolution, sourceMediaId, versions, sourceDurationShown }) {
  return { projectId, count, generationSeconds, ...(resolution !== undefined && { resolution }),
    ...(sourceMediaId !== undefined && { sourceMediaId, versions, sourceDurationShown }),
    ...(creditsQuoted !== undefined && { creditsQuoted }),
    ...(creditsReceipt !== undefined && { creditsReceipt }),
    ...(agentSummary && { agentSummary }), ...(confirmText && { confirmText }) };
}

// The file without its pictures and sound: enough to read the size and length of any video.
function outline(bytes) {
  const parts = [];
  for (let at = 0; at < bytes.length;) {
    let size = bytes.readUInt32BE(at);
    if (size === 1) size = Number(bytes.readBigUInt64BE(at + 8));
    if (size < 8 || at + size > bytes.length) throw new Error('Not an MP4 file.');
    parts.push(bytes.toString('latin1', at + 4, at + 8) === 'mdat' ? Buffer.from('\0\0\0\x09mdat\0', 'latin1') : bytes.subarray(at, at + size));
    at += size;
  }
  return Buffer.concat(parts);
}

// Paid for and saved: a file that cannot be read through costs only these.
function measure(bytes) {
  try {
    const { durationMs, width, height, hasAudio } = inspectMedia(outline(bytes), 'video');
    return { format: 'mp4', durationMs, width, height, hasAudio };
  } catch { return { format: 'mp4', durationMs: null, width: null, height: null, hasAudio: null }; }
}
