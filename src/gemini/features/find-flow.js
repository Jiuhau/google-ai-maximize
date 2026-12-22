import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, chatId, route } from '../browser/session.js';
import { readPage } from '../browser/dom.js';
import { findPage } from './find-page.js';

export function validate(ctx, name, operations) {
  const { account, input, model, signal, deadline } = ctx;
  if (ctx.name !== name || !operations.includes(input.operation) ||
      account.enabled !== true || !account.verified?.[name]?.includes(input.operation) ||
      !/^[a-f0-9]{64}$/.test(account.identity) || (input.accountId && input.accountId !== account.id) ||
      !input.requestId || !model || (input.model && input.model !== model)) {
    throw new BrowserError('Operation or model is not verified.', 403);
  }
  if (input.language !== undefined || input.sourceRefs?.length) {
    throw new BrowserError('Language selection and connected sources are unsupported.', 400);
  }
  signal.throwIfAborted();
  if (!(deadline > Date.now())) throw new BrowserError('Preflight expired.');
}

export async function runFind(ctx, prompt, { file, follow = false, search = false, verifyPrior, assetKey } = {}) {
  const { account, input, model, signal, deadline, session, beforeSend, markAttempt, onConversation } = ctx;
  const base = route(account, 'app');
  let externalConversationId = follow ? input.externalConversationId : undefined;
  if (follow && (!chatId(externalConversationId) || !input.expectedTurnId || !input.conversationId)) {
    throw new BrowserError('Missing analysis conversation binding.', 400);
  }
  const page = follow ? await session.page(route(account, 'app', externalConversationId), signal) : ctx.page;
  const common = { identity: account.identity, model, prompt, search, assetKey, filename: file?.filename,
    expectedTurnId: follow ? input.expectedTurnId : undefined, deadline };
  const check = (authorize = beforeSend) => {
    signal.throwIfAborted();
    if (!(deadline > Date.now())) throw new BrowserError('Preflight expired.');
    const allowed = authorize();
    if (allowed === false || allowed?.then) throw new BrowserError('Authorization changed.', 403);
  };
  const pre = await readPage(page, findPage, signal, { ...common, phase: 'preflight',
    waitFor: follow ? 'model-response message-content' : 'rich-textarea .ql-editor' });
  if (!Number.isSafeInteger(pre.count) || pre.count < 0) throw new BrowserError('Invalid prior turn count.');
  if (follow) verifyPrior(pre.priorText);
  if (search) {
    let selected = false;
    for (let attempt = 0; attempt < 4 && !selected; attempt++) {
      selected = (await readPage(page, findPage, signal, { ...common, phase: 'select-search', beforeDispatch: () => check(ctx.beforePrepare ?? beforeSend) })).selected === true;
      if (!selected) await delay(250, null, { signal });
    }
    if (!selected) throw new BrowserError('Native search mode unavailable.');
  }
  if (file) {
    if (!pre.uploadSelector || typeof page.upload !== 'function') throw new BrowserError('Native upload unavailable.');
    check(ctx.beforePrepare ?? beforeSend);
    await page.upload(pre.uploadSelector, [file], signal);
    let ready = false;
    while (Date.now() < deadline && !ready) {
      await delay(250, null, { signal });
      ready = (await readPage(page, findPage, signal, { ...common, phase: 'upload-status' })).ready === true;
    }
    if (!ready) throw new BrowserError('Attachment readiness unconfirmed.');
  }
  const { count } = await readPage(page, findPage, signal, { ...common, phase: 'compose' });
  if (count !== pre.count) throw new BrowserError('Conversation changed.', 409);
  const { submitted } = await readPage(page, findPage, signal, {
    ...common, phase: 'submit', before: count,
    beforeDispatch() { check(); markAttempt(); },
  });
  if (!submitted) throw new BrowserError('Submission unconfirmed.');
  let previous;
  while (!signal.aborted) {
    await delay(350, null, { signal });
    if (!externalConversationId) {
      const path = await page.evaluate('location.origin === "https://gemini.google.com" ? location.pathname : null',
        signal, undefined, 'conversation-path');
      if (path === base) continue;
      if (!path?.startsWith(base + '/') || !chatId(path.slice(base.length + 1))) throw new BrowserError('Unknown conversation.');
      const id = path.slice(base.length + 1);
      // Bind only after an identity-checked read of the new path.
      await readPage(page, findPage, signal, { ...common, path, phase: 'reply', before: count });
      externalConversationId = id;
      onConversation(id);
    }
    const result = await readPage(page, findPage, signal, {
      ...common, path: route(account, 'app', externalConversationId), phase: 'reply', before: count,
    });
    if (result.waiting) { previous = undefined; continue; }
    const key = JSON.stringify([result.turnId, result.text, result.sources, result.citations, result.attachment]);
    if (result.turnId && result.text && result.model === model && previous === key) {
      const { identity, waiting, ...reply } = result;
      return { ...reply, externalConversationId };
    }
    previous = key;
  }
  throw new BrowserError('Gemini request interrupted.');
}
