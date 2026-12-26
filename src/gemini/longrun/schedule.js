// Time handling for Gemini's scheduled actions. Every request names an explicit IANA
// zone and wall-clock time, and what Google stored is compared as an instant.
import { isDeepStrictEqual } from 'node:util';
import { chatId } from '../browser/session.js';

const local = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::00(?:\.0+)?)?(?:Z|[+-]\d\d:\d\d)$/;

function wallClock(epoch, timeZone) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' })
    .formatToParts(new Date(epoch * 1000)).map(part => [part.type, part.value]));
}

// ISO text of an instant as seen in one zone, e.g. 2026-12-23T09:00:00+08:00.
export function zoned(epoch, timeZone) {
  const parts = wallClock(epoch, timeZone);
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00${offset}`;
}

// The instant a wall-clock time names in one zone. Resolved twice so a reading taken
// on the wrong side of a daylight-saving change still lands on the named clock time.
function epochOf(day, hour, minute, timeZone) {
  const noon = Date.parse(`${day}T12:00:00Z`) / 1000;
  const wanted = Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`) / 1000;
  const shift = reading => {
    const name = wallClock(reading, timeZone).timeZoneName;
    if (name === 'GMT') return 0;
    const sign = name[3] === '-' ? -1 : 1;
    const [hours, minutes] = name.slice(4).split(':').map(Number);
    return sign * (hours * 3600 + minutes * 60);
  };
  const first = wanted - shift(noon);
  const second = wanted - shift(first);
  return Number.isSafeInteger(second) ? second : undefined;
}

// What the worker needs for a repeat rule, in the web client's own vocabulary.
function repeatOf(timing) {
  if (!timing || timing.mode === 'once') return;
  const { mode, timeZone } = timing;
  const rule = { mode, timeZone };
  let hour = 0;
  if (mode === 'hourly') rule.minute = timing.minute;
  else {
    hour = Number(timing.localTime.slice(0, 2));
    rule.hour = hour;
    if (mode === 'weekly') rule.weekdays = [...timing.weekdays].sort((left, right) => left - right);
    if (mode === 'monthly' || mode === 'yearly') rule.dayOfMonth = timing.dayOfMonth;
    if (mode === 'yearly') rule.month = timing.month;
  }
  if (timing.endDate !== undefined) {
    // The web client ends a schedule at the last run's own clock time on that day.
    const end = mode === 'hourly'
      ? epochOf(timing.endDate, 23, timing.minute, timeZone)
      : epochOf(timing.endDate, hour, 0, timeZone);
    if (end === undefined) return;
    rule.endEpoch = end;
    // Carried only so the message that creates the task can name the day.
    rule.endDate = timing.endDate;
  }
  return rule;
}

// The published timing a stored repeat rule stands for.
function repeatTiming(rule) {
  const { mode, timeZone } = rule;
  const timing = { timeZone, mode };
  if (mode === 'hourly') timing.minute = rule.minute;
  else timing.localTime = String(rule.hour).padStart(2, '0') + ':00';
  if (mode === 'weekly') timing.weekdays = rule.weekdays;
  if (mode === 'monthly' || mode === 'yearly') timing.dayOfMonth = rule.dayOfMonth;
  if (mode === 'yearly') timing.month = rule.month;
  if (rule.endEpoch !== null && rule.endEpoch !== undefined) {
    const parts = wallClock(rule.endEpoch, timeZone);
    timing.endDate = `${parts.year}-${parts.month}-${parts.day}`;
  }
  return timing;
}

// One-off tasks keep the instant they always had; repeats carry a rule instead.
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
    if (input.kind !== 'chat' || input.sourceRefs?.length || input.allowedDomains?.length
        || input.constraints !== undefined) return;
    const timed = timingFields(input.timing, past);
    return timed && { operation, requestId, prompt: input.prompt, ...timed,
      ...(input.title && { title: input.title }) };
  }
  if (operation !== 'update') return bound;
  const { title, prompt, timing, sourceRefs, allowedDomains, constraints } = input.changes;
  if (sourceRefs || allowedDomains || constraints !== undefined) return;
  // Without a new time the worker values are resolved from the current task first.
  if (!timing && !currentTiming) return { ...bound, title, prompt };
  const timed = timingFields(timing ?? currentTiming, past);
  return timed && { ...bound, ...timed, ...(title && { title }), ...(prompt && { prompt }) };
}

// `when` for a one-off instant, `repeat` for a rule. Never both, never neither.
function timingFields(timing, past) {
  const rule = repeatOf(timing);
  if (rule) return { repeat: rule };
  const at = when(timing, past);
  return at && { when: at };
}

export function scheduleView(row, DirectError, state) {
  const invalid = () => new DirectError('INVALID_RESPONSE', state);
  const { externalId, externalConversationId, versionId, timeZone, epoch, repeat, repeatUnknown } = row ?? {};
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(externalId) || !/^[a-f0-9]{32}$/.test(versionId)
      || !['active', 'paused', 'deleted'].includes(row.state)) throw invalid();
  const base = { externalId, versionId, kind: 'chat', state: row.state,
    ...(repeatUnknown && { repeatUnknown: true }),
    ...(chatId(externalConversationId) && { externalConversationId }) };
  if (row.state === 'deleted') return { ...base, nextRunAt: null };
  let scheduledAt;
  try { scheduledAt = Number.isSafeInteger(epoch) ? zoned(epoch, timeZone) : undefined; } catch { throw invalid(); }
  let timing;
  if (repeat) {
    if (repeat.timeZone !== timeZone) throw invalid();
    try { timing = repeatTiming(repeat); } catch { throw invalid(); }
  } else if (scheduledAt && !repeatUnknown) timing = { timeZone, mode: 'once', runAt: scheduledAt };
  // A repeating task has no stored next run: Google keeps only the rule. A task whose rule the
  // worker could not read keeps no notation at all rather than passing for a one-off.
  if (row.state === 'active' && !timing && !repeatUnknown) throw invalid();
  return { ...base, title: row.title, prompt: row.prompt, timeZone, scheduledAt,
    ...(timing && { timing }),
    nextRunAt: row.state === 'active' && scheduledAt ? scheduledAt : null };
}

export function scheduleResult(reply, DirectError, state, input) {
  const invalid = () => new DirectError('INVALID_RESPONSE', state);
  if (reply?.state !== 'done') throw invalid();
  const view = scheduleView({ ...reply, state: reply.taskState }, DirectError, state);
  const repeating = reply.repeat !== undefined && reply.repeat !== null;
  // Listing and reading report when a one-off task runs, without claiming how it repeats.
  // A repeat rule is the whole truth about the task, so it is always reported.
  if (!input) {
    if (!repeating) delete view.timing;
    return view;
  }
  const requested = input.timing ?? input.changes?.timing;
  if (!requested) {
    if (!repeating) delete view.timing;
  } else if (view.state !== 'deleted') {
    // The worker verified what Google stored; echo the caller's own notation.
    if (view.timeZone !== requested.timeZone) throw invalid();
    if (requested.mode === 'once') {
      if (repeating || Date.parse(view.scheduledAt) !== Date.parse(requested.runAt)) throw invalid();
    } else if (!repeating || view.timing?.mode !== requested.mode) throw invalid();
    view.timing = isDeepStrictEqual(requested, view.timing) ? view.timing : structuredClone(requested);
  }
  return view;
}
