// Doing a new request once more on another account when Google ended the turn and delivered
// nothing at all. Off unless the owner turns it on; the service never sends again by itself
// otherwise, and never when the outcome is unknown. See docs/accounts.md.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replace } from '../../aistudio-accounts.js';
import { failureCode } from '../direct/limits.js';

const settingsFile = home => join(home, 'gemini-failover.json');

// Why a finished turn delivered nothing, where the reason lies with Google or with this account
// rather than with what was asked: the same request may still work on another account.
// Left out on purpose: REFUSED (the content), INCOMPLETE_DELIVERABLE and DOWNLOAD_FAILED (there
// is something to fetch), TASKS_NOT_CONNECTED (the owner's own authorization).
export const switchableCodes = new Set([
  'NO_DELIVERABLE', 'CAPACITY_BUSY', 'TOOL_LIMIT', 'QUOTA_EXHAUSTED', 'UNUSABLE_REPLY', 'SEARCH_UNANSWERED',
]);

// Tools that stay on their account whatever happens: a scheduled task and a multi-step agent may
// already have acted outside Gemini, and both are authorized per account.
export const boundTools = new Set(['gemini.schedule', 'gemini.agent']);

// A music, video, podcast or research turn that ended with nothing carries no code of its own:
// Google's own words are all there is to go by. A refusal of the content itself leaves another
// account no chance; anything else does.
export function switchableNotice(notice) {
  return switchableCodes.has(failureCode(notice));
}

// Read on every use, so turning it on or off takes effect without restarting the service.
export function failoverEnabled(home) {
  try {
    return JSON.parse(readFileSync(settingsFile(home), 'utf8'))?.enabled === true;
  } catch {
    return false;
  }
}

// Off is the default, and the file then goes: no setting means no second send.
export function setFailover(home, enabled) {
  if (enabled) replace(settingsFile(home), { enabled: true });
  else rmSync(settingsFile(home), { force: true });
  return failoverStatus(home);
}

export function failoverStatus(home) {
  return { failover: failoverEnabled(home) ? 'on' : 'off' };
}
