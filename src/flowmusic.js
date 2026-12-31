import { loginMessage, loginTracker, loginTime } from './login-status.js';
// The Flow Music pool: songs made on the subscription's Flow Music credits (www.flowmusic.app).
// Nothing here opens a page: the part that talks to Flow Music is direct/flowmusic.py, over plain
// HTTP. The dedicated browser is only read once, to pick up the sign-in. See docs/flowmusic.md.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { balanceOf, byCredits, flowMusicAccounts, flowMusicStatus, noteBalance } from './flowmusic-accounts.js';
import { environmentKeys, recordTiming } from './gemini/direct.js';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { inspectMedia, maxMediaBytes } from './gemini/features/media-bytes.js';
import { refusal } from './refusals.js';
import { installer, venvPython } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = join(root, 'direct', 'flowmusic.py');
const outputLimit = 2 * 1024 * 1024;
// The worker waits at most 7 minutes for a song and reports what it knows then; this only ends a
// process that hangs. Reading the sign-in from the browser can take another minute before that.
const budgetMs = 10 * 60_000;
const quotaBudgetMs = 90_000;
// A balance read this recently is taken as current, so that a listing does not read it again.
const quotaFreshMs = 20_000;
// What one song costs, measured on both accounts on 2026-12-26. Also checked live before sending.
export const songCredits = 5;

const filled = value => value.trim().length > 0;
// The site's own two models, by the name its requests carry.
export const models = { 'lyria-4': 'Lyria 4', 'lyria-3.5': 'Lyria 3.5' };
const formats = { wav: 'audio/wav', m4a: 'audio/mp4' };
// Splitting always gives these four; the site offers no choice of which to make. A stem exists
// only as M4A — the `.wav` its clip record points at answers 404 (measured 2026-12-26).
export const stemTypes = ['vocals', 'drums', 'bass', 'other'];
const stemFormat = 'm4a';

const common = {
  accountId: z.string().min(1).optional(),
  requestId: z.string().min(1).max(128).refine(filled, '不能为空白').describe('全局唯一，只有重试同一请求时沿用'),
};
// Only a whole song has a choice of format. A stem has none, so `stems` does not take this field.
const saveAs = z.enum(Object.keys(formats))
  .describe('存成哪种：wav 是 Flow Music 保存的无损原件（默认），m4a 小得多');
const operations = {
  create: {
    prompt: z.string().min(1).max(5000).refine(filled, '不能为空白')
      .describe('要什么样的音乐：风格、乐器、情绪、速度、语言。时长也写在这里，Flow Music 没有时长选项，写了不保证'),
    lyrics: z.string().min(1).max(5000).refine(filled, '不能为空白').optional()
      .describe('歌词。随提示词交给 Flow Music 的制作人，通常照用，但不保证逐字；和 instrumental 不能同时填'),
    instrumental: z.boolean().optional().describe('纯音乐，不要人声'),
    title: z.string().min(1).max(120).refine(filled, '不能为空白').optional().describe('想要的歌名，不保证照用'),
    model: z.enum(Object.keys(models)).default('lyria-4').describe('Flow Music 页面上的两个模型'),
    waitSeconds: z.number().int().min(60).max(900).optional().describe('最多等多久，默认 420 秒'),
    format: saveAs.default('wav'),
    ...common,
  },
  remix: {
    clipId: z.string().min(1).max(100).refine(filled, '不能为空白').describe('该账号自己的原曲编号'),
    prompt: z.string().min(1).max(5000).refine(filled, '不能为空白').describe('希望怎样改编整首歌'),
    model: z.literal('lyria-4').default('lyria-4'),
    waitSeconds: z.number().int().min(60).max(900).optional().describe('最多等多久，默认 420 秒'),
    format: saveAs.default('wav'),
    ...common,
    accountId: z.string().min(1).refine(filled, '不能为空白').describe('原曲所属账号'),
  },
  get: {
    clipId: z.string().min(1).max(100).refine(filled, '不能为空白').optional().describe('歌曲编号，生成结果里的 clipId'),
    conversationId: z.string().min(1).max(100).refine(filled, '不能为空白').optional()
      .describe('对话编号，生成结果或错误信息里的 conversationId；取这条对话里生成出来的歌'),
    format: saveAs.default('wav'),
    ...common,
  },
  stems: {
    clipId: z.string().min(1).max(100).refine(filled, '不能为空白').optional()
      .describe('要拆的歌曲编号；这个账号看得到才行（自己的歌，或别人公开、未列出的歌）'),
    conversationId: z.string().min(1).max(100).refine(filled, '不能为空白').optional()
      .describe('上一次拆分结果或错误信息里的 conversationId；只取回那次拆好的音轨，不再拆一次'),
    tracks: z.array(z.enum(stemTypes)).min(1).max(stemTypes.length).optional()
      .describe('只要其中几条：vocals 人声、drums 鼓、bass 贝斯、other 其余乐器。不填就四条都取'),
    model: z.enum(Object.keys(models)).optional().describe('跟着请求一起发的模型名，不影响拆出来的音轨'),
    waitSeconds: z.number().int().min(60).max(900).optional().describe('最多等多久，默认 420 秒'),
    ...common,
  },
};
const addSeconds = z.number().int().min(1).max(164).describe('从曲尾延长几秒，模型会调整过渡和实际长度');
const startSeconds = z.number().int().min(0).describe('局部替换起点，整数秒');
const endSeconds = z.number().int().min(2).describe('局部替换终点，整数秒，至少比起点晚 2 秒');
const edit = { ...operations.remix, prompt: z.string().min(1).max(5000).refine(filled, '请输入编辑要求') };
operations.extend = { ...edit, addSeconds };
operations.replace = { ...edit, startSeconds, endSeconds };
const songSchema = z.strictObject({
  operation: z.enum(Object.keys(operations)).optional()
    .describe('create（默认）生成一首；get 只按编号取回已经生成好的，不发送、不扣积分；'
      + 'stems 把一首已有的歌拆成人声、鼓、贝斯和其余乐器四条音轨，不扣积分；remix 用原曲编号和改编要求生成新版本，需指定原曲账号。extend 延长曲尾，replace 局部替换，也要指定原曲账号'),
  ...common,
  addSeconds: addSeconds.optional(),
  startSeconds: startSeconds.optional(),
  endSeconds: endSeconds.optional(),
  // No default on the field: `stems` has no format, and a default would put one in its input.
  // The transform at the bottom fills it in for the other operations instead, so that leaving it out
  // and writing `wav` stay the same request, the way they were before splitting existed.
  format: saveAs.optional(),
  prompt: operations.create.prompt.optional().describe('生成、改编、延长或替换要求'),
  lyrics: operations.create.lyrics,
  instrumental: operations.create.instrumental,
  title: operations.create.title,
  // Without the default here: `get` takes no model, and a default would put one in its input.
  model: z.enum(Object.keys(models)).optional(),
  waitSeconds: operations.create.waitSeconds,
  clipId: operations.get.clipId.describe('歌曲编号，改编、延长、替换时填该账号自己的原曲编号'),
  conversationId: operations.get.conversationId,
  tracks: operations.stems.tracks,
}).superRefine((value, ctx) => {
  const { operation = 'create', ...input } = value;
  const result = z.strictObject(operations[operation]).safeParse(input);
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue(issue);
  if (operation === 'replace' && input.endSeconds - input.startSeconds < 2) {
    ctx.addIssue({ code: 'custom', path: ['endSeconds'], message: '替换区间不足 2 秒，请调整起止时间' });
  }
  if (operation === 'create' && input.instrumental === true && input.lyrics !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['lyrics'], message: '纯音乐不能同时给歌词' });
  }
  if ((operation === 'get' || operation === 'stems')
      && (input.clipId === undefined) === (input.conversationId === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['clipId'], message: '和 conversationId 必须且只能填一个' });
  }
  if (operation === 'stems' && input.tracks && new Set(input.tracks).size !== input.tracks.length) {
    ctx.addIssue({ code: 'custom', path: ['tracks'], message: '不能重复' });
  }
}).transform(value => ((value.operation ?? 'create') === 'stems' || value.format !== undefined
  ? value : { ...value, format: 'wav' }));
// A new song and a remix both cost credits. A split costs nothing.
const spends = input => ['create', 'remix', 'extend', 'replace'].includes(input.operation ?? 'create');

const reasons = {
  UNCONFIRMED_EDIT: '未能核实音乐编辑结果。',
  REMIX_UNAVAILABLE: '此账号或原曲无法改编。',
  LOGIN_REQUIRED: '',
  ACCOUNT_BUSY: '该账号正在登录或续期。',
  BINDING_CHANGED: 'Flow Music 账号核验失败。请运行登录命令并选择与 Google 相同的账号。',
  BROWSER_UNAVAILABLE: '专用浏览器没能打开（只有重新读取登录时才需要它）。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  INVALID_PROXY: '代理地址无效，请检查 GAM_PROXY。',
  INVALID_REQUEST: '请求内容无效。',
  INVALID_HOME: '数据目录无效。',
  NOT_INSTALLED: '缺少 Python 环境，请在项目目录运行 ' + installer + '。',
  CREDITS_EXHAUSTED: 'Flow Music 的积分不够，没有发送。',
  GENERATION_FAILED: 'Flow Music 说这次没有做出歌曲。',
  NO_SONG: 'Flow Music 回了话，但没有生成歌曲。',
  NOT_READY: '这首歌还在生成。',
  SPLIT_FAILED: 'Flow Music 说这次没有拆开。',
  SPLIT_TIMEOUT: '拆分已发出，到时限还没有拆完。',
  NO_STEMS: 'Flow Music 没有拆出要的音轨。',
  CLIP_NOT_FOUND: '没有找到这首歌。',
  DOWNLOAD_FAILED: '歌曲已经生成，但音频没有下载下来。',
  RATE_LIMITED: 'Flow Music 暂时限流了。',
  READ_FAILED: '没能从 Flow Music 读到内容，可以稍后再试。',
  API_CHANGED: 'Flow Music 的接口和预期不一样，可能改版了。',
  REPLY_TIMEOUT: '已发出，到时限还没有生成完。',
  WORKER_TIMEOUT: '请求进程中断或超时。',
  WORKER_ERROR: '请求进程出错。',
};
const states = {
  notStarted: '没有发送，不耗积分。',
  completed: '已经发送过一次，服务不会自动重发。',
  submitted: '请求已发出，尚未取到结果，请勿重发。',
  unknown: '可能已经发送并扣了积分，结果没有拿到。服务不会自动重发；'
    + '用 operation=get（拆音轨用 operation=stems）加上错误里的编号取回。',
};

export class FlowMusicError extends Error {
  constructor(code, remoteState, detail, account) {
    // A code nobody listed is passed on as it is, rather than hidden behind a general one.
    const known = typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? code : 'WORKER_ERROR';
    if (known === 'LOGIN_REQUIRED') detail = undefined;
    const words = typeof detail === 'string' && detail.trim() ? `${detail.trim().slice(0, 400)} ` : '';
    super(known === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED: ' + loginMessage(account) + states[remoteState]
      : `${known}: ${Object.hasOwn(reasons, known) ? reasons[known] + ' ' : ''}${words}${states[remoteState]}`);
    this.code = known;
    this.detail = detail;
    this.remoteState = remoteState;
    if (remoteState === 'submitted') this.unsettled = true;
    this.statusCode = remoteState === 'unknown' || this.unsettled ? 409 : 503;
  }
}

// What is actually sent to Flow Music's producer. The site has no form for any of this: a song is
// asked for in words, so the caller's words go first and the rest is added as plain instructions.
export function songPrompt({ prompt, lyrics, instrumental, title }) {
  const lines = [prompt.trim()];
  if (title) lines.push(`Title: ${title.trim()}`);
  if (instrumental) lines.push('Instrumental only: no vocals and no lyrics.');
  if (lyrics) lines.push(`Use these lyrics:\n${lyrics.trim()}`);
  lines.push('Generate one song now. Do not ask clarifying questions and do not offer options.');
  return lines.join('\n\n');
}

const isFile = file => Boolean(file) && typeof file.name === 'string' && Number.isInteger(file.sizeBytes)
  && typeof file.sha256 === 'string';
const isSong = result => typeof result?.clipId === 'string' && filled(result.clipId)
  && Object.hasOwn(formats, result.format) && isFile(result.file);
const isQuota = result => typeof result?.credits === 'number' && Number.isFinite(result.credits);
const isStems = result => typeof result?.conversationId === 'string' && filled(result.conversationId)
  && Array.isArray(result.stems) && result.stems.length > 0
  && result.stems.every(stem => stemTypes.includes(stem?.stemType)
    && typeof stem.clipId === 'string' && filled(stem.clipId) && isFile(stem.file));

function parseReply(line, accepts) {
  const reply = JSON.parse(line);
  if (reply.ok === true && accepts(reply.result)) return reply;
  if (reply.ok === false && Object.hasOwn(states, reply.error?.remoteState)) return reply;
  throw new Error();
}

// One request, one process, speaking the same protocol as the other pools' workers.
function spawnWorker(home, request, accepts, signal, spawnProcess, onSubmitted) {
  return new Promise((resolveResult, reject) => {
    let submitted = false;
    const fail = (code, state = submitted ? 'unknown' : 'notStarted', detail) =>
      reject(new FlowMusicError(code, state, detail, request.accountId));
    const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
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
      if (submitted) return;
      const text = Buffer.concat(chunks).toString('utf8');
      // Only once the whole line is there, and whatever spacing the worker used.
      if (!text.includes('\n')) return;
      let event;
      try { event = JSON.parse(text.slice(0, text.indexOf('\n'))); } catch { return; }
      if (event?.event !== 'submitted') return;
      submitted = true;
      // A note that cannot be saved only costs reading the song back by hand later.
      try { onSubmitted?.(event); } catch { /* The line is still the sending mark. */ }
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
      if (remoteState === 'submitted' && (!submitted || code !== 'ACCOUNT_BUSY')) return fail('WORKER_ERROR');
      // Once it has left, nobody may say it never did: that would allow sending it again.
      fail(code, submitted && remoteState === 'notStarted' ? 'unknown' : remoteState, message);
    });
    child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
  });
}

export function createFlowMusicTools(home, gemini, { spawnProcess = spawn, timeoutMs } = {}) {
  const logins = loginTracker(home);
  const runWorker = (home, request, ...rest) =>
    logins.track(request.accountId, spawnWorker(home, request, ...rest), request.action !== 'quota');
  function unavailable() {
    const ids = flowMusicAccounts(home);
    if (!ids.length) return 'Flow Music 未开通：运行 node src/accounts-cli.js flowmusic-on <账号别名...>';
    if (!ids.some(id => gemini.dedicated(id))) return `Flow Music 指定的账号 ${ids.join('、')} 不存在、已停用或不是直连账号`;
  }

  const usable = () => flowMusicAccounts(home).filter(id => gemini.dedicated(id));
  // A reading older than this is not trusted to refuse a request on its own.
  const recent = id => {
    const at = Date.parse(balanceOf(home, id)?.at);
    return at >= loginTime(home, id) && Date.now() - at < 10 * 60_000;
  };

  // One account: the one with the most credits left by the last reading. The worker reads the
  // balance again before it sends, so a stale number never costs anything.
  function choose(input) {
    const ids = usable();
    if (input.accountId !== undefined) return input.accountId;
    const ordered = byCredits(home, ids);
    const enough = ordered.filter(id => !recent(id) || balanceOf(home, id).credits >= songCredits);
    return (spends(input) ? enough : ordered)[0] ?? ordered[0];
  }

  // Refused before anything is queued.
  function bind(input) {
    const reason = unavailable();
    if (reason) throw refusal(404, reason);
    const ids = flowMusicAccounts(home);
    if (input.accountId !== undefined && !ids.includes(input.accountId)) {
      throw refusal(404, `Flow Music 只开通了账号 ${ids.join('、')}`);
    }
    if (input.accountId !== undefined && !gemini.dedicated(input.accountId)) {
      throw refusal(404, `Flow Music 指定的账号 ${input.accountId} 不存在、已停用或不是直连账号`);
    }
    const chosen = choose(input);
    if (spends(input) && input.accountId === undefined
        && usable().every(id => recent(id) && balanceOf(home, id).credits < songCredits)) {
      throw new FlowMusicError('CREDITS_EXHAUSTED', 'notStarted',
        `${usable().map(id => `${id} 还剩 ${balanceOf(home, id).credits} 个积分`).join('；')}，一首要 ${songCredits} 个。`);
    }
    return chosen;
  }

  // Flow Music never waits for the Google account, so two songs can be under way on one account.
  // The worker reads the balance and sends in the same breath, and two of them reading the same
  // credits would both believe there is room for one more. Only that stretch is taken one at a
  // time — from the worker starting to it saying the prompt has gone — so the long wait for the
  // song, which is where almost all of the time goes, stays free.
  const sending = new Map();

  async function oneSendAtATime(accountId, run) {
    const before = sending.get(accountId);
    let release;
    const mine = new Promise(resolve => { release = resolve; });
    sending.set(accountId, before ? before.then(() => mine, () => mine) : mine);
    if (before) await before.catch(() => {});
    try {
      return await run(release);
    } finally {
      release();
      if (sending.get(accountId) === mine) sending.delete(accountId);
    }
  }

  async function attempt(request, accepts, { signal, accountId, assertEnabled, onProgress }, action, budget) {
    const startedAt = Date.now();
    let started = false;
    assertEnabled?.();
    // It may have waited: the pool can be off or on other accounts by now.
    if (!gemini.dedicated(accountId) || !flowMusicAccounts(home).includes(accountId)) {
      throw Object.assign(new Error('Flow Music 已关闭或换了账号，没有发送。'), { statusCode: 409 });
    }
    const spend = spends({ operation: request.action });
    const work = sent => {
      started = true;
      return runWorker(home, { accountId, ...request }, accepts,
        AbortSignal.any([AbortSignal.timeout(timeoutMs ?? budget), ...(signal ? [signal] : [])]),
        spawnProcess,
        // Kept with the task: should this process end now, the song can still be read back.
        event => {
          sent?.();
          onProgress?.({ submittedAt: new Date().toISOString(), sentTo: accountId,
            ...(typeof event.conversationId === 'string' && { conversationId: event.conversationId }) });
        });
    };
    try {
      return await (spend ? oneSendAtATime(accountId, work) : work());
    } finally {
      if (started) recordTiming(home, { at: new Date(startedAt).toISOString(), accountId, action,
        totalMs: Date.now() - startedAt });
    }
  }

  // Writes down what the worker read, so that the next choice of account and the listing have a
  // real number rather than a guess.
  function remember(accountId, result) {
    if (typeof result?.creditsLeft === 'number') {
      noteBalance(home, accountId, { credits: result.creditsLeft, tier: result.tier,
        lastRefills: result.lastRefills });
    }
  }

  const song = (result, accountId, path, bytes, durationMs) => ({
    clipId: result.clipId,
    ...(result.conversationId && { conversationId: result.conversationId }),
    ...(result.sourceClipId && { sourceClipId: result.sourceClipId,
      tokensBefore: result.tokensBefore, tokensLeft: result.tokensLeft,
      ...(typeof result.tokensSpent === 'number' && { tokensSpent: result.tokensSpent }) }),
    ...(result.edit && { edit: result.edit }),
    title: result.title ?? null,
    durationSeconds: result.durationSeconds ?? null,
    ...(durationMs !== undefined && { durationMs }),
    format: result.format,
    ...(result.model && { model: result.model }),
    ...(result.lyrics && { lyrics: result.lyrics }),
    ...(result.soundPrompt && { soundPrompt: result.soundPrompt }),
    ...(result.description && { description: result.description }),
    ...(result.createdAt && { createdAt: result.createdAt }),
    ...(result.alternates?.length && { alternates: result.alternates }),
    ...(typeof result.creditsSpent === 'number' && { creditsSpent: result.creditsSpent }),
    // Flow Music takes the credits off a little after the song is there; false means it had not
    // yet when the worker gave up waiting, so what it cost is not in this number.
    ...(result.creditsSettled === false && { creditsSettled: false }),
    ...(typeof result.creditsBefore === 'number' && { creditsBefore: result.creditsBefore }),
    ...(typeof result.creditsLeft === 'number' && { creditsLeft: result.creditsLeft }),
    accountId,
    artifacts: [{ path, filename: `song.${result.format}`, mimeType: formats[result.format],
      sizeBytes: bytes.length }],
  });

  async function deliver(request, context, action) {
    const { accountId } = context;
    return withStage(home, async stage => {
      const result = await attempt({ ...request, stagingDir: stage }, isSong, context, action, budgetMs);
      remember(accountId, result);
      const bytes = stagedBytes(stage, result.file, maxMediaBytes);
      if (!bytes) {
        throw new FlowMusicError('DOWNLOAD_FAILED', 'completed',
          `歌曲编号 ${result.clipId}，用 operation=get 再取一次。`);
      }
      let path;
      try { path = context.writeArtifact(`song.${result.format}`, bytes); }
      catch { throw new FlowMusicError('DOWNLOAD_FAILED', 'completed', `歌曲编号 ${result.clipId}。`); }
      // Paid for and saved: a file whose header cannot be read costs only the length.
      let durationMs;
      try { ({ durationMs } = inspectMedia(bytes, 'audio')); } catch { /* Left out. */ }
      return song(result, accountId, path, bytes, durationMs);
    });
  }

  async function deliverStems(request, context, action) {
    const { accountId } = context;
    return withStage(home, async stage => {
      const result = await attempt({ ...request, stagingDir: stage }, isStems, context, action, budgetMs);
      remember(accountId, result);
      const again = `用 operation=stems 加 conversationId ${result.conversationId} 再取一次。`;
      const tracks = result.stems.map(stem => {
        const bytes = stagedBytes(stage, stem.file, maxMediaBytes);
        if (!bytes) throw new FlowMusicError('DOWNLOAD_FAILED', 'completed', again);
        const filename = `stem-${stem.stemType}.${stemFormat}`;
        let path;
        try { path = context.writeArtifact(filename, bytes); }
        catch { throw new FlowMusicError('DOWNLOAD_FAILED', 'completed', again); }
        // No durationMs here: an M4A header is not one of the two this service can read, and the
        // length Flow Music gives for each stem is the song's own.
        return { stemType: stem.stemType, clipId: stem.clipId, title: stem.title ?? null,
          durationSeconds: stem.durationSeconds ?? null,
          artifact: { path, filename, mimeType: formats[stemFormat], sizeBytes: bytes.length } };
      });
      return {
        ...(result.sourceClipId && { sourceClipId: result.sourceClipId }),
        ...(result.sourceTitle && { sourceTitle: result.sourceTitle }),
        ...(typeof result.sourceDurationSeconds === 'number'
          && { sourceDurationSeconds: result.sourceDurationSeconds }),
        conversationId: result.conversationId,
        format: stemFormat,
        stems: tracks.map(({ artifact, ...rest }) => rest),
        ...(typeof result.creditsSpent === 'number' && { creditsSpent: result.creditsSpent }),
        ...(typeof result.creditsBefore === 'number' && { creditsBefore: result.creditsBefore }),
        ...(typeof result.creditsLeft === 'number' && { creditsLeft: result.creditsLeft }),
        accountId,
        artifacts: tracks.map(one => one.artifact),
      };
    });
  }

  // Reads every account's balance from Flow Music and gives the listing back. Only for the
  // read-only allowance query, which spends nothing. Reading nothing at all is reported, so the
  // answer can say the figures are from the last time rather than from now.
  async function poolQuota(signal, only, noBrowser) {
    const ids = usable().filter(id => !only || id === only);
    const tried = await Promise.allSettled(ids.map(async accountId => {
      const saved = balanceOf(home, accountId);
      if (!noBrowser && saved && Date.parse(saved.at) >= loginTime(home, accountId) && Date.now() - Date.parse(saved.at) < quotaFreshMs) return;
      const result = await runWorker(home, { accountId, action: 'quota', ...(noBrowser && { noBrowser }) }, isQuota,
        AbortSignal.any([AbortSignal.timeout(quotaBudgetMs), ...(signal ? [signal] : [])]),
        spawnProcess);
      noteBalance(home, accountId, result);
    }));
    if (ids.length && tried.every(one => one.status === 'rejected')) throw tried[0].reason;
    return logins.report(flowMusicStatus(home, id => Boolean(gemini.dedicated(id))));
  }

  return [{
    name: 'flowmusic.song',
    pool: 'flowmusic',
    group: '创作',
    description: '用订阅在 Flow Music（flowmusic.app）的音乐积分生成一首歌或纯音乐，存成无损 WAV（也可要 M4A）；'
      + '和 gemini.music、aistudio.music 的额度分开算，一首 5 个积分。'
      + 'operation 不填就是生成；get 按歌曲编号只读取回已经生成好的，不发送、不扣积分；'
      + 'stems 把一首已有的歌拆成人声、鼓、贝斯和其余乐器四条音轨（M4A），不扣积分；'
      + 'remix 用 accountId、clipId、prompt 改编该账号自己的整首歌，生成新版本，实测 5 积分。'
      + 'extend 延长曲尾，replace 替换局部，按整数秒指定，均需原曲账号，实测各一次 5 积分，实际区间看 edit。',
    operations: Object.keys(operations),
    viewOf: operation => ({ shape: operations[operation] }),
    inputSchema: songSchema,
    unavailable,
    bind,
    // Flow Music is its own service with its own allowance: it never waits for the Google account.
    concurrent: () => true,
    poolAccounts: () => logins.report(flowMusicStatus(home, id => Boolean(gemini.dedicated(id)))),
    poolQuota,
    execute(input, context) {
      if (input.operation === 'stems') {
        return deliverStems({ action: 'stems',
          ...(input.tracks && { tracks: input.tracks }),
          ...(input.clipId
            ? { clipId: input.clipId, model: models[input.model ?? 'lyria-4'],
              ...(input.waitSeconds && { waitSeconds: input.waitSeconds }) }
            : { conversationId: input.conversationId }) },
        context, input.clipId ? 'flowmusic-stems' : 'flowmusic-stems-get');
      }
      if (input.operation === 'get') {
        return deliver({ action: 'get', format: input.format ?? 'wav',
          ...(input.clipId ? { clipId: input.clipId } : { conversationId: input.conversationId }) },
        context, 'flowmusic-get');
      }
      if (['extend', 'replace'].includes(input.operation)) {
        const { operation, clipId, addSeconds, startSeconds, endSeconds, waitSeconds } = input;
        return deliver({ action: operation, clipId, format: input.format ?? 'wav',
          prompt: songPrompt({ prompt: (operation === 'extend'
            ? `Extend the attached song by ${addSeconds} seconds from the end. `
            : `Replace only seconds ${startSeconds} to ${endSeconds} of the attached song. `) + input.prompt.trim() }),
          model: models['lyria-4'],
          ...(operation === 'extend' ? { addSeconds } : { startSeconds, endSeconds }),
          ...(waitSeconds && { waitSeconds }) }, context, 'flowmusic-' + operation);
      }
      if (input.operation === 'remix') {
        // The same closing line a new song gets: without it the producer may answer a loose
        // request with a question instead of music, and then nothing comes of the turn.
        return deliver({ action: 'remix', clipId: input.clipId, format: input.format ?? 'wav',
          prompt: songPrompt({ prompt: input.prompt }), model: models['lyria-4'],
          ...(input.waitSeconds && { waitSeconds: input.waitSeconds }) }, context, 'flowmusic-remix');
      }
      return deliver({ action: 'create', format: input.format ?? 'wav',
        prompt: songPrompt(input), model: models[input.model ?? 'lyria-4'],
        ...(input.waitSeconds && { waitSeconds: input.waitSeconds }) }, context, 'flowmusic');
    },
  }];
}
