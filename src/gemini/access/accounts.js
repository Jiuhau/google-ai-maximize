import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// Only operations with local result validation and durable ownership handling.
export const implemented = new Map([['gemini.chat', ['new', 'continue']]]);

const label = z.string().min(1).max(256).regex(/^[^\s@\p{Cc}]+$/u);
const accountSchema = z.strictObject({
  id: label,
  browser: z.string().min(1).max(256).regex(/^[^\p{Cc}]+$/u).refine(v => v.trim() === v),
  profile: z.string().regex(/^\d+$/).optional(),
  identity: label,
  enabled: z.boolean().default(false),
  verified: z.record(z.string(), z.array(z.string())).default({}),
});
const configSchema = z.strictObject({ accounts: z.array(accountSchema) });

export function accountReader(home, definitions) {
  const filename = path.join(home, 'accounts.json');
  const known = new Map(definitions.map(d => [d.name, d.operations]));
  let previous;
  let current;

  function parse(source) {
    const { accounts } = configSchema.parse(JSON.parse(source.replace(/^\uFEFF/, '')));
    const ids = new Set();
    const identities = new Set();
    for (const account of accounts) {
      if (ids.has(account.id) || identities.has(account.identity)) throw new Error();
      ids.add(account.id);
      identities.add(account.identity);
      for (const [name, ops] of Object.entries(account.verified)) {
        const allowed = known.get(name);
        if (!allowed || new Set(ops).size !== ops.length || ops.some(op => !allowed.includes(op))) {
          throw new Error();
        }
      }
    }
    return { accounts };
  }

  // A different snapshot gets new account objects, so old probes cannot populate its cache.
  return function read() {
    let source;
    try {
      source = readFileSync(filename, 'utf8');
    } catch (error) {
      previous = undefined;
      return { accounts: [], reason: error.code === 'ENOENT' ? 'No accounts configured' : 'Cannot read account configuration' };
    }
    if (source !== previous) {
      previous = source;
      try {
        current = parse(source);
      } catch {
        current = { accounts: [], reason: 'Invalid account configuration' };
      }
    }
    return current;
  };
}

const probeSchema = z.object({
  identity: label,
  checkedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  windows: z.array(z.object({
    kind: z.enum(['5h', 'week']),
    remainingPercent: z.number().min(0).max(100),
    resetAt: z.iso.datetime({ offset: true }).optional(),
  })).length(2),
});
const capabilitySchema = z.object({
  capabilities: z.record(z.string(), z.array(z.string())),
  model: z.string().min(1).refine(value => value.trim() === value).optional(),
});

export function unavailable(account, reason) {
  return {
    id: account.id, enabled: account.enabled, paidFallbackAllowed: false,
    quotaState: 'unknown', balanceState: 'error', supportedOperations: {}, reason,
  };
}

export function assess(account, response) {
  const now = Date.now();
  const result = probeSchema.safeParse(response);
  if (!result.success || result.data.identity !== account.identity) {
    return unavailable(account, 'Account or quota verification failed');
  }
  const { windows, checkedAt, expiresAt } = result.data;
  // Untimed providers report a fresh observation. Never restart a provider's TTL on receipt.
  if ((checkedAt === undefined) !== (expiresAt === undefined) || checkedAt > now) {
    return unavailable(account, 'Invalid quota timestamps');
  }
  const observed = checkedAt ?? now;
  if (new Set(windows.map(w => w.kind)).size !== 2) return unavailable(account, 'Incomplete quota windows');
  const expires = Math.min(observed + 15_000, expiresAt ?? Infinity,
    ...windows.filter(w => w.resetAt).map(w => Date.parse(w.resetAt)));
  if (!(expires > Date.now())) return unavailable(account, 'Expired quota evidence');

  const exhausted = windows.some(w => w.remainingPercent === 0);
  const features = capabilitySchema.safeParse(response);
  const { capabilities, model } = features.data ?? {};
  const supportedOperations = {};
  const billingSafe = response.paidFallbackDisabled === true;
  if (billingSafe && !exhausted && features.success) {
    for (const [name, ops] of implemented) {
      const supported = ops.filter(op => account.verified[name]?.includes(op) && capabilities[name]?.includes(op));
      if (supported.length) supportedOperations[name] = supported;
    }
  }
  let reason;
  if (!billingSafe) reason = 'Paid fallback is enabled or unverified';
  else if (exhausted) reason = 'Quota exhausted';
  else if (!Object.keys(supportedOperations).length) reason = 'No verified operation available';
  return {
    id: account.id, enabled: true, paidFallbackAllowed: false, quotaBucketId: 'gemini',
    quotaState: exhausted ? 'exhausted' : 'available', balanceState: 'reported',
    windows, checkedAt: new Date(observed).toISOString(), expiresAt: new Date(expires).toISOString(),
    supportedOperations, ...(model && { model }), ...(reason && { reason }),
  };
}
