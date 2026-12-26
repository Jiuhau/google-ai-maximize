// Node side of direct podcast, scheduled tasks and agent. Guards, at most one send,
// and free read-back for everything that finishes later. Contract: docs/direct-tasks.md.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chatId } from '../browser/session.js';
import { createReceipt } from '../browser/receipt.js';
import { directIdentity } from '../access/accounts.js';
import { stagedBytes, withStage } from '../direct/media.js';
import { longrunOperations, longrunReads } from './registry.js';
import { scheduleRequest, scheduleResult, scheduleView } from './schedule.js';
import { toolLimitReached } from '../direct/limits.js';
import { tasksNotConnected } from './tasks-link.js';

const maxAudio = 100 * 1024 * 1024;
const text = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');

export function createLongrun(home, { run, probe, authorize, begin, DirectError, running, uncertain,
  settleDelayMs = 5000, settleAttempts = 8 }) {

  function podcast(reply, stage, writeArtifact, state) {
    const write = (filename, bytes, mimeType) =>
      ({ path: writeArtifact(filename, bytes), filename, mimeType, sizeBytes: bytes.length });
    const invalid = () => new DirectError('INVALID_RESPONSE', state);
    const { externalId, externalConversationId, turnId, notice } = reply;
    if (![externalId, externalConversationId, turnId].every(chatId)) throw invalid();
    const base = { externalId, externalConversationId, turnId, sourceResearch: true,
      ...(text(notice) && { notice: notice.slice(0, 2000) }) };
    if (reply.state !== 'done') {
      if (!['generating', 'failed'].includes(reply.state)) throw invalid();
      return { ...base, podcastState: reply.state };
    }
    const [file] = Array.isArray(reply.files) && reply.files.length === 1 ? reply.files : [];
    const bytes = /^audio-overview\.(mp3|m4a|wav|ogg)$/.test(file?.name) && /^audio\/[a-z0-9.+-]+$/.test(reply.mimeType)
      && stagedBytes(stage, file, maxAudio);
    if (!bytes) throw invalid();
    const mimeType = { 'audio/mp3': 'audio/mpeg', 'audio/x-wav': 'audio/wav' }[reply.mimeType] ?? reply.mimeType;
    return { ...base, podcastState: 'completed', durationMs: reply.durationMs,
      artifacts: [write(file.name.replace('.', `-${randomUUID().slice(0, 8)}.`), bytes, mimeType)] };
  }

  function agent(reply, state) {
    const invalid = () => new DirectError('INVALID_RESPONSE', state);
    const id = reply.externalConversationId;
    if (!chatId(id) || (reply.turnId !== undefined && !chatId(reply.turnId))) throw invalid();
    const base = { externalId: id, externalConversationId: id, externalRunId: id,
      ...(text(reply.notice) && { notice: reply.notice.slice(0, 2000) }),
      ...(reply.steps?.length && { steps: reply.steps }) };
    switch (reply.state) {
      case 'running': case 'failed': case 'cancelled': return { ...base, agentState: reply.state };
      case 'completed': return { ...base, agentState: 'completed', summary: reply.summary };
      case 'needsConfirmation': {
        // Reported, never confirmed: there is no confirm operation on this transport.
        const action = reply.turnId ?? 'pending';
        return { ...base, agentState: 'waitingForConfirmation',
          notice: (reply.cancelled ? '任务停在待确认步骤，已默认取消（任务对话已删除），没有执行任何操作。\n'
            : '任务停在待确认步骤，服务不会确认；取消未成功，请到网页删除该任务。\n') + (reply.notice ?? ''),
          pendingAction: { actionId: action, versionId: action, confirmationRequestId: 'never-issued',
            cancelled: reply.cancelled === true } };
      }
      default: throw invalid();
    }
  }

  function agentRequest(input) {
    return { operation: input.operation, requestId: input.requestId,
      prompt: input.goal + (input.constraints ? '\n\n要求：' + input.constraints : '') };
  }

  // The same request again, only to recognise it and to read its outcome.
  function recall(name, input, writeArtifact) {
    if (name === 'gemini.agent') {
      return { action: 'agent', request: agentRequest(input), parse: reply => agent(reply, 'completed') };
    }
    if (name === 'gemini.podcast') {
      return { action: 'podcast', request: { operation: input.operation, requestId: input.requestId },
        parse: (reply, stage) => podcast(reply, stage, writeArtifact, 'completed') };
    }
    const request = input.operation === 'create' ? { operation: 'create', requestId: input.requestId }
      : input.operation === 'update' && !input.changes.timing
        ? { operation: 'update', requestId: input.requestId, externalId: input.externalId, title: input.changes.title, prompt: input.changes.prompt }
        : scheduleRequest(input, undefined, { past: true });
    return request && { action: 'schedule', request, parse(reply) {
      if (reply.state === 'mistimed') {
        throw Object.assign(new DirectError('NO_DELIVERABLE', 'completed'), {
          explanation: '提醒已经建出来了，但时间或时区和要求的不一样，服务没有改动它。请用 list 查看后改时间或删除，不要重发。' });
      }
      return scheduleResult(reply, DirectError, 'completed', input);
    } };
  }

  async function execute(account, name, input,
    { signal, taskId, beforeSend, writeArtifact, opened, exclusive, shared } = {}) {
    const id = account.id;
    const op = input?.operation;
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !longrunOperations[name]?.includes(op) || !account.verified?.[name]?.includes(op)
        || (input.accountId !== undefined && input.accountId !== id) || Object.hasOwn(input, 'confirmed')) {
      throw new DirectError('INVALID_REQUEST');
    }
    const action = name.slice('gemini.'.length);
    const envelope = { action, accountId: id, expectedIdentity: account.identity };
    const call = (fields, guard, stage, opens) => run({ ...envelope, ...(stage && { stagingDir: stage }),
      input: fields }, signal, guard, opens);

    if (longrunReads[name].includes(op)) {
      if (running.has(id) && !shared) throw new DirectError('ACCOUNT_BUSY');
      if (shared) envelope.shared = true;
      if (name === 'gemini.schedule') {
        const reply = await call({ operation: 'read', ...(op === 'get' && { externalId: input.externalId }) });
        if (op === 'get') return scheduleResult(reply, DirectError, 'notStarted');
        if (!Array.isArray(reply.schedules)) throw new DirectError('INVALID_RESPONSE');
        return { schedules: reply.schedules.map(row => scheduleView(row, DirectError, 'notStarted'))
          .filter(row => (!input.state || row.state === input.state) && (!input.kind || row.kind === input.kind))
          .slice(0, input.limit ?? Infinity) };
      }
      if (!chatId(input.externalConversationId)) throw new DirectError('INVALID_REQUEST');
      const fields = { operation: 'read', externalConversationId: input.externalConversationId,
        ...(name === 'gemini.podcast' && { externalId: input.externalId }) };
      const result = name === 'gemini.agent' ? agent(await call(fields), 'notStarted')
        : await withStage(home, async stage => podcast(await call(fields, undefined, stage), stage, writeArtifact, 'notStarted'));
      if (!shared) uncertain.delete(id);
      return result;
    }

    // One generation or one remote change.
    if (!text(input.requestId) || !text(taskId) || typeof beforeSend !== 'function') {
      throw new DirectError('INVALID_REQUEST');
    }
    let fields;
    if (name === 'gemini.schedule') {
      fields = scheduleRequest(input);
    } else if (name === 'gemini.podcast') {
      // Only the report of this account's own research can be turned into audio.
      if (chatId(input.externalConversationId) && !input.inputRefs?.length && !input.sourceRefs?.length
          && input.prompt === undefined && input.language === undefined && input.style === undefined
          && input.durationSeconds === undefined && (input.model ?? 'Auto') === 'Auto') {
        fields = { operation: op, requestId: input.requestId, externalConversationId: input.externalConversationId };
      }
    } else if (text(input.goal) && !input.inputRefs?.length && !input.sourceRefs?.length
        && !input.allowedDomains?.length && (input.model ?? 'Auto') === 'Auto'
        && Buffer.byteLength(input.goal + (input.constraints ?? '')) <= 32000) {
      fields = agentRequest(input);
    }
    if (!fields) throw new DirectError('INVALID_REQUEST');
    // A podcast is one more turn of its research conversation, and changing a scheduled task is
    // over in seconds: both keep the account.
    const turn = begin(id, name === 'gemini.agent' || op === 'create' ? { opened, exclusive } : {});
    try {
      const report = await probe(account, { signal });
      authorize(report, 'Auto', op, name);
      const receipt = createReceipt(home, taskId);
      const guard = () => {
        authorize(report, 'Auto', op, name);
        const allowed = beforeSend();
        if (allowed?.then) Promise.resolve(allowed).catch(() => {});
        if (allowed === false || allowed?.then) throw new DirectError('NOT_AUTHORIZED');
        try { receipt.begin(fields.externalConversationId, 'Auto'); }
        catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
      };
      const bind = conversation => {
        if (!chatId(conversation)) return;
        try { receipt.bind(conversation); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
      };

      if (name === 'gemini.podcast') {
        const result = await withStage(home, async stage => podcast(await call(fields, guard, stage), stage, writeArtifact, 'completed'));
        bind(result.externalConversationId);
        return result;
      }
      if (name === 'gemini.agent') {
        const result = agent(await call(fields, guard, undefined, turn.opens(bind)), 'unknown');
        bind(result.externalConversationId);
        return result;
      }
      if (input.operation === 'update' && !input.changes.timing) {
        // The edit request always carries the timing; keep whatever the task has now,
        // a one-off instant or a repeat rule. The worker reports the task's own state
        // beside the state of the read itself.
        const reply = await call({ operation: 'read', externalId: input.externalId });
        const current = scheduleView({ ...reply, state: reply.taskState }, DirectError, 'notStarted');
        if (!current.timing) throw new DirectError('INVALID_REQUEST');
        // Keeping the time it already has means writing it back even when it has gone by.
        fields = scheduleRequest(input, current.timing, { past: true });
        if (!fields) throw new DirectError('INVALID_REQUEST');
      }
      let reply = await call(fields, guard, undefined, op === 'create' ? turn.opens(bind) : undefined);
      if (op !== 'create') return scheduleResult(reply, DirectError, 'completed', input);
      const conversation = reply.externalConversationId;
      bind(conversation);
      // Only the send sees Gemini's words; the read-backs after it do not repeat them.
      const said = reply.notice;
      // Creation often never replies. The scheduled list is what tells.
      for (let attempt = 1; reply.state === 'pending' && attempt <= settleAttempts; attempt++) {
        // Gemini's reply usually means the task is already listed, so the first look is immediate.
        if (attempt > 1 || !said) await delay(settleDelayMs, null, { signal });
        try {
          reply = await turn.step(() => call({ operation: 'finish', requestId: input.requestId, final: attempt === settleAttempts }));
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }
      if (reply.state === 'pending') throw new DirectError('WORKER_TIMEOUT', 'unknown');
      if (reply.state !== 'done') {
        const notice = reply.notice ?? said;
        throw new DirectError(tasksNotConnected(notice) ? 'TASKS_NOT_CONNECTED'
          : toolLimitReached(notice) ? 'TOOL_LIMIT' : 'NO_DELIVERABLE', 'completed');
      }
      return scheduleResult(reply, DirectError, 'completed', input);
    } catch (error) {
      turn.failed(error);
      throw error;
    } finally {
      turn.end();
    }
  }

  return { execute, recall };
}
