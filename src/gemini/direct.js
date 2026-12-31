import { loginMessage, loginTime } from '../login-status.js';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserError, chatId } from './browser/session.js';
import { createReceipt } from './browser/receipt.js';
import { directAlias, directIdentity, directOperations } from './access/accounts.js';
import { createResearch, research, researchOperations, researchPrompt, researchResult } from './direct-research.js';
import { createMedia, withStage } from './direct/media.js';
import { createTurns } from './direct/turn.js';
import { directFeatures, featureOperations } from './direct/registry.js';
import { analyze, analysisPrompt, analysisResult, bundleResult, search, searchFailure, searchPrompt, searchResult } from './direct-find.js';
import { bundle, bundlePrompt } from './attachments.js';
import { published } from './attachment-types.js';
import { decodeAsset } from './features/analyze.js';
// Podcast, scheduled tasks and agent live in longrun/.
import { createLongrun } from './longrun/index.js';
import { longrunOperations } from './longrun/registry.js';
import { venvPython } from '../platform.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const worker = join(root, 'direct', 'worker.py');
const chat = 'gemini.chat';
const operations = ['new', 'continue'];
const removalStates = ['deleted', 'changed', 'unreadable', 'stillPresent', 'unconfirmed'];
const limit = 8 * 1024 * 1024;
// A cached quota snapshot (15 s at most) must outlive the gap to its pre-send recheck: staging
// input files, local records and starting the worker. That is usually under a second; 5 s leaves
// room for a loaded machine and still reuses a snapshot for the first 10 s of its life.
const reuseMarginMs = 5000;
export const environmentKeys = /^(systemroot|windir|path|temp|tmp|userprofile|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|comspec|pathext|gam_proxy|https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i;
const workerCodes = new Map([
  ['BINDING_CHANGED', 'IDENTITY_MISMATCH'], ['QUOTA_UNAVAILABLE', 'QUOTA_UNKNOWN'],
  ['PENDING', 'DUPLICATE_SUBMISSION'], ['DUPLICATE', 'DUPLICATE_SUBMISSION'],
  ['SDK_VERSION', 'NOT_INSTALLED'], ['UNCERTAIN', 'WORKER_ERROR'],
  ['SDK_TIMEOUT', 'WORKER_TIMEOUT'], ['LOGIN_TIMEOUT', 'WORKER_TIMEOUT'],
]);
const messages = {
  LOGIN_REQUIRED: loginMessage(),
  ACCOUNT_BUSY: '专用账号正在使用，请关闭专用浏览器窗口后重试。',
  BROWSER_UNAVAILABLE: '专用浏览器无法完成只读检查。',
  INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
  IDENTITY_MISMATCH: 'Direct Gemini account identity mismatch.',
  QUOTA_EXHAUSTED: 'Direct Gemini quota exhausted.',
  QUOTA_UNKNOWN: 'Direct Gemini quota unavailable.',
  PAID_FALLBACK_UNKNOWN: 'Direct Gemini paid fallback unverified.',
  PAID_FALLBACK_ENABLED: 'Direct Gemini paid fallback enabled.',
  MODEL_UNAVAILABLE: 'Direct Gemini model unavailable.',
  NOT_INSTALLED: 'Direct Gemini worker or Python dependency not installed.',
  UPLOAD_FAILED: 'Direct Gemini file upload failed. Nothing was submitted.',
  REPLY_LOST: 'Direct Gemini reply was cut off; outcome unknown. Do not resend.',
  INVALID_REQUEST: 'Invalid direct Gemini request.',
  INVALID_FILE: 'Only one TXT (64 KiB), PDF or PNG (4 MiB) local file is supported.',
  TURN_MISMATCH: 'Direct Gemini conversation turn changed.',
  RATE_LIMITED: 'Direct Gemini rate limited.',
  DOWNLOAD_FAILED: 'Direct Gemini generated the result, but fetching the files failed; quota was used.',
  UNUSABLE_REPLY: 'Direct Gemini replied but the result is unusable; quota was used.',
  WORKER_ERROR: 'Direct Gemini worker failed.',
  WORKER_TIMEOUT: 'Direct Gemini worker interrupted or timed out.',
  INVALID_RESPONSE: 'Invalid direct Gemini worker response.',
  NOT_AUTHORIZED: 'Direct Gemini authorization unavailable.',
  DUPLICATE_SUBMISSION: 'Direct Gemini submission needs reconciliation.',
  NO_DELIVERABLE: 'Gemini replied without the requested file.',
  REFUSED: 'Gemini declined the request; nothing was delivered.',
  CAPACITY_BUSY: 'Google is at capacity; nothing was delivered.',
  INCOMPLETE_DELIVERABLE: 'Gemini delivered an incomplete file; quota was used.',
  SEARCH_UNANSWERED: 'Gemini replied without searching or answering; quota may have been used.',
  TOOL_LIMIT: 'Gemini refused this tool: daily usage limit reached.',
  WRITE_REJECTED: 'Gemini did not apply the change.',
  TASKS_NOT_CONNECTED: 'Google Tasks is not connected to Gemini. No task was created.',
};

// One line per worker: how long each stage took, never what was asked or answered.
// `timing.jsonl` and one older file, at most about 1 MB each. Losing a line must not fail a task.
export function recordTiming(home, line) {
  try {
    const directory = join(resolve(home), 'logs');
    const file = join(directory, 'timing.jsonl');
    mkdirSync(directory, { recursive: true });
    if (statSync(file, { throwIfNoEntry: false })?.size > 1024 * 1024) renameSync(file, file + '.old');
    appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch { /* Diagnostics only. */ }
}

export class DirectError extends BrowserError {
  constructor(code, remoteState = 'notStarted', id) {
    const reported = code;
    code = workerCodes.get(code) ?? code;
    super(Object.hasOwn(messages, code) ? messages[code] : messages.WORKER_ERROR, remoteState === 'unknown' ? 409 : 503);
    if (code === 'LOGIN_REQUIRED') {
      this.accountId = id;
      this.message = loginMessage(id);
    }
    this.code = Object.hasOwn(messages, code) ? code : 'WORKER_ERROR';
    // What the worker said before mapping, so a generic failure can still be traced.
    if (reported !== this.code) this.reportedCode = reported;
    this.remoteState = remoteState;
    this.retryable = false;
  }
}

export function directDiagnostic(error) {
  if (error instanceof DirectError && error.code === 'LOGIN_REQUIRED') return loginMessage(error.accountId);
  return error instanceof DirectError && Object.hasOwn(messages, error.code) ? messages[error.code] : undefined;
}

function token(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);
}

function accountId(account) {
  const id = account?.id;
  if (account?.transport !== 'gemini-webapi' || !directAlias.safeParse(id).success) {
    throw new DirectError('INVALID_REQUEST');
  }
  return id;
}

function modelName(value) {
  return typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,127}$/u.test(value)
    && value.trim() === value;
}

function snapshot(value, account) {
  if (value?.authenticated !== true) throw new DirectError('LOGIN_REQUIRED', 'notStarted', account.id);
  if (!directIdentity.safeParse(value.identity).success || (account.identity && value.identity !== account.identity)) {
    throw new DirectError('IDENTITY_MISMATCH');
  }
  const { checkedAt, expiresAt, windows, paidFallbackDisabled, model, models } = value;
  if (!Number.isSafeInteger(checkedAt) || checkedAt > Date.now()
      || !Number.isSafeInteger(expiresAt) || !modelName(model)
      || ![true, false, null].includes(paidFallbackDisabled)
      || !Array.isArray(windows) || windows.length > 2
      || new Set(windows.map(w => w?.kind)).size !== windows.length
      || windows.some(w => !['5h', 'week'].includes(w?.kind)
        || !Number.isFinite(w.remainingPercent) || w.remainingPercent < 0 || w.remainingPercent > 100
        || (w.resetAt !== undefined && !Number.isFinite(Date.parse(w.resetAt))))
      || !Array.isArray(value.capabilities?.[chat])
      || (models !== undefined && (!Array.isArray(models) || !models.every(modelName)))) {
    throw new DirectError('INVALID_RESPONSE');
  }
  const deadline = Math.min(expiresAt, checkedAt + 15000,
    ...windows.filter(w => w.resetAt).map(w => Date.parse(w.resetAt)));
  if (deadline <= Date.now()) throw new DirectError('QUOTA_UNKNOWN');
  return {
    identity: value.identity, authenticated: true, model,
    ...(models && { models: [...new Set(models)] }),
    capabilities: {
      [chat]: operations.filter(op => value.capabilities[chat].includes(op)),
      ...Object.fromEntries(Object.entries({ [research]: researchOperations, [search]: directOperations[search],
        [analyze]: directOperations[analyze], ...featureOperations, ...longrunOperations })
        .filter(([name]) => Array.isArray(value.capabilities[name]))
        .map(([name, ops]) => [name, ops.filter(op => value.capabilities[name].includes(op))])),
    },
    windows: windows.map(({ kind, remainingPercent, resetAt }) => ({
      kind, remainingPercent, ...(resetAt !== undefined && { resetAt }),
    })),
    paidFallbackDisabled, checkedAt, expiresAt: deadline,
    // Scheduled runs are billed by the same account-wide credit switch.
    ...(Array.isArray(value.capabilities['gemini.schedule'])
      && { schedulePaidFallbackDisabled: paidFallbackDisabled === true }),
  };
}

function authorize(report, model, op, name = chat) {
  if (report.paidFallbackDisabled !== true) {
    throw new DirectError(report.paidFallbackDisabled === false ? 'PAID_FALLBACK_ENABLED' : 'PAID_FALLBACK_UNKNOWN');
  }
  if (report.windows.length !== 2 || report.expiresAt <= Date.now()) throw new DirectError('QUOTA_UNKNOWN');
  if (report.windows.some(w => w.remainingPercent <= 0)) throw new DirectError('QUOTA_EXHAUSTED');
  if (!report.capabilities[name]?.includes(op)) throw new DirectError('NOT_AUTHORIZED');
  if (model !== report.model && !report.models?.includes(model)) throw new DirectError('MODEL_UNAVAILABLE');
}

function answer(value, input) {
  if (typeof value?.text !== 'string' || !value.text.trim()
      || !chatId(value.externalConversationId) || !token(value.turnId)
      || value.model !== input.model
      || (input.externalConversationId !== undefined && (value.externalConversationId !== input.externalConversationId
        || value.turnId === input.expectedTurnId))) {
    throw new DirectError('INVALID_RESPONSE', 'unknown');
  }
  const actualModel = modelName(value.actualModel) ? value.actualModel : null;
  return {
    text: value.text, externalConversationId: value.externalConversationId, turnId: value.turnId,
    model: value.model,
    // A chosen model is reported beside what the reply showed; null when it showed nothing.
    ...(input.model !== 'Auto' ? { requestedModel: input.model, actualModel } : actualModel && { actualModel }),
  };
}

// spawnProcess is a trusted in-process test seam, never an account option.
export function createDirectProvider(home, { spawnProcess = spawn, timeoutMs, startupTimeoutMs = 10000, settleDelayMs } = {}) {
  const lifetime = new AbortController();
  const active = new Set();
  const runningAccounts = new Set();
  const uncertainAccounts = new Set();
  const observations = new Map();
  const begin = createTurns({ DirectError, running: runningAccounts, uncertain: uncertainAccounts, observations });
  const deepResearch = createResearch(home, { run, probe, DirectError, diagnostic: directDiagnostic, settleDelayMs,
    authorize: (report, model, op) => authorize(report, model, op, research) });
  const media = createMedia(home, { run, probe, DirectError, settleDelayMs, authorize, begin,
    running: runningAccounts, uncertain: uncertainAccounts });
  const longrun = createLongrun(home, { run, probe, DirectError, settleDelayMs, authorize, begin,
    running: runningAccounts, uncertain: uncertainAccounts });

  // With `opened`, the worker gives the account back as soon as Google names the conversation and
  // says so in a line of its own before the reply. See give_back in direct/vault.py.
  function run(request, callerSignal, beforeWrite, opened) {
    if (opened) request = { ...request, early: true };
    // Reading a research conversation submits nothing, like a probe.
    const submits = request.action !== 'probe' && !['read', 'release'].includes(request.input.operation);
    // Conversation turns wait up to 240 s for a silent reply, see direct/sdk_bridge.py.
    // A storybook draws every page in one reply, then downloads the illustrations.
    // The worker has its own, shorter limits and reports what it knows when one is reached. This
    // is the backstop that kills it, so it must leave room for them: 90 s to sign in and prepare
    // (60 s for a probe), up to 300 s of generation, then the downloads.
    const budget = timeoutMs ?? (request.action === 'probe' ? 75000 : request.input.operation === 'storybook' ? 600000
      : ['chat', 'search', 'analyze'].includes(request.action) && submits ? (request.input.files ? 600000 : 420000)
        : submits ? 480000 : 180000);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(budget),
      ...(callerSignal ? [callerSignal] : [])]);
    let sent = false;
    let stages;
    const startedAt = Date.now();
    const task = new Promise((resolveResult, reject) => {
      const state = () => submits && sent ? 'unknown' : 'notStarted';
      const fail = code => reject(new DirectError(code, state()));
      const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
      if (!isAbsolute(python) || (spawnProcess === spawn && (!existsSync(python) || !existsSync(worker)))) {
        fail('NOT_INSTALLED');
        return;
      }
      if (signal.aborted) { fail('WORKER_TIMEOUT'); return; }
      let child;
      try {
        child = spawnProcess(python, ['-I', worker], {
          cwd: root, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
          env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => environmentKeys.test(key))), GAM_HOME: resolve(home), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        });
      } catch { fail('NOT_INSTALLED'); return; }
      const chunks = [];
      let size = 0;
      let stopped;
      let authorizationError;
      function stop(code) {
        stopped ??= code;
        child.kill();
      }
      const startupTimer = setTimeout(() => stop('WORKER_TIMEOUT'), startupTimeoutMs);
      const abort = () => stop('WORKER_TIMEOUT');
      signal.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > limit) stop('INVALID_RESPONSE');
        else chunks.push(chunk);
        if (!opened || !chunk.includes(10)) return;
        const received = Buffer.concat(chunks);
        const end = received.indexOf(10) + 1;
        let event;
        try { event = JSON.parse(received.subarray(0, end).toString('utf8')); } catch { return; }
        if (event?.event !== 'opened') return;
        chunks.splice(0, chunks.length, received.subarray(end));
        const report = opened;
        opened = undefined;
        if (!chatId(event.externalConversationId) || stopped) return;
        try { report(event.externalConversationId); } catch { /* The account then stays taken until the reply is over. */ }
      });
      child.stdin.on('error', () => stop('WORKER_ERROR'));
      child.on('error', () => stop('NOT_INSTALLED'));
      child.once('spawn', () => {
        clearTimeout(startupTimer);
        if (signal.aborted || stopped) return abort();
        try {
          beforeWrite?.();
          sent = true;
          child.stdin.end(JSON.stringify(request) + '\n', 'utf8');
        } catch (error) {
          authorizationError = error instanceof DirectError ? error : new DirectError('NOT_AUTHORIZED');
          child.kill();
        }
      });
      child.once('close', code => {
        clearTimeout(startupTimer);
        signal.removeEventListener('abort', abort);
        if (authorizationError) return reject(authorizationError);
        if (stopped || signal.aborted || code !== 0) return fail(stopped ?? 'WORKER_ERROR');
        try {
          const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          if (!/^[^\r\n]+\r?\n$/.test(line)) throw new Error();
          const response = JSON.parse(line);
          stages = response.timing;
          if (response.ok === true && response.result && typeof response.result === 'object') {
            resolveResult(response.result);
          } else if (response.ok === false && response.error?.retryable === false
              && (['unknown', 'notStarted'].includes(response.error.remoteState)
                // A remote change that is read back and found not applied.
                || (response.error.code === 'WRITE_REJECTED' && response.error.remoteState === 'completed'))) {
            reject(new DirectError(response.error.code,
              submits ? response.error.remoteState : 'notStarted', request.accountId));
          } else throw new Error();
        } catch { fail('INVALID_RESPONSE'); }
      });
    });
    active.add(task);
    return task.finally(() => {
      active.delete(task);
      if (!sent) return;
      recordTiming(home, { at: new Date(startedAt).toISOString(), accountId: request.accountId, action: request.action,
        ...(request.input?.operation && { operation: request.input.operation }), totalMs: Date.now() - startedAt,
        stages: Object.fromEntries(Object.entries(stages ?? {}).filter(([, ms]) => Number.isSafeInteger(ms))) });
    });
  }

  // `shared` reads beside whatever the account is doing: the worker takes no lock and writes
  // nothing, and this process neither blocks on nor settles anything for it.
  async function probe(account, { signal, fresh = false, shared = false } = {}) {
    const id = accountId(account);
    if (lifetime.signal.aborted || signal?.aborted) throw new DirectError('WORKER_TIMEOUT');
    const cached = observations.get(id);
    if (!fresh && account.identity && cached?.identity === account.identity
        && cached.checkedAt >= loginTime(home, id) && cached.expiresAt - Date.now() >= reuseMarginMs) {
      return structuredClone(cached);
    }
    if (!shared) observations.delete(id);
    const startedAt = Date.now();
    const report = snapshot(await run({ action: 'probe', accountId: id, ...(shared && { shared }) }, signal), account);
    if (fresh && report.checkedAt < startedAt) throw new DirectError('QUOTA_UNKNOWN');
    if (account.identity && !shared && !runningAccounts.has(id)) observations.set(id, report);
    return structuredClone(report);
  }

  async function executeChat(account, name, input, { signal, taskId, beforeSend, observeBefore, opened, exclusive } = {}, verification = false) {
    const id = accountId(account);
    const expectedIdentity = account.identity;
    const op = input?.operation;
    const model = input?.model ?? 'Auto';
    if (!directIdentity.safeParse(expectedIdentity).success || name !== chat
        || !operations.includes(op) || (!verification && (account.enabled !== true
          || !Array.isArray(account.verified?.[chat]) || !account.verified[chat].includes(op)))
        || (input.accountId !== undefined && input.accountId !== id)
        || Object.hasOwn(input, 'confirmed') || input.title !== undefined || input.language !== undefined || typeof input.prompt !== 'string' || !input.prompt.trim()
        || (typeof input.requestId !== 'string' || !input.requestId.trim()) || !modelName(model) || (typeof taskId !== 'string' || !taskId.trim())
        || (op === 'continue' ? !chatId(input.externalConversationId) || !token(input.expectedTurnId)
          : input.externalConversationId !== undefined || input.expectedTurnId !== undefined)) {
      throw new DirectError('INVALID_REQUEST');
    }
    const fields = { operation: op, prompt: input.prompt, requestId: input.requestId, model,
      ...(op === 'continue' && { externalConversationId: input.externalConversationId, expectedTurnId: input.expectedTurnId }) };
    const { result } = await submit(account, { action: 'chat', name, op, fields },
      { signal, taskId, beforeSend, observeBefore, opened, exclusive }, verification);
    return result;
  }

  // One generation request: fresh evidence, a local receipt, then exactly one worker.
  async function submit(account, { action, name, op, fields, stagingDir }, { signal, taskId, beforeSend, observeBefore, opened, exclusive },
    verification = false) {
    const id = account.id;
    const expectedIdentity = account.identity;
    const { model } = fields;
    // A turn in an existing conversation keeps the account to its end: a second one sent there
    // meanwhile could not be told apart from it.
    const turn = begin(id, fields.externalConversationId === undefined && !verification ? { opened, exclusive } : {});
    try {
      const report = await probe(account, { signal, fresh: verification });
      observeBefore?.(report);
      observations.delete(id);
      if (report.identity !== expectedIdentity) throw new DirectError('IDENTITY_MISMATCH');
      authorize(report, model, op, name);
      const receipt = createReceipt(home, taskId);
      const value = await run({ action, accountId: id, expectedIdentity, taskId, input: fields,
        ...(stagingDir && { stagingDir }) }, signal, () => {
        if (account.identity !== expectedIdentity) throw new DirectError('IDENTITY_MISMATCH');
        authorize(report, model, op, name);
        if (typeof beforeSend !== 'function') throw new DirectError('NOT_AUTHORIZED');
        const allowed = beforeSend();
        if (allowed?.then) Promise.resolve(allowed).catch(() => {});
        if (allowed === false || allowed?.then) throw new DirectError('NOT_AUTHORIZED');
        try { receipt.begin(verification ? undefined : fields.externalConversationId, model); }
        catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
      }, turn.opens(conversation => receipt.bind(conversation)));
      const result = answer(value, fields);
      try { if (!verification) receipt.bind(result.externalConversationId); }
      catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
      return { result, value };
    } catch (error) {
      turn.failed(error);
      throw error;
    } finally {
      turn.end();
    }
  }

  function findFields(name, input, material) {
    const { operation, requestId, model = 'Auto', externalConversationId, expectedTurnId } = input;
    return { operation, requestId, model,
      ...(operation === 'followUp' && { externalConversationId, expectedTurnId }),
      prompt: name === search ? searchPrompt(input.query, input)
        : material.materials ? bundlePrompt(input.prompt, material.materials, input.language, input.outputFormat)
          : analysisPrompt(input.prompt, material, input.language, input.outputFormat) };
  }

  // The attached files of an analysis. One TXT, PDF or PNG within the old limits goes as it always
  // has; anything else is described as a bundle and handed over through a staging directory.
  async function attached(refs, readAsset) {
    const assets = [];
    for (const ref of refs) assets.push(await readAsset(ref));
    if (assets.length === 1) {
      try {
        const [asset] = assets;
        const material = decodeAsset(asset);
        return { material, file: { name: asset.filename, data: asset.bytes.toString('base64') },
          digest: createHash('sha256').update(asset.bytes).digest('hex') };
      } catch { /* Not one of the three: the wider rules decide. */ }
    }
    const material = bundle(assets);
    return { material, assets, digest: material.digest };
  }

  function findResult(name, input, result, value, material) {
    const failure = name === search && searchFailure(result, value);
    if (failure) {
      const error = new DirectError(failure, 'completed');
      error.reply = result.text.trim().slice(0, 200);
      throw error;
    }
    return name === search ? searchResult(result, value, input)
      : material.materials ? bundleResult(result, material.materials, input.inputRefs, input.expectedTurnId)
        : analysisResult(result, material, input.inputRefs[0], input.expectedTurnId);
  }

  // Search and file analysis are single chat turns with their own prompt and result shape.
  async function executeFind(account, name, input, options = {}) {
    const id = accountId(account);
    const op = input?.operation;
    const model = input?.model ?? 'Auto';
    const text = value => typeof value === 'string' && value.trim();
    const follow = op === 'followUp';
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !directOperations[name].includes(op) || !account.verified?.[name]?.includes(op)
        || (input.accountId !== undefined && input.accountId !== id) || Object.hasOwn(input, 'confirmed')
        || ![input.requestId, options.taskId, name === search ? input.query : input.prompt].every(text)
        || !modelName(model) || (input.language !== undefined && !text(input.language)) || input.sourceRefs?.length
        || (follow ? !chatId(input.externalConversationId) || !token(input.expectedTurnId)
          : input.externalConversationId !== undefined || input.expectedTurnId !== undefined)) {
      throw new DirectError('INVALID_REQUEST');
    }
    let material, file, staged;
    if (name === search) {
      // Google has no native filters: they are asked for in words and applied to the source list.
      if ((input.domains !== undefined && !(Array.isArray(input.domains) && input.domains.every(text)))
          || [input.dateFrom, input.dateTo].some(value => value !== undefined && !text(value))
          || (input.maxSources !== undefined && !(Number.isSafeInteger(input.maxSources) && input.maxSources > 0))) {
        throw new DirectError('INVALID_REQUEST');
      }
    } else {
      if (!(input.inputRefs?.length >= 1 && input.inputRefs.length <= published.maxFiles)
          || typeof options.readAsset !== 'function') throw new DirectError('INVALID_REQUEST');
      try { ({ material, file, assets: staged } = await attached(input.inputRefs, options.readAsset)); }
      catch { throw new DirectError('INVALID_FILE'); }
    }
    const request = { action: name === search ? 'search' : 'analyze', name, op,
      fields: { ...findFields(name, input, material), ...(file && { file }), ...(staged && { files: material.files }) } };
    const send = async more => {
      const { result, value } = await submit(account, { ...request, ...more }, options);
      return findResult(name, input, result, value, material);
    };
    if (!staged) return send();
    return withStage(home, stagingDir => {
      // One numbered folder each, so the file keeps its own name in the message.
      staged.forEach((asset, index) => {
        mkdirSync(join(stagingDir, String(index)));
        writeFileSync(join(stagingDir, String(index), asset.filename), asset.bytes, { flag: 'wx', mode: 0o600 });
      });
      return send({ stagingDir });
    });
  }

  async function executeResearch(account, name, input, options = {}) {
    const id = accountId(account);
    const op = input?.operation;
    const text = value => typeof value === 'string' && value.trim();
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !researchOperations.includes(op) || !account.verified?.[research]?.includes(op)
        || (input.accountId !== undefined && input.accountId !== id) || Object.hasOwn(input, 'confirmed')) {
      throw new DirectError('INVALID_REQUEST');
    }
    if (op !== 'run' && !chatId(input.externalConversationId)) throw new DirectError('INVALID_REQUEST');
    if (op === 'followUp') {
      // An ordinary turn in the research conversation, with chat's own guards.
      const { requestId, prompt, model, externalConversationId, expectedTurnId } = input;
      const { text: answerText, turnId } = await executeChat(
        { ...account, verified: { [chat]: ['continue'] } }, chat,
        { operation: 'continue', requestId, prompt, ...(model && { model }), externalConversationId, expectedTurnId }, options);
      return { externalId: externalConversationId, externalConversationId, researchState: 'completed', text: answerText, turnId };
    }
    if (op !== 'run') {
      const { shared } = options;
      if (runningAccounts.has(id) && !shared) throw new DirectError('ACCOUNT_BUSY');
      const result = await deepResearch.read(account, input.externalConversationId, options.signal, shared);
      // The worker settled its pending marker, so this process may submit again.
      if (!shared && !['planning', 'unknown'].includes(result.researchState)) uncertainAccounts.delete(id);
      return op === 'get' ? result
        : { externalId: result.externalId, externalConversationId: result.externalConversationId,
          researchState: result.researchState, ...(result.notice && { notice: result.notice }) };
    }
    const model = input.model ?? 'Auto';
    if (![input.topic, input.requestId, options.taskId].every(text) || (input.requirements !== undefined && !text(input.requirements))
        || Buffer.byteLength(input.topic + (input.requirements ?? '')) > 32000 || !modelName(model)
        || input.language !== undefined || input.inputRefs?.length || input.sourceRefs?.length
        || input.externalConversationId !== undefined
        || typeof options.beforeSend !== 'function' || typeof options.beforeConfirm !== 'function') {
      throw new DirectError('INVALID_REQUEST');
    }
    const turn = begin(id, options);
    try {
      const report = await probe(account, { signal: options.signal });
      authorize(report, model, op, research);
      return await deepResearch.start(account, input, report, model, options, turn);
    } catch (error) {
      turn.failed(error);
      throw error;
    } finally {
      turn.end();
    }
  }

  // The request a lost submission sent, to recognise it, and how to read its reply.
  async function recall(name, input, { writeArtifact, readAsset }) {
    if (Object.hasOwn(longrunOperations, name)) return longrun.recall(name, input, writeArtifact);
    if (Object.hasOwn(directFeatures, name)) return media.recall(directFeatures[name], input, writeArtifact);
    const { requestId, model = 'Auto' } = input;
    if (name === research && input.operation === 'run') {
      return { action: 'research', request: { operation: 'plan', requestId, model, prompt: researchPrompt(input) },
        parse: reply => researchResult(reply, () => new DirectError('INVALID_RESPONSE', 'completed')) };
    }
    if (name === search || name === analyze) {
      let material, fileDigest;
      if (name === analyze) ({ material, digest: fileDigest } = await attached(input.inputRefs, readAsset));
      const request = { ...findFields(name, input, material), ...(fileDigest && { fileDigest }) };
      return { action: name === search ? 'search' : 'analyze', request,
        parse: reply => findResult(name, input, answer(reply, request), reply, material) };
    }
    const request = { operation: 'chat', requestId, model, prompt: input.prompt,
      ...(input.externalConversationId && { externalConversationId: input.externalConversationId, expectedTurnId: input.expectedTurnId }) };
    return { action: 'chat', request, parse(reply) {
      const result = answer(reply, request);
      return name === research ? { externalId: result.externalConversationId, externalConversationId: result.externalConversationId,
        researchState: 'completed', text: result.text, turnId: result.turnId } : result;
    } };
  }

  // What became of a submission whose outcome is unknown. Reads only, never sends. `attemptedAt`
  // bounds the search; `conversation` is where it went, when that is known.
  async function reconcile(account, name, input, { signal, writeArtifact, readAsset, attemptedAt, conversation } = {}) {
    const id = accountId(account);
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !Number.isSafeInteger(attemptedAt)) throw new DirectError('INVALID_REQUEST');
    if (runningAccounts.has(id)) throw new DirectError('ACCOUNT_BUSY');
    const known = await recall(name, input, { writeArtifact, readAsset });
    if (!known) throw new DirectError('INVALID_REQUEST');
    const externalConversationId = conversation ?? input.externalConversationId;
    return withStage(home, async stage => {
      const value = await run({ action: 'reconcile', accountId: id, expectedIdentity: account.identity, stagingDir: stage,
        input: { operation: 'read', action: known.action, request: known.request, attemptedAt,
          ...(externalConversationId && name !== 'gemini.schedule' && { externalConversationId }) } }, signal);
      if (!['unsent', 'absent', 'unclear', 'running', 'done'].includes(value.outcome)) throw new DirectError('INVALID_RESPONSE');
      if (value.outcome !== 'done') return { outcome: value.outcome, complete: value.complete === true };
      uncertainAccounts.delete(id);
      observations.delete(id);
      if (!value.reply) throw new DirectError('NO_DELIVERABLE', 'completed');
      try { return { outcome: 'done', result: known.parse(value.reply, stage) }; } catch (error) {
        if (error?.remoteState === 'completed') throw error;
        throw new DirectError('INVALID_RESPONSE', 'completed'); // Google did finish it
      }
    });
  }

  // The outcome was established elsewhere. Clears this account's local marker, contacts nobody.
  async function release(account, requestId, { signal, confirmed = false } = {}) {
    const id = accountId(account);
    if (runningAccounts.has(id)) throw new DirectError('ACCOUNT_BUSY');
    const value = await run({ action: 'reconcile', accountId: id, expectedIdentity: account.identity,
      input: { operation: 'release', confirmed, request: { requestId } } }, signal);
    if (value.outcome !== 'released') throw new DirectError('INVALID_RESPONSE');
    uncertainAccounts.delete(id);
    observations.delete(id);
  }

  function execute(account, name, input, options) {
    if (Object.hasOwn(longrunOperations, name)) {
      accountId(account);
      return longrun.execute(account, name, input, options);
    }
    if (Object.hasOwn(directFeatures, name)) {
      accountId(account);
      return media.execute(account, directFeatures[name], input, options);
    }
    const handler = name === research ? executeResearch
      : name === search || name === analyze ? executeFind : executeChat;
    return handler(account, name, input, options);
  }

  // Local acceptance only: two fixed synthetic prompts, no verified flag or
  // general-purpose execution entry. The caller holds the local service lock.
  async function verifyTwoTurns(account, confirm, progress = () => {}) {
    const report = await probe(account);
    authorize(report, 'Auto', 'new');
    authorize(report, 'Auto', 'continue');
    const bound = { id: account.id, transport: 'gemini-webapi', identity: report.identity };
    const directory = join(home, 'direct', 'private');
    const binding = createHash('sha256').update(report.identity).digest('hex');
    const marker = join(directory, binding + '.verification.json');
    if (existsSync(marker)) throw new DirectError('DUPLICATE_SUBMISSION');
    if (typeof confirm !== 'function' || await confirm({
      windows: report.windows, paidFallbackDisabled: true,
    }) !== true) throw new DirectError('NOT_AUTHORIZED');
    const record = 'direct-' + randomUUID();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const options = { flag: 'wx', mode: 0o600, flush: true };
    writeFileSync(marker, JSON.stringify({ record, startedAt: new Date().toISOString() }), options);
    const number = String(randomInt(10000000, 100000000));
    const evidence = { record, model: 'Auto', status: 'started', rounds: [],
      bothResponsesMatched: false, independentDebitProven: false };
    const filename = join(directory, record + '.json');
    const save = () => {
      const temporary = filename + '.tmp';
      writeFileSync(temporary, JSON.stringify(evidence), { mode: 0o600, flush: true });
      renameSync(temporary, filename);
    };
    const project = ({ checkedAt, windows, paidFallbackDisabled }) =>
      ({ checkedAt: new Date(checkedAt).toISOString(), windows, paidFallbackDisabled });
    const send = async (input, suffix) => {
      const round = { operation: input.operation, responseMatched: null, quotaChange: 'unknown' };
      evidence.rounds.push(round);
      let result;
      let dispatchError;
      try {
        result = await executeChat(bound, chat,
          { ...input, accountId: bound.id, model: 'Auto', requestId: record + suffix },
          { taskId: record + suffix, beforeSend: () => true, observeBefore: sample => {
            round.before = project(sample);
            save();
            progress(structuredClone(round));
          } }, true);
      } catch (error) {
        if (error?.remoteState !== 'unknown') throw error;
        dispatchError = error;
      }
      if (result) round.responseMatched = result.text.trim() === number;
      save();
      let after;
      try { after = await probe(bound, { fresh: true }); }
      catch (error) { throw dispatchError ?? error; }
      round.after = project(after);
      round.changes = round.before.windows.map(before => {
        const next = after.windows.find(window => window.kind === before.kind);
        const reset = next && ((before.resetAt || next.resetAt)
          && Date.parse(before.resetAt) !== Date.parse(next.resetAt)
          || (before.resetAt && Date.parse(before.resetAt) <= after.checkedAt));
        return { kind: before.kind, change: dispatchError || !next || after.paidFallbackDisabled !== true ? 'unknown'
          : reset || next.remainingPercent > before.remainingPercent ? 'resetOrIncrease'
          : next.remainingPercent < before.remainingPercent ? 'decreaseObserved' : 'unchanged' };
      });
      round.quotaChange = round.changes.some(change => change.change === 'unknown') ? 'unknown' : 'observed';
      save();
      progress(structuredClone(round));
      if (dispatchError) throw dispatchError;
      if (after.windows.length !== 2) throw new DirectError('QUOTA_UNKNOWN');
      if (after.paidFallbackDisabled !== true) throw new DirectError(
        after.paidFallbackDisabled === false ? 'PAID_FALLBACK_ENABLED' : 'PAID_FALLBACK_UNKNOWN');
      if (!round.responseMatched) throw new DirectError('INVALID_RESPONSE');
      if (input.operation === 'new' && after.windows.some(window => window.remainingPercent <= 0)) {
        throw new DirectError('QUOTA_EXHAUSTED');
      }
      return result;
    };
    writeFileSync(filename, JSON.stringify(evidence), options);
    try {
      const first = await send({ operation: 'new', prompt: '请记住这串随机数字，并只回复数字：' + number }, '-1');
      await send({ operation: 'continue', prompt: '请只回复上一轮记住的数字。',
        externalConversationId: first.externalConversationId, expectedTurnId: first.turnId }, '-2');
      evidence.status = 'completed';
    } catch (error) {
      evidence.status = 'failed';
      evidence.failure = directDiagnostic(error) ?? 'Local verification stopped.';
      throw error;
    } finally {
      evidence.completedAt = new Date().toISOString();
      evidence.bothResponsesMatched = evidence.rounds.length === 2
        && evidence.rounds.every(round => round.responseMatched === true);
      save();
      progress(structuredClone(evidence));
    }
    return record;
  }

  // Deletes conversations the caller has already vetted against the service's records. The worker
  // still leaves alone any that hold turns the service did not produce, and reads each back.
  async function removeConversations(account, items, { signal } = {}) {
    const id = accountId(account);
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !Array.isArray(items) || !items.length || !items.every(item => chatId(item.id))) {
      throw new DirectError('INVALID_REQUEST');
    }
    if (runningAccounts.has(id)) throw new DirectError('ACCOUNT_BUSY');
    runningAccounts.add(id);
    try {
      const value = await run({ action: 'delete', accountId: id, expectedIdentity: account.identity,
        input: { operation: 'delete', conversations: items.map(item => ({ id: item.id,
          turnIds: [...item.turnIds ?? []], attempted: item.attempted === true })) } }, signal);
      const replies = value.conversations;
      if (!Array.isArray(replies) || replies.length !== items.length
          || replies.some((reply, index) => reply?.id !== items[index].id || !removalStates.includes(reply.status))) {
        throw new DirectError('INVALID_RESPONSE', 'unknown');
      }
      return replies.map(({ id, status }) => ({ id, status }));
    } finally {
      observations.delete(id);
      runningAccounts.delete(id);
    }
  }

  async function close() {
    lifetime.abort();
    observations.clear();
    await Promise.allSettled([...active]);
  }
  return { probe, execute, reconcile, release, removeConversations, verifyTwoTurns, close };
}
