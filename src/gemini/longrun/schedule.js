// Time handling for Gemini's scheduled actions. Every request names an explicit IANA
// zone and wall-clock time, and what Google stored is compared as an instant.
import { isDeepStrictEqual } from 'node:util';
import { chatId } from '../browser/session.js';

const local = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::00(?:\.0+)?)?(?:Z|[+-]\d\d:\d\d)$/;

// ISO text of an instant as seen in one zone, e.g. 2026-12-23T09:00:00+08:00.
export function zoned(epoch, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' })
    .formatToParts(new Date(epoch * 1000)).map(part => [part.type, part.value]));
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00${offset}`;
}

// Only one-off tasks: recurring encodings are unverified and therefore refused.
function when(timing, past) {
  const match = timing?.mode === 'once' && local.exec(timing.runAt);
  if (!match) return;
  const epoch = Date.parse(timing.runAt) / 1000;
  if (!Number.isSafeInteger(epoch) || (!past && epoch * 1000 <= Date.now() + 60_000)) return;
  const [, year, month, day, hour, minute] = match.map(Number);
  return { date: [year, month, day], time: [hour, minute], timeZone: timing.timeZone, epoch };
}

// Worker fields of a change, or undefined when the request cannot be honoured exactly.
// `past` also takes a time that has gone by, to recognise a request sent before it.
export function scheduleRequest(input, currentTiming, { past = false } = {}) {
  const { operation, requestId } = input;
  const bound = { operation, requestId, externalId: input.externalId, expectedVersionId: input.expectedVersionId };
  if (operation === 'create') {
    const at = when(input.timing, past);
    if (input.kind !== 'chat' || !at || input.sourceRefs?.length || input.allowedDomains?.length
        || input.constraints !== undefined) return;
    return { operation, requestId, prompt: input.prompt, when: at, ...(input.title && { title: input.title }) };
  }
  if (operation !== 'update') return bound;
  const { title, prompt, timing, sourceRefs, allowedDomains, constraints } = input.changes;
  if (sourceRefs || allowedDomains || constraints !== undefined) return;
  // Without a new time the worker values are resolved from the current task first.
  if (!timing && !currentTiming) return { ...bound, title, prompt };
  const at = when(timing ?? currentTiming, past);
  return at && { ...bound, when: at, ...(title && { title }), ...(prompt && { prompt }) };
}

export function scheduleView(row, DirectError, state) {
  const invalid = () => new DirectError('INVALID_RESPONSE', state);
  const { externalId, externalConversationId, versionId, timeZone, epoch } = row ?? {};
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(externalId) || !/^[a-f0-9]{32}$/.test(versionId)
      || !['active', 'paused', 'deleted'].includes(row.state)) throw invalid();
  const base = { externalId, versionId, kind: 'chat', state: row.state,
    ...(chatId(externalConversationId) && { externalConversationId }) };
  if (row.state === 'deleted') return { ...base, nextRunAt: null };
  let scheduledAt;
  try { scheduledAt = Number.isSafeInteger(epoch) ? zoned(epoch, timeZone) : undefined; } catch { throw invalid(); }
  if (row.state === 'active' && !scheduledAt) throw invalid();
  return { ...base, title: row.title, prompt: row.prompt, timeZone, scheduledAt,
    ...(scheduledAt && { timing: { timeZone, mode: 'once', runAt: scheduledAt } }),
    nextRunAt: row.state === 'active' ? scheduledAt : null };
}

export function scheduleResult(reply, DirectError, state, input) {
  const invalid = () => new DirectError('INVALID_RESPONSE', state);
  if (reply?.state !== 'done') throw invalid();
  const view = scheduleView({ ...reply, state: reply.taskState }, DirectError, state);
  // Listing and reading report when it runs, without claiming how it repeats.
  if (!input) {
    delete view.timing;
    return view;
  }
  const requested = input.timing ?? input.changes?.timing;
  if (!requested) delete view.timing;
  else if (view.state !== 'deleted') {
    // The worker verified the stored instant and zone; echo the caller's own notation.
    if (view.timeZone !== requested.timeZone || Date.parse(view.scheduledAt) !== Date.parse(requested.runAt)) throw invalid();
    view.timing = isDeepStrictEqual(requested, view.timing) ? view.timing : structuredClone(requested);
  }
  return view;
}
