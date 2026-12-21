import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, chatId, route } from './session.js';
import { readPage } from './dom.js';

export function validateChat(account, name, input) {
  if (account.enabled !== true || name !== 'gemini.chat' || !['new', 'continue'].includes(input.operation)
      || !Array.isArray(account.verified?.[name]) || !account.verified[name].includes(input.operation)
      || !/^[0-9a-f]{64}$/.test(account.identity) || (input.accountId && input.accountId !== account.id)) {
    throw new BrowserError('Gemini operation not verified for this account.', 403);
  }
  const nonempty = v => typeof v === 'string' && v.trim().length > 0;
  const follow = input.operation === 'continue';
  if (!nonempty(input.prompt) || !nonempty(input.requestId) || input.title !== undefined || input.language !== undefined
      || (follow ? !chatId(input.externalConversationId) || !nonempty(input.conversationId) || !nonempty(input.expectedTurnId)
        : [input.externalConversationId, input.conversationId, input.expectedTurnId].some(v => v !== undefined))) {
    throw new BrowserError('Invalid chat binding, missing request ID, or unsupported chat option.', 400);
  }
}

// Serialized into the tab. Every phase rechecks the exact URL, identity (by
// readPage), editor, model and task-specific conversation before any write.
export async function chatPage({ all, only, onTarget, options: o }) {
  const editor = only('rich-textarea .ql-editor[contenteditable=true]');
  const selector = 'button[data-test-id="bard-mode-menu-button"]';
  const mode = only(selector);
  if (!editor || !mode || mode.disabled || mode.ariaDisabled === 'true') return { error: 'pending' };
  const label = mode.innerText.trim();
  const model = /^(自动|Auto)$/i.test(label) ? 'Auto' : label;
  if (!/^(Auto|Pro|Fast|Thinking|快速|思考|Gemini [\d.]+ (?:Pro|Flash))$/i.test(model)
      || (o.model && o.model !== model)) return { error: 'model' };
  const blocked = () => all('input-area-v2, input-area, [role=status], [role=alertdialog], .banner, .notification')
    .some(x => /额外用量|达到限额|付费|购买|扣费|升级|积分|充值|超出限额|extra usage|upgrade|out of credits|payment|buy credits|limit reached/i
      .test(x.innerText.replace(editor.innerText, ''))) || all('[role=dialog],[role=alert],button.stop-button,button[aria-label="Stop response"],'
    + 'button[aria-label="停止回答"],.attachment-chip,.file-preview,.selected-tool,'
    + '[data-test-id="selected-tool-chip"],[data-test-id="quota-banner"]').length > 0;
  const queries = all('user-query');
  const responses = all('model-response');
  if (o.phase === 'probe' && (queries.length || responses.length)) return { error: 'stale' };
  const last = responses.at(-1);
  const body = last && only('message-content .markdown', last);
  const text = body?.innerText.trim();
  const count = responses.length;
  const draft = editor.innerText.replace(/\r\n/g, '\n').trim();
  async function fingerprint(response, position, responseText) {
    const native = response.getAttribute('data-response-id');
    const key = JSON.stringify([location.pathname, position, native || null, responseText]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    return 'sha256:' + Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join('');
  }
  if (o.phase === 'reply') {
    if (blocked() || draft || queries.length === o.before || !text || count === o.before) return { waiting: true };
    const question = queries.at(-1);
    const expected = o.prompt.trim();
    const exact = question && [question, ...question.querySelectorAll('.query-text, .query-text-line, user-query-content, p, span, div')]
      .some(x => x.checkVisibility({ visibilityProperty: true }) && x.innerText.trim() === expected);
    if (count !== o.before + 1 || queries.length !== count || !exact
        || !(queries.at(-1).compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      return { error: 'stale' };
    }
    // A stable string alone is insufficient: require a completed response's actions.
    const actions = last.closest('conversation-container, .conversation-container') ?? last;
    const finished = [...actions.querySelectorAll('button')].some(button => !button.disabled &&
      !button.closest('user-query') && /复制|Copy|Good response|Bad response|好回答|回答得好|喜欢这个回答|重新生成|Regenerate/.test(button.ariaLabel));
    if (!finished || all('[aria-busy=true],.response-streaming,.loading,.error-message', last).length) {
      return { waiting: true };
    }
    if (o.expectedTurnId) {
      const parent = responses.at(-2);
      const parentText = parent && only('message-content .markdown', parent)?.innerText.trim();
      if (!parentText || await fingerprint(parent, count - 1, parentText) !== o.expectedTurnId) {
        return { error: 'stale' };
      }
    }
  } else {
    if (blocked() || (['submit', 'check-submit'].includes(o.phase) ? draft !== o.prompt.trim() : draft)) return { error: 'unsafe' };
    if (count !== queries.length || (o.expectedTurnId ? !text : count > 0)) return { error: 'stale' };
    if (o.phase === 'probe') return { model };
  }

  // Use the native ID when exposed. Otherwise bind a reproducible fingerprint
  // to the conversation, ordered turn and actual rendered answer.
  let turnId;
  if (text) {
    turnId = await fingerprint(last, count, text);
    if (body.innerText.trim() !== text || last !== all('model-response').at(-1)) return { error: 'stale' };
  }
  if (!onTarget() || mode !== only(selector) || mode.innerText.trim() !== label || blocked()
      || editor !== only('rich-textarea .ql-editor[contenteditable=true]')
      || editor.innerText.trim() !== draft || queries.length !== all('user-query').length) return { error: 'unsafe' };
  if (o.phase === 'reply') return { turnId, text, model };
  if (turnId !== o.expectedTurnId || (o.deadline && Date.now() >= o.deadline)) return { error: 'stale' };
  if (o.phase === 'compose') {
    editor.focus({ preventScroll: true });
    if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
    return { count };
  }
  if (['submit', 'check-submit'].includes(o.phase)) {
    const area = editor.closest('input-area-v2, input-area, form');
    const buttons = [...(area?.querySelectorAll('button.send-button,button[aria-label="发送"],button[aria-label="Send"]') ?? [])].filter(x =>
      x.checkVisibility({ visibilityProperty: true }) && !x.closest('[aria-hidden=true],[inert]'));
    const send = buttons.length === 1 && buttons[0];
    if (!send) return { error: 'unsafe' };
    // Background tabs may pause opacity transitions. Require a real, unobscured
    // hit target in the same composer even when the transition hasn't finished.
    const rect = send.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !send.contains(hit)) return { error: 'unsafe' };
    if (count !== o.before || send.disabled || send.ariaDisabled === 'true'
        || !/^(发送|发送提示|发送消息|Send|Send message|Submit|Submit prompt)$/i.test(send.ariaLabel)
        || !send.closest('input-area-v2, input-area, form')?.contains(editor)) return { error: 'unsafe' };
    if (o.phase === 'check-submit') return { ready: true };
    send.click();
    return { submitted: true };
  }
  return { error: 'unsafe' };
}

export function readMode(page, signal, identity) {
  return readPage(page, chatPage, signal, { identity, phase: 'probe', waitFor: 'rich-textarea .ql-editor' });
}

export async function sendChat(session, homePage, account, input, model, deadline, signal, markAttempt, beforeSend, onConversation) {
  if (input.model !== undefined && input.model !== model) throw new BrowserError('Select the requested mode first.', 409);
  const base = route(account, 'app');
  const path = input.operation === 'continue' ? route(account, 'app', input.externalConversationId) : base;
  const page = input.operation === 'continue' ? await session.page(path, signal) : homePage;
  if (input.operation === 'continue') await delay(2700, null, { signal });
  const common = { identity: account.identity, model, prompt: input.prompt.replace(/\r\n/g, '\n') };
  const check = { ...common, path, expectedTurnId: input.expectedTurnId, deadline };
  const { count: before } = await readPage(page, chatPage, signal, {
    ...check, phase: 'compose', waitFor: input.operation === 'continue' ? 'model-response message-content' : undefined,
  });
  if (!Number.isSafeInteger(before) || before < 0 || Date.now() >= deadline) throw new BrowserError('Chat preflight expired.');
  await delay(500, null, { signal });
  const { ready } = await readPage(page, chatPage, signal, { ...check, phase: 'check-submit', before });
  if (!ready) throw new BrowserError('Chat submit preflight failed.');
  const { submitted } = await readPage(page, chatPage, signal, {
    ...check, phase: 'submit', before,
    beforeDispatch() {
      if (Date.now() >= deadline) throw new BrowserError('Chat preflight expired.');
      const allowed = beforeSend?.();
      if (allowed === false || allowed?.then) throw new BrowserError('Chat authorization changed.', 403);
      signal.throwIfAborted();
      markAttempt();
    },
  });
  if (!submitted) throw new BrowserError('Chat submission could not be confirmed.');
  let externalConversationId = input.externalConversationId;
  while (!signal.aborted) {
    await delay(externalConversationId ? 800 : 350, null, { signal });
    if (!externalConversationId) {
      const { path } = await readPage(page, ({ onTarget }) =>
        onTarget() ? { path: location.pathname } : { error: 'identity' }, signal,
      { path: base, identity: account.identity, allowConversationPath: true, phase: 'conversation-path' });
      if (path === base) continue;
      if (!path?.startsWith(base + '/') || !chatId(path.slice(base.length + 1))) throw new BrowserError('Unknown conversation.');
      externalConversationId = path.slice(base.length + 1);
      onConversation?.(externalConversationId);
    }
    return await awaitChatReply(page, account, input, model, externalConversationId, before, signal);
  }
  throw new BrowserError('Chat interrupted.');
}

async function awaitChatReply(page, account, input, model, externalConversationId, before, signal) {
  let previous;
  while (!signal.aborted) {
    const result = await readPage(page, chatPage, signal, {
      identity: account.identity, model, prompt: input.prompt.replace(/\r\n/g, '\n'),
      expectedTurnId: input.expectedTurnId, path: route(account, 'app', externalConversationId),
      phase: 'reply', before,
    });
    if (result.waiting) previous = undefined;
    else {
      if (result.turnId && previous === result.turnId && result.text && result.model === model) {
        return { externalConversationId, turnId: result.turnId, text: result.text, model };
      }
      previous = result.turnId;
    }
    await delay(800, null, { signal });
  }
  throw new BrowserError('Chat reply interrupted.');
}

// Explicit reconciliation only. The caller supplies the original task and its
// locally persisted remote binding, and must already hold the account lock.
export async function recoverChatReply(session, account, input, model, receipt, signal) {
  validateChat(account, 'gemini.chat', input);
  if (input.model !== undefined && input.model !== model) throw new BrowserError('Requested mode mismatch.', 409);
  const id = receipt?.externalConversationId;
  if (!Number.isFinite(Date.parse(receipt?.attemptedAt)) || !chatId(id) ||
      (input.operation === 'continue' && id !== input.externalConversationId)) {
    throw new BrowserError('Missing or mismatched remote receipt.', 409);
  }
  const path = route(account, 'app', id);
  const page = await session.page(path, signal);
  const { before } = await readPage(page, ({ all, onTarget }) => {
    const count = all('model-response').length;
    return onTarget() && count > 0 ? { before: count - 1 } : { error: 'pending' };
  }, signal, { identity: account.identity, path, phase: 'recover-reply', waitFor: 'model-response message-content' });
  if (!Number.isSafeInteger(before) || before < 0 || (input.operation === 'new' ? before !== 0 : before < 1)) {
    throw new BrowserError('Receipt conversation does not match the task.', 409);
  }
  return await awaitChatReply(page, account, input, model, id, before, signal);
}
