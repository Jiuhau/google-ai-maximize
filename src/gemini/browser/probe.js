import { parseArgs } from 'node:util';
import { BrowserError, openSession } from './session.js';
import { inspectAccount } from '../provider.js';

const started = Date.now();
let session;
try {
  const { values } = parseArgs({ options: {
    browser: { type: 'string' }, profile: { type: 'string' }, bind: { type: 'boolean' },
  } });
  const signal = AbortSignal.timeout(30000);
  session = await openSession(values, signal);
  const { identity, model, billingState, windows, checkedAt } = await inspectAccount(values, session, signal);
  await session.close();
  console.log(JSON.stringify({
    ...(values.bind && { identity }), model, billingState,
    paidFallbackDisabled: billingState === 'unknown' ? null : ['zero-no-recharge', 'disabled'].includes(billingState),
    windows, checkedAt: new Date(checkedAt).toISOString(), elapsedMs: Date.now() - started,
  }, null, 2));
} catch (error) {
  console.error(error instanceof BrowserError ? error.message : 'Probe failed. Check arguments, browser and sign-in.');
  process.exitCode = 1;
} finally {
  await session?.close().catch(() => {});
}
