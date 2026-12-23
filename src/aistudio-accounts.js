// Which accounts the AI Studio pool may use, in order, and what turned out to be closed to each of
// them: a model, videos, or everything until its daily allowance is back. See docs/aistudio.md.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const settingsFile = home => join(home, 'aistudio.json');
const notesFile = home => join(home, 'aistudio-notes.json');
// A model or videos may be opened to an account later on, so they are tried again after a while,
// and soon when the page gave no reason.
const day = 24 * 60 * 60_000;

export function replace(file, content) {
  const temporary = `${file}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(content) + '\n', { mode: 0o600, flag: 'wx' });
    // Windows refuses to replace a file that is being read at that moment.
    for (let attempt = 1; ; attempt++) {
      try { return renameSync(temporary, file); } catch (error) {
        if (attempt >= 50 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally { rmSync(temporary, { force: true }); }
}

// Kept apart from the operations accepted in accounts.json: those stand for a readable quota,
// which AI Studio does not offer.
export function studioAccounts(home) {
  try {
    const { accountId, accountIds } = JSON.parse(readFileSync(settingsFile(home), 'utf8'));
    return [...new Set(Array.isArray(accountIds) ? accountIds : [accountId])].filter(id => typeof id === 'string' && id);
  } catch { return []; }
}

export function setStudioAccounts(home, ids) {
  if (!ids.length) return rmSync(settingsFile(home), { force: true });
  // `accountId` alone is the form for one account, and what an older version of the service reads.
  replace(settingsFile(home), { accountId: ids[0], ...(ids.length > 1 && { accountIds: ids }) });
}

function readNotes(home) {
  try {
    const notes = JSON.parse(readFileSync(notesFile(home), 'utf8'));
    return notes && typeof notes === 'object' && !Array.isArray(notes) ? notes : {};
  } catch { return {}; }
}

// A note that cannot be saved costs one more look at the page, never the request it came from.
function writeNote(home, id, change) {
  try {
    const notes = readNotes(home);
    const note = { ...notes[id] };
    change(note);
    replace(notesFile(home), { ...notes, [id]: note });
  } catch { /* Found out again next time. */ }
}

const zoned = (time, zone) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(time);
  const part = type => Number(parts.find(item => item.type === type).value);
  return part('hour') * 60 + part('minute') + part('second') / 60;
};

// The next moment the clocks there show this time, in minutes since midnight.
function nextClock(now, minutes, zone) {
  const whole = 24 * 60;
  const wait = (minutes - zoned(now, zone) + whole) % whole || whole;
  const found = now + wait * 60_000;
  // Clocks were changed in between.
  const off = (zoned(found, zone) - minutes + whole + whole / 2) % whole - whole / 2;
  return Math.round((found - off * 60_000) / 1000) * 1000;
}

const pacific = 'America/Los_Angeles';
const unit = '(?:days?|d|天|hours?|hrs?|h|个?小时|minutes?|mins?|m|分钟?|seconds?|secs?|s|秒钟?)';
const span = `((?:\\d+\\s*${unit}(?![a-z])[\\s,]*(?:and\\s+)?)+)`;
const waits = [new RegExp(`\\b(?:in|after)\\s+${span}`, 'i'), new RegExp(`${span}(?:之|以)?后`, 'i')];
const lengths = [[/^(?:d|天)/i, 86_400_000], [/^(?:h|个?小时)/i, 3_600_000], [/^(?:m|分)/i, 60_000], [/^(?:s|秒)/i, 1000]];

// When the page says the allowance is back. Google resets it once a day, at midnight Pacific time.
export function resetTime(words, now = Date.now()) {
  const wait = waits.map(pattern => pattern.exec(words)?.[1]).find(Boolean);
  if (wait) {
    let total = 0;
    for (const [, count, name] of wait.matchAll(new RegExp(`(\\d+)\\s*(${unit})`, 'gi'))) {
      total += count * lengths.find(([pattern]) => pattern.test(name))[1];
    }
    if (total) return now + total;
  }
  const clock = /\b(?:at|until)\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b/i.exec(words);
  if (clock && clock[1] <= 12) {
    const minutes = (clock[1] % 12 + (/p/i.test(clock[3]) ? 12 : 0)) * 60 + Number(clock[2] ?? 0);
    return nextClock(now, minutes, /\bP[SD]?T\b|Pacific/.test(words) ? pacific : undefined);
  }
  return nextClock(now, 0, pacific);
}

export const localTime = time => new Date(time).toLocaleString('sv-SE');

const fresh = (note, now) => Date.parse(note?.until) > now;

// Why this account cannot do it now, going by the notes: what lasts comes before the allowance.
export function closedTo(home, id, { model, video }, now = Date.now()) {
  const note = readNotes(home)[id];
  if (video && fresh(note?.video, now)) {
    return { code: 'CONSENT_REQUIRED', words: '没有开启“保存到 Google Drive”，不能做视频' };
  }
  if (fresh(note?.models?.[model], now)) return { code: 'MODEL_UNAVAILABLE', words: `用不了 ${model}` };
  if (Date.parse(note?.quota?.until) > now) {
    return { code: 'STUDIO_QUOTA_EXHAUSTED', words: `额度用完，预计 ${localTime(note.quota.until)} 恢复` };
  }
}

export const noteQuota = (home, id, said = '', now = Date.now()) => writeNote(home, id, note => {
  note.quota = { at: new Date(now).toISOString(), until: new Date(resetTime(said, now)).toISOString(), said };
});
const closed = (days, said) => ({ at: new Date().toISOString(), until: new Date(Date.now() + days * day).toISOString(), said });
export const noteModel = (home, id, model, said = '', certain = true) => writeNote(home, id, note => {
  note.models = { ...note.models, [model]: closed(certain ? 7 : 1, said) };
});
export const noteVideo = (home, id, said = '') => writeNote(home, id, note => {
  note.video = closed(7, said);
});

// It just worked, whatever the notes said.
export function noteSuccess(home, id, { model, video }) {
  const note = readNotes(home)[id];
  if (!note || !(note.quota || note.models?.[model] || video && note.video)) return;
  writeNote(home, id, own => {
    delete own.quota;
    if (own.models) delete own.models[model];
    if (video) delete own.video;
  });
}

// Starts over with these accounts.
export function forgetNotes(home, ids) {
  const notes = readNotes(home);
  if (!ids.some(id => notes[id])) return;
  for (const id of ids) delete notes[id];
  replace(notesFile(home), notes);
}

// For people: every account in order, with what it cannot do at the moment.
export function studioStatus(home, enabled, now = Date.now()) {
  const notes = readNotes(home);
  return studioAccounts(home).map(id => {
    const { quota, models = {}, video } = notes[id] ?? {};
    const cannot = [...Object.entries(models), ['aistudio.video', video]].filter(([, note]) => fresh(note, now))
      .map(([what, { at, until, said }]) => ({ what, since: localTime(at), retryAfter: localTime(until), ...(said && { said }) }));
    return { id, enabled: enabled(id),
      ...(Date.parse(quota?.until) > now && { quotaExhausted: { until: localTime(quota.until), ...(quota.said && { said: quota.said }) } }),
      ...(cannot.length && { cannot }) };
  });
}
