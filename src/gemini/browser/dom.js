import { setTimeout as delay } from 'node:timers/promises';
import { BrowserStageError } from './session.js';

// Runs inside an isolated tab. The raw account label never leaves the page.
async function inspect(path, expected, options, action) {
  const onTarget = () => location.origin === 'https://gemini.google.com'
    && (location.pathname === path || (options.allowConversationPath &&
      location.pathname.startsWith(path + '/') &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(location.pathname.slice(path.length + 1))))
    && !location.search && !location.hash;
  const visible = element => element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    && element.getClientRects().length > 0;
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const only = (selector, root) => {
    const items = all(selector, root);
    return items.length === 1 ? items[0] : null;
  };
  const account = () => {
    const label = only('a[href*="SignOutOptions"][aria-label*="@"]')?.ariaLabel;
    return label?.match(/^Google (?:帐号|账号|账户|Account)[^@]*\(([^()\s@]+@[^()\s@]+)\)\s*$/u)?.[1]
      ?.trim().toLowerCase();
  };
  if (!onTarget()) return { error: 'route' };
  if (options.waitFor && !options.retryReadiness) {
    for (let i = 0; i < 4 && (!account() || !all(options.waitFor).length); i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (!onTarget()) return { error: 'route' };
    }
  }
  const email = account();
  if (!email) return { error: 'login' };
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email));
  const identity = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  if ((expected && expected !== identity) || !onTarget() || email !== account()) return { error: 'identity' };
  const result = await action({ all, only, options, onTarget: () => onTarget() && account() === email });
  return { ...result, identity };
}

export async function readPage(page, action, signal, { path = page.path, identity, beforeDispatch, ...options } = {}) {
  if (options.phase === 'probe' && !beforeDispatch) options.retryReadiness = true;
  const args = [path, identity, options].map(x => JSON.stringify(x ?? null)).join(',');
  const expression = '(' + inspect + ')(' + args + ',' + action + ')';
  const retryReadiness = !beforeDispatch && (options.retryReadiness || options.phase === 'probe');
  const deadline = Date.now() + 10000;
  let value;
  do {
    value = await page.evaluate(expression, signal, beforeDispatch, options.phase);
    // These probe failures occur before opening the quota explanation or
    // returning a mode. Each retry uses a fresh browser observation.
    if (!retryReadiness || !['login', 'pending'].includes(value?.error) || Date.now() >= deadline) break;
    await delay(500, null, { signal });
  } while (true);
  const problems = {
    route: 'Unexpected Gemini page. Check the Google profile and sign-in.',
    login: 'Cannot verify a visible Gemini account control. Check sign-in in the selected browser.',
    identity: 'Gemini account identity mismatch.',
    pending: 'Gemini page is not ready.',
    stale: 'Conversation changed or missing. Check the latest turn.',
    unsafe: 'Gemini requires manual action or has an unexpected mode, attachment or draft.',
    model: 'Gemini mode is unavailable or has changed.',
  };
  if (!/^[a-f0-9]{64}$/.test(value?.identity) || value.error || (identity && value.identity !== identity)) {
    const error = new BrowserStageError(options.phase ?? 'read', 'evaluate', value?.error === 'stale' ? 409 : 503);
    error.message += ' ' + (Object.hasOwn(problems, value?.error) ? problems[value.error] : 'Cannot verify Gemini page.');
    if (beforeDispatch && Object.hasOwn(problems, value?.error)) error.preSubmit = true;
    throw error;
  }
  return value;
}
