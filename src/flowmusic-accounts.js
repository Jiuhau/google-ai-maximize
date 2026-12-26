// Which accounts the Flow Music pool may use, in order, and what was last read of their credits.
// Unlike the other pools, Flow Music publishes a real number, so nothing here is guessed: a
// balance is only ever written down after it was read from Flow Music. See docs/flowmusic.md.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { localTime, replace } from './aistudio-accounts.js';

const settingsFile = home => join(home, 'flowmusic.json');
const notesFile = home => join(home, 'flowmusic-notes.json');

function readObject(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function flowMusicAccounts(home) {
  const { accountIds } = readObject(settingsFile(home));
  return Array.isArray(accountIds) ? [...new Set(accountIds)].filter(id => typeof id === 'string' && id) : [];
}

export function setFlowMusicAccounts(home, ids) {
  if (!ids.length) return rmSync(settingsFile(home), { force: true });
  replace(settingsFile(home), { accountIds: ids });
}

function writeNotes(home, change) {
  try {
    const notes = readObject(notesFile(home));
    change(notes);
    replace(notesFile(home), notes);
    return true;
  } catch { return false; }
}

const number = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

// What was read from Flow Music just now. `credits` is the only figure the pool ever reports.
export function noteBalance(home, id, { credits, tokens, tier, lastRefills } = {}) {
  if (number(credits) === undefined) return;
  writeNotes(home, notes => {
    // The tier and the grants only come with a balance query; a generation leaves them as they were.
    notes.accounts = { ...notes.accounts,
      [id]: { ...notes.accounts?.[id], credits,
        ...(number(tokens) !== undefined && { tokens }), ...(tier && { tier }),
        ...(lastRefills && typeof lastRefills === 'object' && { lastRefills }),
        at: new Date().toISOString() } };
  });
}

// The last reading for this account, or nothing when it has never been read.
export function balanceOf(home, id) {
  const saved = readObject(notesFile(home)).accounts?.[id];
  return number(saved?.credits) === undefined ? undefined : saved;
}

// Starts over with these accounts: a balance read for an earlier sign-in means nothing.
export function forgetNotes(home, ids) {
  const notes = readObject(notesFile(home));
  if (!ids.some(id => notes.accounts?.[id])) return;
  for (const id of ids) delete notes.accounts?.[id];
  replace(notesFile(home), notes);
}

// The accounts in the order they should be used: most credits left first, then the order the owner
// gave. One never read goes first, so that it is read.
export function byCredits(home, ids) {
  return [...ids].sort((left, right) => {
    const [a, b] = [balanceOf(home, left), balanceOf(home, right)];
    if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0);
    return b.credits - a.credits;
  });
}

// For people: every account in order, with the last balance read from Flow Music.
export function flowMusicStatus(home, enabled) {
  return flowMusicAccounts(home).map(id => {
    const saved = balanceOf(home, id);
    return { id, enabled: enabled(id),
      ...(saved ? { credits: saved.credits, ...(saved.tokens !== undefined && { tokens: saved.tokens }),
        ...(saved.tier && { tier: saved.tier }),
        ...(saved.lastRefills && { lastRefills: saved.lastRefills }),
        observedAt: localTime(saved.at) } : { note: '还没有读过这个账号的积分' }) };
  });
}
