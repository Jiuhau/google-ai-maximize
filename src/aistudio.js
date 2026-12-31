import { submissionGate } from './submission-gate.js';
import { loginMessage, loginTracker } from './login-status.js';
// The AI Studio web pool: text generation and speech on the subscription's own AI Studio allowance,
// through the page in the account's dedicated browser. See docs/aistudio.md and direct/aistudio.py.
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { closedTo, noteModel, noteQuota, noteSuccess, noteVideo, setStudioAccounts, studioAccounts, studioStatus } from './aistudio-accounts.js';
import { createMusicTool } from './aistudio-music.js';
import { createImageTool } from './aistudio-image.js';
import { environmentKeys, recordTiming } from './gemini/direct.js';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { inspectMedia, maxMediaBytes } from './gemini/features/media-bytes.js';
import { checkAudio, createTranscribeTool } from './aistudio-transcribe.js';
import { refusal } from './refusals.js';
import { createVideoTool } from './aistudio-video.js';
import { installer, localPath, venvPython } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'direct', 'aistudio.py');
const outputLimit = 8 * 1024 * 1024;
// The worker's own limits: 45 s for the page, 600 s for the reply, and the steps around them.
// It reports what it knows when one is reached; this only ends a worker that hangs.
const budgetMs = 12 * 60_000;
// Uploading may take another 5 minutes, and speech has settings to make and a file to download.
const longBudgetMs = 18 * 60_000;

// Text models the page offers to a Pro account without an API key (2026-12-23), and Carbon, which
// takes an Ultra one.
export const studioModels = ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-neon', 'gemini-3.8-flash',
  'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview'];

const speechModels = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const styles = ['whisper', 'friendly', 'narration', 'promote', 'podcast'];

const filled = value => value.trim().length > 0;
const requestId = z.string().min(1).max(128).refine(filled, '不能为空白')
  .describe('全局唯一，只有重试同一请求时沿用');
const accountId = z.string().min(1).optional();

const generateSchema = z.strictObject({
  prompt: z.string().min(1).max(100_000).refine(value => value.trim().length > 0, '不能为空白'),
  model: z.enum(studioModels).default(studioModels[0]),
  thinking: z.enum(['minimal', 'low', 'medium', 'high', 'extraHigh']).optional()
    .describe('不填用模型自己的默认档；各模型支持的档位不同，不支持时报 UNSUPPORTED_SETTING，不发送'),
  webSearch: z.boolean().optional().describe('联网搜索，不填就是开'),
  systemInstruction: z.string().max(100_000).refine(filled, '不能为空白').optional()
    .describe('系统指令：对整个回答的要求，如语气、语言、角色；不填就是没有'),
  temperature: z.number().min(0).max(2).refine(value => Math.abs(value * 20 - Math.round(value * 20)) < 1e-6, '须是 0.05 的倍数').optional()
    .describe('温度，0 到 2，步长 0.05，越高越发散；不填用默认的 1。模型没有这项时报 UNSUPPORTED_SETTING，不发送'),
  files: z.array(z.string().max(250).regex(localPath())).min(1).max(10).optional()
    .describe('要分析的本机文件，绝对路径；会存进账号的 Google Drive'),
  outputSchema: z.record(z.string(), z.unknown()).optional()
    .refine(value => value === undefined || (value.type === 'object' && JSON.stringify(value).length <= 50_000), '最外层须是 {"type":"object"}，不超过 5 万字符')
    .describe('要求按这个 JSON schema 回答，解析好的结果在 result.data'),
  accountId,
  requestId,
});

const line = z.string().min(1).max(8000).refine(filled, '不能为空白');
const voice = z.string().regex(/^[A-Za-z]{2,40}$/).optional().describe('声音名，如 Kore、Puck');
const style = z.enum(styles).optional().describe('说话风格');
// The model reads at most 8,192 tokens at once.
const speechLimit = 8000;

const speechSchema = z.strictObject({
  text: line.optional().describe('一个人读的文字；对话用 speakers 和 turns'),
  voice,
  style,
  speakers: z.array(z.strictObject({ name: z.string().min(1).max(40), voice, style })).length(2).optional()
    .describe('对话的两个说话人'),
  turns: z.array(z.strictObject({ speaker: z.string().min(1).max(40), text: line, style })).min(2).max(60).optional()
    .describe('对话的每一句，speaker 填 speakers 里的 name'),
  model: z.enum(speechModels).default(speechModels[0]),
  accountId,
  requestId,
}).superRefine((input, context) => {
  const issue = (path, message) => context.addIssue({ code: 'custom', path: [path], message });
  const { text, turns, speakers } = input;
  if ((text === undefined) === (turns === undefined)) return issue('text', '和 turns 必须且只能填一个');
  if (text !== undefined) return speakers && issue('speakers', '只用于对话，要和 turns 一起填');
  if (!speakers) return issue('speakers', '对话必须写明两个说话人');
  if (input.voice || input.style) return issue(input.voice ? 'voice' : 'style', '对话里要写在 speakers 或 turns 里');
  if (speakers[0].name === speakers[1].name) return issue('speakers', '两个说话人不能同名');
  if (turns.reduce((total, turn) => total + turn.text.length, 0) > speechLimit) issue('turns', `合计不能超过 ${speechLimit} 字符`);
  for (const { name } of speakers) if (!turns.some(turn => turn.speaker === name)) issue('turns', `没有 ${name} 的台词`);
  turns.forEach((turn, index) => {
    if (!speakers.some(({ name }) => name === turn.speaker)) return issue('turns', `第 ${index + 1} 句的 speaker 不在 speakers 里`);
    const before = turns[index - 1];
    // The page hands its blocks to the two speakers in turn, so these become one block.
    if (before?.speaker === turn.speaker && styleOf(speakers, before) !== styleOf(speakers, turn)) {
      issue('turns', `第 ${index} 和 ${index + 1} 句是同一个人连着说，风格必须一样`);
    }
  });
});

const styleOf = (speakers, turn) => turn.style ?? speakers.find(({ name }) => name === turn.speaker)?.style;

// The page's own form: blocks spoken by its first and second speaker alternately.
export function speechBlocks({ text, voice, style, speakers, turns }) {
  if (text !== undefined) return { blocks: [{ text, ...(style && { style }) }], voices: [voice ?? null], names: [] };
  const blocks = [];
  let last;
  for (const turn of turns) {
    if (turn.speaker === last) { blocks.at(-1).text += '\n' + turn.text; continue; }
    const chosen = styleOf(speakers, turn);
    blocks.push({ text: turn.text, ...(chosen && { style: chosen }) });
    last = turn.speaker;
  }
  const names = [turns[0].speaker, speakers.find(({ name }) => name !== turns[0].speaker).name];
  return { blocks, voices: names.map(name => speakers.find(speaker => speaker.name === name).voice ?? null), names };
}

// Refused before anything is queued. The page has limits of its own, which are not published.
const megabyte = 1024 * 1024;
function checkFiles(files = []) {
  for (const file of files) {
    const stat = statSync(file, { throwIfNoEntry: false });
    const problem = !stat ? '找不到' : !stat.isFile() ? '不是文件' : !stat.size ? '是空文件'
      : extname(file).toLowerCase() === '.pdf' && stat.size > 50 * megabyte ? '超过 PDF 的 50 MB 上限'
        : stat.size > 100 * megabyte ? '超过 100 MB 上限' : undefined;
    if (problem) throw refusal(400, `files：${file} ${problem}`);
  }
}

const reasons = {
  LOGIN_REQUIRED: '',
  ACCOUNT_BUSY: '该账号的专用浏览器或会话正在被别的程序使用，稍后再试。',
  BROWSER_UNAVAILABLE: '专用浏览器没能打开。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  INVALID_PROXY: '代理地址无效，请检查 GAM_PROXY。',
  INVALID_REQUEST: '请求内容无效。',
  NOT_INSTALLED: '缺少 Python 环境，请在项目目录运行 ' + installer + '。',
  CONSENT_REQUIRED: 'AI Studio 有需要账号本人同意的内容。请本人在终端运行 node src/accounts-cli.js aistudio-setup <账号别名> 开通。',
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
  TRANSCRIPT_TIMEOUT: '已发出，到时限还没有转写完。',
  UPLOAD_FAILED: '文件没有传上去。',
  DOWNLOAD_FAILED: '成品已经生成，但没能下载保存。',
  WORKER_TIMEOUT: '操作网页的进程中断或超时。',
  WORKER_ERROR: '操作网页的进程出错。',
};
const states = {
  notStarted: '没有发送，不耗额度。',
  completed: '已经发送过一次，服务不会自动重发。',
  unknown: '可能已经发送并耗了额度，结果没有拿到，服务也没有办法取回。服务不会自动重发。',
};

export class StudioError extends Error {
  // `note` is about the accounts: which one was given up for which.
  constructor(code, remoteState, detail, account = '<账号别名>', note = '') {
    const known = Object.hasOwn(reasons, code) ? code : 'WORKER_ERROR';
    if (known === 'LOGIN_REQUIRED') detail = undefined;
    const words = typeof detail === 'string' && detail.trim() ? `页面情况：${detail.trim().slice(0, 300)} ` : '';
    super(known === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED: ' + loginMessage(account) + states[remoteState]
      : `${known}: ${reasons[known].replace('<账号别名>', account)}${words}${note}${states[remoteState]}`);
    this.code = known;
    this.detail = detail;
    this.remoteState = remoteState;
    this.statusCode = remoteState === 'unknown' ? 409 : 503;
  }
}

// One account, or none.
export const studioAccount = home => studioAccounts(home)[0];
export const setStudioAccount = (home, accountId) => setStudioAccounts(home, accountId === undefined ? [] : [accountId]);

// The page of an account that does not save its chats, when it is asked for a video.
const videoTool = 'aistudio.video';
const driveOff = /Temporary Chat is not supported/;
// The page said so itself, rather than just not showing the model.
const notInPlan = /^这个账号的套餐没有这个模型/;

// Certain that nothing was generated, and that it lies in the account: only then may the same
// request go to another one.
const isLimit = error => error.code === 'STUDIO_QUOTA_EXHAUSTED' && !error.partial && error.remoteState !== 'unknown';
const isClosed = (error, video) => error.remoteState === 'notStarted'
  && (error.code === 'MODEL_UNAVAILABLE' || video && error.code === 'CONSENT_REQUIRED' && driveOff.test(error.detail));

const isAnswer = result => typeof result?.text === 'string' && Boolean(result.text.trim())
  && ['markdown', 'plain'].includes(result.format) && Array.isArray(result.sources);
const isSpeech = result => Boolean(result?.file) && Array.isArray(result.voices);

function parseReply(line, accepts) {
  const reply = JSON.parse(line);
  if (reply.ok === true && accepts(reply.result)) return reply;
  if (reply.ok === false && Object.hasOwn(states, reply.error?.remoteState)) return reply;
  throw new Error();
}

// The page's files state twice their real bytes per second (seen 2026-12-23), which makes some
// players halve the length. Everything else in the header is right.
function repairRate(bytes) {
  if (bytes.length >= 44 && bytes.toString('latin1', 12, 16) === 'fmt ') bytes.writeUInt32LE(bytes.readUInt32LE(24) * bytes.readUInt16LE(32), 28);
}

// The reply as JSON. Undefined when it is not, as when it was cut short: the text is still there.
function parseData(text) {
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, '$1')); } catch { return undefined; }
}

// One request, one process. Killing it also ends its browser.
function spawnWorker(home, request, accepts, signal, spawnProcess, script = worker) {
  return new Promise((resolveResult, reject) => {
    let submitted = false;
    const fail = (code, state = submitted ? 'unknown' : 'notStarted', detail, more) =>
      reject(Object.assign(new StudioError(code, state, detail, request.accountId), more));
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
      if (!submitted && Buffer.concat(chunks).toString('utf8').startsWith('{"event":"submitted"}\n')) submitted = true;
    });
    child.stdin.on('error', () => stop('WORKER_ERROR'));
    child.on('error', () => stop('NOT_INSTALLED'));
    child.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (stopped) return fail(stopped);
      let reply;
      try { reply = parseReply(Buffer.concat(chunks).toString('utf8').trimEnd().split('\n').at(-1), accepts); }
      catch { return fail('WORKER_ERROR'); }
      if (reply.ok) resolveResult(reply.result);
      else {
        const { code, remoteState, message, partial } = reply.error;
        fail(code, submitted && remoteState === 'notStarted' ? 'unknown' : remoteState, message, partial === true && { partial: true });
      }
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}

export function createStudioTools(home, gemini, { spawnProcess = spawn, timeoutMs } = {}) {
  const gate = submissionGate(home, 'aistudio');
  const logins = loginTracker(home);
  const runWorker = (home, request, ...rest) =>
    logins.track(request.accountId, spawnWorker(home, request, ...rest));
  function unavailable() {
    const ids = studioAccounts(home);
    if (!ids.length) return 'AI Studio 未开通：由账号本人在终端运行 node src/accounts-cli.js aistudio-setup <账号别名>';
    if (!ids.some(id => gemini.dedicated(id))) return `AI Studio 指定的账号 ${ids.join('、')} 不存在、已停用或不是直连账号`;
  }

  // Refused before anything is queued.
  function bind(input) {
    gate.check();
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = studioAccounts(home);
    if (input.accountId !== undefined && !ids.includes(input.accountId)) {
      throw refusal(404, `AI Studio 只开通了账号 ${ids.join('、')}`);
    }
    if (input.accountId !== undefined && !gemini.dedicated(input.accountId)) {
      throw refusal(404, `AI Studio 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    checkFiles(input.files);
    checkAudio(input.file);
  }

  // The accounts that can take it, in order, going by what is known of them. A single account and
  // one the caller chose are always tried: the page has the last word.
  function accounts(name, { accountId, model }) {
    const ids = studioAccounts(home);
    if (accountId !== undefined || ids.length < 2) return accountId !== undefined ? [accountId] : ids;
    return ids.filter(id => gemini.dedicated(id) && !closedTo(home, id, { model, video: name === videoTool }));
  }

  // Why none can. An allowance comes back, so it goes before what an account never had.
  function nobody({ model, video }) {
    const reasons = studioAccounts(home).filter(id => gemini.dedicated(id)).map(id => ({ id, ...closedTo(home, id, { model, video }) }))
      .filter(({ code }) => code);
    const { code } = reasons.find(reason => reason.code === 'STUDIO_QUOTA_EXHAUSTED') ?? reasons[0]
      ?? { code: 'ACCOUNT_BUSY' }; // Free again by now: the next try will find it.
    return new StudioError(code, 'notStarted', undefined, undefined, `${reasons.map(({ id, words }) => `${id} ${words}`).join('；')}。`);
  }

  async function attempt(request, accepts, { signal, accountId, assertEnabled }, action, budget, script) {
    const startedAt = Date.now();
    let worker;
    try {
      return await gemini.occupy(accountId, () => gate.run(signal, () => {
        assertEnabled?.();
        // It may have waited for hours: the pool can be off or on another account by now.
        if (!gemini.dedicated(accountId) || !studioAccounts(home).includes(accountId)) {
          throw Object.assign(new Error('AI Studio 已关闭或换了账号，没有发送。'), { statusCode: 409 });
        }
        worker = runWorker(home, { accountId, ...request }, accepts,
          AbortSignal.any([AbortSignal.timeout(timeoutMs ?? budget), ...(signal ? [signal] : [])]), spawnProcess, script);
        return worker;
      }));
    } catch (error) {
      // Without a worker nothing can have been sent.
      throw worker ? error : Object.assign(error, { remoteState: 'notStarted' });
    } finally {
      if (worker) recordTiming(home, { at: new Date(startedAt).toISOString(), accountId, action, model: request.model,
        totalMs: Date.now() - startedAt });
    }
  }

  async function work(request, accepts, context, ...rest) {
    const { changeAccount } = context;
    const needs = { model: request.model, video: request.action === 'video' };
    const several = studioAccounts(home).length > 1;
    const left = [];
    let { accountId } = context;
    for (;;) {
      // Found out while this one was queued.
      const known = several && changeAccount && closedTo(home, accountId, needs);
      try {
        if (known) throw new StudioError(known.code, 'notStarted', undefined, accountId, `${accountId} ${known.words}。`);
        const result = await attempt(request, accepts, { ...context, accountId }, ...rest);
        noteSuccess(home, accountId, needs);
        return several ? { ...result, accountId, ...(left.length && { switchedFrom: left }) } : result;
      } catch (error) {
        if (!(error instanceof StudioError)) throw error;
        const limit = error.code === 'STUDIO_QUOTA_EXHAUSTED';
        const closed = isClosed(error, needs.video);
        if (!known) {
          if (limit) noteQuota(home, accountId, error.detail);
          else if (closed && error.code === 'MODEL_UNAVAILABLE') noteModel(home, accountId, needs.model, error.detail, notInPlan.test(error.detail));
          else if (closed) noteVideo(home, accountId, error.detail);
        }
        const gone = [...left.map(item => item.accountId), accountId];
        const next = several && changeAccount && (closed || isLimit(error))
          ? accounts(needs.video ? videoTool : '', needs).filter(id => !gone.includes(id)) : [];
        if (next.length) {
          left.push({ accountId, code: error.code });
          accountId = await changeAccount(next);
          continue;
        }
        if (!left.length || ['VERIFICATION_REQUIRED', 'PERMISSION_DENIED'].includes(error.code)) throw error;
        throw Object.assign(new StudioError(error.code, error.remoteState, error.detail, accountId,
          `这是账号 ${accountId} 的结果，之前因 ${left.map(item => `${item.accountId} ${item.code}`).join('、')} 换过号。`), error.partial && { partial: true });
      }
    }
  }

  const common = { pool: 'aistudio', unavailable, bind };
  const tools = [{
    ...common,
    name: 'aistudio.generate',
    group: '对话调研',
    description: '用订阅在 AI Studio 网页的每日额度生成文字，可选模型和思考档位，可附本机文件、可要求按 JSON schema 回答；和 Gemini Apps 的额度分开算，每次都是新对话。',
    inputSchema: generateSchema,
    async execute({ prompt, model, thinking, webSearch, systemInstruction, temperature, files, outputSchema }, context) {
      const result = await work({ action: 'generate', prompt, model, ...(thinking && { thinking }),
        ...(webSearch !== undefined && { webSearch }),
        ...(systemInstruction && { systemInstruction }), ...(temperature !== undefined && { temperature }), ...(files && { files: files.map(file => resolve(file)) }),
        ...(outputSchema && { schema: JSON.stringify(outputSchema) }) },
      isAnswer, context, 'aistudio', files ? longBudgetMs : budgetMs);
      return outputSchema ? { ...result, data: parseData(result.text) ?? null } : result;
    },
  }, createVideoTool(home, { common, work, requestId, accountId, StudioError }), {
    ...common,
    name: 'aistudio.speech',
    group: '创作',
    description: '用订阅在 AI Studio 网页的每日额度把文字读成 WAV 音频，单人或两人对话，可选声音和风格。',
    inputSchema: speechSchema,
    execute(input, context) {
      const { blocks, voices, names } = speechBlocks(input);
      return withStage(home, async stage => {
        const { file, ...result } = await work({ action: 'speech', model: input.model, blocks, voices, stagingDir: stage },
          isSpeech, context, 'aistudio-speech', longBudgetMs);
        const failed = () => new StudioError('DOWNLOAD_FAILED', 'completed');
        const bytes = stagedBytes(stage, file, maxMediaBytes);
        if (!bytes) throw failed();
        repairRate(bytes);
        let path;
        try { path = context.writeArtifact('speech.wav', bytes); } catch { throw failed(); }
        // Paid for and saved: a header that cannot be read costs only the length.
        let durationMs = null;
        try { ({ durationMs } = inspectMedia(bytes, 'audio')); } catch { /* Left unknown. */ }
        return { ...result, voices: result.voices.map((voice, index) => names[index] ? { speaker: names[index], voice } : { voice }),
          format: 'wav', durationMs,
          // One call makes at most 16,384 tokens of sound, 25 a second; what does not fit is left out without a word.
          ...(durationMs >= 640_000 && { maybeCutOff: true }),
          artifacts: [{ path, filename: 'speech.wav', mimeType: 'audio/wav', sizeBytes: bytes.length }] };
      });
    },
  }, createMusicTool(home, { common, work, budgetMs: longBudgetMs, StudioError }),
  createTranscribeTool(home, { common, work, requestId, accountId, StudioError }),
  createImageTool(home, { common, work, StudioError, requestId, accountId, budgetMs: longBudgetMs })];
  return tools.map(tool => ({
    ...tool,
    poolAccounts: () => gate.report(logins.report(studioStatus(home, id => Boolean(gemini.dedicated(id))))),
    accounts: input => accounts(tool.name, input),
    // The account the task belongs to, so that it queues with everything else done with it.
    bind(input) {
      tool.bind(input);
      const [id] = accounts(tool.name, input);
      if (!id) throw nobody({ model: input.model, video: tool.name === videoTool });
      return id;
    },
  }));
}
