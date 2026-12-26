// Which accounts the Flow pool may use, in order, and the last credit reading of each: Flow is the
// first pool that gives a real number, so the reading is kept and shown even when nobody asks for
// it just now. See docs/flow.md.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { localTime, replace } from './aistudio-accounts.js';

const settingsFile = home => join(home, 'flow.json');
const notesFile = home => join(home, 'flow-notes.json');
// A reading older than this is only worth showing with the time it was taken.
export const freshMs = 20_000;

export function flowAccounts(home) {
  try {
    const { accountIds } = JSON.parse(readFileSync(settingsFile(home), 'utf8'));
    return [...new Set(accountIds)].filter(id => typeof id === 'string' && id);
  } catch { return []; }
}

export function setFlowAccounts(home, ids) {
  if (!ids.length) return rmSync(settingsFile(home), { force: true });
  replace(settingsFile(home), { accountIds: ids });
}

function readNotes(home) {
  try {
    const notes = JSON.parse(readFileSync(notesFile(home), 'utf8'));
    return notes && typeof notes === 'object' && !Array.isArray(notes) ? notes : {};
  } catch { return {}; }
}

// A note that cannot be saved costs one more reading, never the request it came from.
function writeNote(home, id, change) {
  try {
    const notes = readNotes(home);
    const note = { ...notes[id] };
    change(note);
    replace(notesFile(home), { ...notes, [id]: note });
  } catch { /* Read again next time. */ }
}

export const noteBalance = (home, id, balance, now = Date.now()) => writeNote(home, id, note => {
  note.balance = { ...balance, readAt: new Date(now).toISOString() };
  if (balance.credits > 0) delete note.pictures;
});

// The daily picture allowance is the one number Flow does not publish: it is only known once the
// page says it is gone. Google resets its daily allowances at midnight Pacific time.
export const notePictures = (home, id, said = '', until) => writeNote(home, id, note => {
  note.pictures = { at: new Date().toISOString(), until: new Date(until).toISOString(), said };
});

export const forgetNotes = (home, ids) => {
  const notes = readNotes(home);
  if (!ids.some(id => notes[id])) return;
  for (const id of ids) delete notes[id];
  replace(notesFile(home), notes);
};

export const savedBalance = (home, id) => readNotes(home)[id]?.balance;

// Only Ultra has the longer lengths and the 4K enlargement; a reading has to say so.
export const tierOf = (home, id) => savedBalance(home, id)?.tier;

export function picturesUntil(home, id, now = Date.now()) {
  const until = Date.parse(readNotes(home)[id]?.pictures?.until);
  return until > now ? until : undefined;
}

export const moment = seconds => (typeof seconds === 'number' && seconds > 0
  ? new Date(seconds * 1000).toISOString() : undefined);

// For people: every account in order, with its last reading.
export function flowStatus(home, enabled, now = Date.now()) {
  const notes = readNotes(home);
  return flowAccounts(home).map(id => {
    const { balance, pictures } = notes[id] ?? {};
    const resting = Date.parse(pictures?.until) > now;
    return { id, enabled: enabled(id),
      ...(balance && { credits: balance.credits, tier: balance.tier,
        // Flow counts its refresh in seconds; everything on this side works in milliseconds.
        ...(balance.refreshAt && { creditsRefreshAt: localTime(balance.refreshAt * 1000) }),
        readAt: localTime(balance.readAt), stale: Date.parse(balance.readAt) + freshMs < now }),
      ...(resting && { picturesExhausted: { until: localTime(pictures.until), ...(pictures.said && { said: pictures.said }) } }) };
  });
}
