import { z } from 'zod';
import { LocalError } from './york.js';

// Existing bound Apps usage probe export. Diagnostics only, never a route or a grant.
const time = z.iso.datetime({ offset: true }).transform(Date.parse);
const snapshot = z.strictObject({
  identity: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.string().trim().min(1).max(128),
  checkedAt: time,
  elapsedMs: z.number().int().nonnegative().optional(),
  billingState: z.enum(['disabled', 'zero-no-recharge', 'enabled', 'unknown']),
  paidFallbackDisabled: z.boolean().nullable(),
  windows: z.array(z.strictObject({
    kind: z.enum(['5h', 'week']),
    remainingPercent: z.number().min(0).max(100),
    resetAt: time,
  })).length(2),
});

export async function usageObservation(readUsage, accountId, identity, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const value = await Promise.race([readUsage({ accountId, signal }), stopped]);
    const { identity: observed, windows, checkedAt, billingState, paidFallbackDisabled } = snapshot.parse(value);
    const expected = billingState === 'unknown' ? null : billingState !== 'enabled';
    const expiresAt = Math.min(checkedAt + 15000, ...windows.map(w => w.resetAt));
    const now = Date.now();
    if (identity !== observed || expected !== paidFallbackDisabled || checkedAt > now || !(expiresAt > now)
        || new Set(windows.map(w => w.kind)).size !== 2
        || windows.some(w => w.resetAt - checkedAt > (w.kind === '5h' ? 5 : 169) * 3600000)) {
      throw new Error();
    }
    return {
      checkedAt, expiresAt, billingState,
      windows: windows.map(w => ({ ...w, resetAt: new Date(w.resetAt).toISOString() })),
    };
  } catch {
    signal.throwIfAborted();
    throw new LocalError('Independent Apps usage evidence unavailable or inconsistent.', 403);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
