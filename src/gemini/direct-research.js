import { setTimeout as delay } from 'node:timers/promises';
import { chatId } from './browser/session.js';
import { createReceipt } from './browser/receipt.js';
import { validateSnapshot } from './features/research.js';

export const research = 'gemini.research';
export const researchOperations = Object.freeze(['run', 'followUp', 'status', 'get']);

export const researchPrompt = ({ topic, requirements }) => [topic, requirements].filter(Boolean).join('\n\n').trim();

// Turn a worker reply into the same shape as the browser research adapter. The
// conversation is the native research object here: Google exposes no separate task ID.
export function researchResult(value, invalid) {
  const id = value?.externalConversationId;
  if (!chatId(id) || (value.turnId !== undefined && !chatId(value.turnId))) throw invalid();
  const { researchState, turnId, notice } = value;
  const extra = {
    ...(turnId && { turnId }),
    ...(typeof notice === 'string' && notice.trim() && { notice: notice.slice(0, 2000) }),
  };
  if (researchState === 'unknown') return { externalId: id, externalConversationId: id, researchState, ...extra };
  // A finished report is still delivered when Google's citation list cannot be resolved.
  const grounded = value.sources?.length > 0 && value.citations?.length > 0;
  if (researchState === 'completed' && !grounded) {
    if (typeof value.reportText !== 'string' || !value.reportText.trim()) throw invalid();
    return { externalId: id, externalConversationId: id, researchState, ...extra,
      reportText: value.reportText, sources: [], citations: [], groundingUnavailable: true };
  }
  try {
    return { ...validateSnapshot({ ...value, state: researchState, externalId: id }, id, id), ...extra };
  } catch { throw invalid(); }
}

// Sends at most two messages, plan and confirmation, each from its own process. An
// interrupted step is only ever settled by reading the conversation it created.
export function createResearch(home, { run, probe, authorize, DirectError, diagnostic, settleDelayMs = 10000 }) {
  const invalid = state => () => new DirectError('INVALID_RESPONSE', state);

  async function read(account, externalConversationId, signal, shared) {
    return researchResult(await run({ action: 'research', accountId: account.id, expectedIdentity: account.identity,
      ...(shared && { shared }), input: { operation: 'read', externalConversationId } }, signal), invalid('notStarted'));
  }

  async function settle(account, id, signal, pendingState, turn) {
    let latest;
    for (let attempt = 0; attempt < 6; attempt++) {
      await delay(attempt ? settleDelayMs : Math.min(settleDelayMs, 3000), null, { signal });
      try { latest = await turn.step(() => read(account, id, signal)); } catch (error) {
        if (signal?.aborted) throw error;
        continue;
      }
      if (latest.researchState !== pendingState) return latest;
    }
    return latest;
  }

  async function start(account, input, report, model, { signal, taskId, beforeSend, beforeConfirm, checkpoint }, turn) {
    const receipt = createReceipt(home, taskId);
    const send = (fields, guard, bind) => run({ action: 'research', accountId: account.id,
      expectedIdentity: account.identity, taskId, input: { requestId: input.requestId, ...fields } }, signal, guard,
    turn.opens(bind));
    const allow = callback => {
      const allowed = callback();
      if (allowed?.then) Promise.resolve(allowed).catch(() => {});
      if (allowed === false || allowed?.then) throw new DirectError('NOT_AUTHORIZED');
    };
    const prompt = researchPrompt(input);
    const sent = await send({ operation: 'plan', prompt, model }, () => {
      authorize(report, model, 'run');
      allow(beforeSend);
      try { receipt.begin(undefined, model); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
    }, conversation => receipt.bind(conversation));
    let plan = researchResult(sent, invalid('unknown'));
    const id = plan.externalConversationId;
    try { receipt.bind(id); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
    // The conversation must be findable again before anything else can go wrong.
    checkpoint?.(plan);
    if (plan.researchState === 'planning') {
      plan = await settle(account, id, signal, 'planning', turn) ?? plan;
      if (plan.researchState === 'planning') throw new DirectError('WORKER_TIMEOUT', 'unknown');
      checkpoint?.(plan);
    }
    if (plan.researchState !== 'awaitingConfirmation') return plan;

    // Other work may have used the account while the plan was being written: wait for a turn again.
    try {
      return await turn.step(() => confirm(account, input, model, plan, { signal, beforeConfirm, allow, send, turn }), true);
    } catch (error) {
      if (signal?.aborted || error?.remoteState === 'unknown') throw error;
      return { ...plan, notice: '计划已生成，调研未开始。' + (diagnostic(error) ?? '') };
    }
  }

  async function confirm(account, input, model, plan, { signal, beforeConfirm, allow, send, turn }) {
    const id = plan.externalConversationId;
    let confirmed;
    try {
      // Planning outlives the first quota sample, so the second message needs its own.
      const latest = await probe(account, { signal, fresh: true });
      confirmed = researchResult(await send({ operation: 'confirm', externalConversationId: id,
        expectedTurnId: plan.turnId }, () => {
        authorize(latest, model, 'run');
        allow(() => beforeConfirm(latest));
      }), invalid('unknown'));
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.remoteState !== 'unknown') {
        return { ...plan, notice: '计划已生成，调研未开始。' + (diagnostic(error) ?? '') };
      }
      confirmed = { researchState: 'unknown' };
    }
    if (confirmed.researchState === 'unknown') {
      confirmed = await settle(account, id, signal, 'unknown', turn);
      if (!confirmed || confirmed.researchState === 'unknown') throw new DirectError('WORKER_TIMEOUT', 'unknown');
    }
    const { planId, planText, versionId } = plan;
    return { planId, planText, versionId, ...confirmed };
  }

  return { read, start };
}
