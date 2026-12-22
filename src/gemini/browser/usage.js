import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError } from './session.js';
import { readPage } from './dom.js';

// Read only the quota panel. Open the explanatory popup once to establish that
// "current usage" is the five-hour window; don't infer it from row order.
async function usagePanel({ all, only, onTarget }) {
  const panel = only('declared-route-island-page');
  if (!panel || all('[aria-busy=true],[role=progressbar]', panel).length) return { error: 'pending' };
  const rows = all('li', panel).map(x => x.innerText.trim())
    .filter(x => /^(当前用量|每周限额|Current usage|Weekly limit)\n/i.test(x));
  const buttons = all('li button', panel).filter(b =>
    /^(有关用量限额的信息|Information about usage limits|About usage limits)$/i.test(b.ariaLabel)
    && /^(当前用量|Current usage)/i.test(b.closest('li').innerText));
  if (rows.length !== 2 || buttons.length !== 1 || all('[role=dialog]').length) return { error: 'pending' };

  const toggles = all('[role=switch],[role=checkbox],input[type=checkbox]', panel);
  const states = pattern => toggles.filter(x => pattern.test((x.ariaLabel || x.labels?.[0]?.innerText || '').trim()))
    .map(x => {
      if (x.matches(':disabled') || x.closest('[aria-disabled=true],[inert]')) return null;
      return x.ariaChecked ?? (x.type === 'checkbox' && !x.indeterminate ? String(x.checked) : null);
    });
  const text = panel.innerText;
  const extra = states(/^(额外用量|Extra usage)$/i);
  const recharge = states(/^(自动充值|Auto[- ]recharge)$/i);
  const zero = /^(?:可用 AI 积分[：:]\s*0|Available AI credits:\s*0)$/im.test(text);
  const extraMentioned = /额外用量|extra usage/i.test(text);
  const conflict = /额外用量已开启|extra usage is on|正在使用.*积分|using (?:your )?AI credits/i.test(text);
  if (!onTarget()) return { error: 'route' };
  buttons[0].click();
  return { rows, extra, recharge, zero, extraMentioned, conflict, now: Date.now() };
}

// Browser background throttling can suspend both the fade-in animation and
// page timers. Read the newly opened accessible dialog from a fresh observation.
function usageExplanation() {
  const dialogs = [...document.querySelectorAll('[role=dialog]:not([aria-hidden=true])')]
    .filter(x => x.checkVisibility({ visibilityProperty: true }) && x.getClientRects().length);
  const dialog = dialogs.length === 1 && dialogs[0];
  const fiveHours = dialog && /(?:当前用量\s+5\s*小时内的用量|Current usage\s+[^.]*\b5 hours?\b)/i
    .test(dialog.innerText.normalize('NFKC'));
  return { fiveHours: !!fiveHours };
}

export function billing({ extra, recharge, zero, extraMentioned, conflict }) {
  if (conflict || extra.includes('true')) return 'enabled';
  if (extra.length === 1 && extra[0] === 'false') return 'disabled';
  if (!extra.length && !extraMentioned && zero && recharge.length === 1 && recharge[0] === 'false') {
    return 'zero-no-recharge';
  }
  return 'unknown';
}

function reset(kind, line, now) {
  if (!line) return;
  const parts = kind === '5h' ? /^(\d{1,2}):(\d{2})$/.exec(line)
    : /^(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})$/.exec(line);
  if (!parts) throw new BrowserError('Unsupported Gemini reset time.');
  const [hour, minute] = parts.slice(-2).map(Number);
  const date = new Date(now);
  if (kind === 'week') {
    if (+parts[1] < date.getMonth() + 1) date.setFullYear(date.getFullYear() + 1, 0, 1);
    date.setMonth(+parts[1] - 1, +parts[2]);
    if (date.getMonth() + 1 !== +parts[1] || date.getDate() !== +parts[2]) {
      throw new BrowserError('Invalid weekly reset.');
    }
  }
  date.setHours(hour, minute, 0, 0);
  if (kind === '5h' && date.getTime() <= now) date.setDate(date.getDate() + 1);
  const horizon = kind === '5h' ? 5 : 169;
  if (hour > 23 || minute > 59 || !(date > now && date - now <= horizon * 3600000)) {
    throw new BrowserError('Gemini reset time out of range.');
  }
  return date.toISOString();
}

export function parseWindows(rows, now) {
  return ['5h', 'week'].map(kind => {
    const label = kind === '5h' ? /^(当前用量|Current usage)\n/i : /^(每周限额|Weekly limit)\n/i;
    const matching = rows.filter(x => label.test(x));
    if (matching.length !== 1) throw new BrowserError('Missing or ambiguous Gemini usage window.');
    const fields = matching[0].split('\n').slice(1).map(x => x.trim()).filter(x => x && x !== 'info');
    const percentage = fields.filter(x => x.includes('%'));
    const match = /^(?:已使用\s*(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)% used)$/i.exec(percentage[0]);
    const used = Number(match?.[1] ?? match?.[2]);
    const times = fields.filter(x => /^(?:重置时间[：:]|Resets at )/i.test(x));
    if (percentage.length !== 1 || !(used >= 0 && used <= 100) || times.length > 1 ||
        fields.length !== 1 + times.length) throw new BrowserError('Unrecognized Gemini usage values.');
    const resetAt = reset(kind, times[0]?.replace(/^(?:重置时间[：:]|Resets at )\s*/i, ''), now);
    return { kind, remainingPercent: 100 - used, ...(resetAt && { resetAt }) };
  });
}

export async function readUsage(page, signal, identity) {
  const sample = await readPage(page, usagePanel, signal, { identity, retryReadiness: true, waitFor: "declared-route-island-page li button" });
  await delay(400, null, { signal });
  const explanation = await readPage(page, usageExplanation, signal, { identity: sample.identity });
  if (!explanation.fiveHours) throw new BrowserError('Cannot verify five-hour window.');
  return { identity: sample.identity, windows: parseWindows(sample.rows, sample.now),
    billingState: billing(sample), checkedAt: sample.now };
}
