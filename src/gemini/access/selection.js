// Which eligible account takes new work. See docs/direct-accounts.md.

// A window that is about to reset is lost unless it is spent now.
export const expiringSoon = Object.freeze({
  '5h': Object.freeze({ withinMs: 60 * 60_000, minPercent: 20 }),
  week: Object.freeze({ withinMs: 24 * 60 * 60_000, minPercent: 10 }),
});
// Below this in either window an account only takes work nothing else can.
export const reservePercent = 5;

// Waiting for Google in the background occupies nobody, but spreading such work is still better:
// each such task counts as this much less quota when accounts are compared.
export const backgroundPercent = 5;

// The tighter of the two windows decides how much an account can still take.
export function rank(status, now = Date.now()) {
  const windows = status.windows ?? [];
  const headroom = windows.length ? Math.min(...windows.map(w => w.remainingPercent)) : 0;
  // The earliest qualifying reset; without a reset time only the headroom counts.
  let expiresAt = Infinity;
  for (const { kind, remainingPercent, resetAt } of windows) {
    const rule = expiringSoon[kind];
    const left = Date.parse(resetAt) - now;
    if (rule && left > 0 && left <= rule.withinMs && remainingPercent >= rule.minPercent) {
      expiresAt = Math.min(expiresAt, now + left);
    }
  }
  return { headroom, expiresAt, low: headroom < reservePercent };
}

// Sort order, best first: not nearly empty, fewest requests in front, quota that would be
// wasted soonest, then the most quota left. Ties keep the configured order.
export function compare(a, b) {
  const room = ({ headroom, background = 0 }) => headroom - background * backgroundPercent;
  return Number(a.low) - Number(b.low)
    || (a.waiting ?? 0) - (b.waiting ?? 0)
    || (a.expiresAt === b.expiresAt ? 0 : a.expiresAt < b.expiresAt ? -1 : 1)
    || room(b) - room(a);
}
