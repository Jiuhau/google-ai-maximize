import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BrowserError, BrowserPermissionError, openSession, permissionDiagnostic } from './session.js';
import { readMode } from './chat.js';
import { inspectUsage } from '../provider.js';

export async function runProbeCli(args, { open = openSession, stdout = console.log, stderr = console.error } = {}) {
  const started = Date.now();
  let session;
  let output;
  let modeError;
  try {
    const { values } = parseArgs({ args, options: {
      browser: { type: 'string' }, profile: { type: 'string' }, bind: { type: 'boolean' },
    } });
    const signal = AbortSignal.timeout(30000);
    session = await open(values, signal);
    // readUsage validates the route and the same identity for both the quota
    // panel and its five-hour explanation before returning either window.
    const { sample, app } = await inspectUsage(values, session, signal);
    const { identity, billingState, windows, checkedAt } = sample;
    let model;
    try {
      ({ model } = await readMode(app, signal, identity));
    } catch (error) {
      if (values.bind || !(error instanceof BrowserPermissionError) || error.code !== 'permission_denied'
          || error.phase !== 'probe' || !['observe', 'sync', 'evaluate'].includes(error.action)) throw error;
      // This historical observation belongs only to the independent diagnostic.
      // Never return it through inspectAccount or as a successful binding.
      modeError = permissionDiagnostic(error);
      model = null;
    }
    output = {
      ...(values.bind && { identity }), model, billingState,
      paidFallbackDisabled: billingState === 'unknown' ? null : ['zero-no-recharge', 'disabled'].includes(billingState),
      windows, checkedAt: new Date(checkedAt).toISOString(), elapsedMs: Date.now() - started,
      ...(modeError && { diagnosticOnly: true, modeError }),
    };
  } catch (error) {
    stderr(error instanceof BrowserPermissionError ? permissionDiagnostic(error)
      : error instanceof BrowserError ? error.message : 'Probe failed. Check arguments, browser and sign-in.');
    return 1;
  } finally {
    if (session) {
      try { await session.close(); }
      catch {
        stderr('Probe session cleanup failed.');
        if (!modeError) output = undefined;
      }
    }
  }
  if (!output) return 1;
  stdout(JSON.stringify(output, null, 2));
  if (modeError) stderr(modeError);
  return modeError ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runProbeCli(process.argv.slice(2));
}
