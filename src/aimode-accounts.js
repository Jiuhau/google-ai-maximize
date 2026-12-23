// Which accounts the AI Mode pool may use, in order, which of them have used up their allowance,
// and whether the whole pool is resting after Google asked for a human check. See docs/aimode.md.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { localTime, replace, resetTime } from './aistudio-accounts.js';

// A first guess: how long Google keeps asking after "unusual traffic" has not been measured.
export const defaultPauseMinutes = 60;
// How long an account is left out when Google told of its limit beside part of an answer.
export const defaultRestMinutes = 60;

const settingsFile = home => join(home, 'aimode.json');
const notesFile = home => join(home, 'aimode-notes.json');

function readObject(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function aiModeAccounts(home) {
  const { accountIds } = readObject(settingsFile(home));
  return Array.isArray(accountIds) ? [...new Set(accountIds)].filter(id => typeof id === 'string' && id) : [];
}

export function pauseMinutes(home) {
  const { pauseMinutes: minutes } = readObject(settingsFile(home));
  return Number.isInteger(minutes) && minutes > 0 ? minutes : defaultPauseMinutes;
}

export function restMinutes(home) {
  const { restMinutes: minutes } = readObject(settingsFile(home));
  return Number.isInteger(minutes) && minutes > 0 ? minutes : defaultRestMinutes;
}

// The lengths of the pause and of the rest are the owner's choice, so they stay when the accounts change.
export function setAiModeAccounts(home, ids, minutes = readObject(settingsFile(home)).pauseMinutes,
  rest = readObject(settingsFile(home)).restMinutes) {
  const settings = { ...(ids.length && { accountIds: ids }), ...(minutes !== undefined && { pauseMinutes: minutes }),
    ...(rest !== undefined && { restMinutes: rest }) };
  if (!Object.keys(settings).length) return rmSync(settingsFile(home), { force: true });
  replace(settingsFile(home), settings);
}

// False when it could not be saved.
function writeNotes(home, change) {
  try {
    const notes = readObject(notesFile(home));
    change(notes);
    replace(notesFile(home), notes);
    return true;
  } catch { return false; }
}

// The human check stands between Google and the way out of this machine, which the accounts share:
// it rests the whole pool, not one of them.
export function pausedPool(home, now = Date.now()) {
  const { pause } = readObject(notesFile(home));
  return Date.parse(pause?.until) > now ? pause : undefined;
}

export function notePause(home, said = '', now = Date.now()) {
  const until = Math.max(now + pauseMinutes(home) * 60_000, Date.parse(pausedPool(home, now)?.until) || 0);
  const pause = { at: new Date(now).toISOString(), until: new Date(until).toISOString(), said };
  return { pause, saved: writeNotes(home, notes => { notes.pause = pause; }) };
}

// When this account's allowance is expected back, or nothing.
export function quotaUntil(home, id, now = Date.now()) {
  const until = readObject(notesFile(home)).accounts?.[id]?.until;
  return Date.parse(until) > now ? until : undefined;
}

// What AI Mode says when an allowance is used up is not known yet: its wording is read for a time,
// and without one it is taken to be back at midnight Pacific time, like Google's other daily limits.
export function noteQuota(home, id, said = '', now = Date.now()) {
  writeNotes(home, notes => {
    notes.accounts = { ...notes.accounts,
      [id]: { at: new Date(now).toISOString(), until: new Date(resetTime(said, now)).toISOString(), said } };
  });
}

// Leaves the account out for the owner's short while, not until the allowance is surely back.
export function noteRest(home, id, said = '', now = Date.now()) {
  const until = Math.max(now + restMinutes(home) * 60_000, Date.parse(quotaUntil(home, id, now)) || 0);
  writeNotes(home, notes => {
    notes.accounts = { ...notes.accounts, [id]: { at: new Date(now).toISOString(), until: new Date(until).toISOString(), said } };
  });
}

// It just worked, whatever the notes said of this account. A pause of the pool is left alone.
export function noteSuccess(home, id) {
  if (readObject(notesFile(home)).accounts?.[id]) writeNotes(home, notes => { delete notes.accounts[id]; });
}

// Starts over with these accounts, and ends a pause: the owner has seen to it.
export function forgetNotes(home, ids) {
  const notes = readObject(notesFile(home));
  if (!notes.pause && !ids.some(id => notes.accounts?.[id])) return;
  delete notes.pause;
  for (const id of ids) delete notes.accounts?.[id];
  replace(notesFile(home), notes);
}

// For people: every account in order, with what keeps it from being used at the moment.
export function aiModeStatus(home, enabled, now = Date.now()) {
  const pause = pausedPool(home, now);
  const paused = pause && { until: localTime(pause.until), ...(pause.said && { said: pause.said }) };
  const { accounts = {} } = readObject(notesFile(home));
  return aiModeAccounts(home).map(id => {
    const quota = accounts[id];
    return { id, enabled: enabled(id), ...(paused && { paused }),
      ...(Date.parse(quota?.until) > now && { quotaExhausted: { until: localTime(quota.until), ...(quota.said && { said: quota.said }) } }) };
  });
}
