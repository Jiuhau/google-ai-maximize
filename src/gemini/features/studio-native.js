import { setTimeout as delay } from 'node:timers/promises';
import { readPage } from '../browser/dom.js';
import { BrowserError, chatId, route } from '../browser/session.js';

// This deliberately narrow DOM contract requires a dedicated control and an
// independently identifiable result. It needs calibration against Apps before
// any account is marked verified.
export async function studioPage({ all, only, onTarget, options: o }) {
  const editor = only('rich-textarea .ql-editor[contenteditable=true]');
  const model = only('button[data-test-id="bard-mode-menu-button"]');
  const label = element => (element?.ariaLabel || element?.innerText || '').trim();
  const enabled = element => element && !element.disabled && element.ariaDisabled !== 'true'
    && !element.closest('[inert],[aria-hidden=true]');
  const blocked = () => all('[role=dialog],[role=alert],[role=alertdialog],[data-test-id="quota-banner"],.attachment-chip,.file-preview').length
    || all('input-area-v2,input-area,[role=status],.banner,.notification').some(x =>
      /extra usage|upgrade|out of credits|payment|buy credits|limit reached|额外用量|付费|购买|达到限额|超出限额|扣费|充值|积分|升级/i
        .test(x.innerText.replace(editor?.innerText || '', '')));
  if (!onTarget() || blocked()) return { error: 'unsafe' };
  const objects = all(o.objectSelector);
  if (o.phase === 'reply' || o.phase === 'read') {
    if (all('[aria-busy=true],.response-streaming,button.stop-button').length) return { waiting: true };
    if (objects.length !== 1) return { waiting: true };
    const object = objects[0];
    const externalId = object.getAttribute('data-object-id');
    const versionId = object.getAttribute('data-version-id');
    const kind = object.getAttribute('data-kind');
    if (!externalId || externalId.length > 256 || !versionId || versionId.length > 256 || (o.kind ? kind !== o.kind : !o.kinds?.includes(kind)) || (o.externalId && externalId !== o.externalId)
      || (o.versionId && versionId !== o.versionId)) return { error: 'stale' };
    if (o.phase === 'reply') {
      const queries = all('user-query');
      if (queries.length !== 1 || all('model-response').length !== 1
        || queries[0].innerText.trim() !== o.prompt.trim()
        || !object.closest('model-response,canvas-panel,studio-panel')) return { error: 'stale' };
    }
    // Only read the native object's exposed content. Never run an app, open a
    // share dialog, navigate a result link or fetch a cross-origin resource.
    const content = only('[data-artifact-content]', object)?.textContent;
    const rows = all('[data-item-id]', object).map(item => ({
      id: item.getAttribute('data-item-id'),
      text: only('[data-item-text]', item)?.innerText,
      answer: only('[data-item-answer]', item)?.innerText,
      type: item.getAttribute('data-question-type'),
      options: all('[data-option]', item).map(el => el.innerText),
      image: only('img[data-page-image]', item)?.getAttribute('src'),
    }));
    const download = only('a[download][data-native-export]', object);
    const href = download?.getAttribute('href') || '';
    let safeDownload = false;
    try {
      const target = new URL(href, location.href);
      safeDownload = Boolean(href) && target.origin === location.origin && !target.username && !target.password
        && (target.protocol === 'https:' || target.protocol === 'blob:');
    } catch {}
    const downloadable = Boolean(download && enabled(download) && safeDownload
      && download.getAttribute('data-format') === 'pdf');
    if ((content?.length ?? 0) > 512 * 1024 || rows.length > 200 || JSON.stringify(rows).length > 800000) return { error: 'unsafe' };
    if (!onTarget() || object !== only(o.objectSelector)) return { error: 'stale' };
    return { externalId, versionId, kind, content, rows, downloadable };
  }
  const current = model?.innerText.trim();
  if (!editor || !enabled(model) || !o.model || (current === '自动' ? 'Auto' : current) !== o.model || objects.length
    || !Number.isFinite(o.deadline) || Date.now() >= o.deadline || all('user-query,model-response,button.stop-button').length
    || all('[data-test-id="selected-tool-chip"]').length > 1) return { error: 'unsafe' };
  const selected = only('[data-test-id="selected-tool-chip"]');
  const selectedMode = label(selected);
  if (o.phase === 'probe') {
    if (editor.innerText.trim() || selected) return { error: 'unsafe' };
    const area = editor.closest('input-area-v2,input-area,form');
    if (!area) return { error: 'unsafe' };
    if (all('[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]').some(x => label(x) === o.mode)) return { opened: true };
    const menus = all('button', area).filter(x => ['上传和工具', 'Tools', '工具'].includes(label(x)));
    if (menus.length > 1) return { error: 'model' };
    const menu = menus[0] ?? only('button[data-test-id="tools-menu-button"]', area);
    if (!enabled(menu) || menu.ariaExpanded === 'true') return { error: 'model' };
    menu.click();
    return { opened: true };
  }
  if (o.phase === 'compose' && !selected) {
    const choices = all('[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]').filter(x => label(x) === o.mode);
    if (choices.length !== 1 || choices[0].getAttribute('aria-checked') === 'true' || !enabled(choices[0]) || editor.innerText.trim()) return { error: 'model' };
    choices[0].click();
    return { selected: true };
  }
  if (selectedMode !== o.mode || !onTarget()) return { error: 'model' };
  if (o.phase === 'compose') {
    if (editor.innerText.trim()) return { error: 'unsafe' };
    editor.focus({ preventScroll: true });
    if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
    return { composed: true };
  }
  if (o.phase === 'submit') {
    const area = editor.closest('input-area-v2,input-area,form');
    const send = area && only('button.send-button,button[aria-label="Send"],button[aria-label="发送"]', area);
    if (!enabled(send) || !/^(发送|发送提示|发送消息|Send|Send message|Submit|Submit prompt)$/i.test(label(send))
      || editor.innerText.trim() !== o.prompt.trim() || Date.now() >= o.deadline) return { error: 'unsafe' };
    const rect = send.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !send.contains(hit)) return { error: 'unsafe' };
    send.click();
    return { submitted: true };
  }
  return { error: 'unsafe' };
}

export function validateStudio(ctx, operations, allowed) {
  const { account, name, input } = ctx;
  if (account.enabled !== true || !/^[a-f0-9]{64}$/.test(account.identity)
    || !operations.includes(input.operation) || !account.verified?.[name]?.includes(input.operation)
    || (input.accountId && input.accountId !== account.id)) throw new BrowserError('Studio operation unavailable.', 403);
  for (const key of Object.keys(input)) {
    if (!['operation', 'accountId', 'requestId', ...allowed].includes(key)) {
      throw new BrowserError('Unsupported native Studio option: ' + key, 400);
    }
  }
}

export async function createStudio(ctx, spec) {
  const { account, input, page, signal, model, deadline } = ctx;
  const base = route(account, 'app');
  const prompt = input.prompt.replace(/\r\n/g, '\n');
  const common = { ...spec, identity: account.identity, model, prompt, deadline, path: base };
  const read = (phase, extra) => readPage(page, studioPage, signal, { ...common, phase, ...extra });
  if (!input.requestId || !model || (input.model && input.model !== model) || !(deadline > Date.now()) || page.path !== base)
    throw new BrowserError('Studio preflight expired or model mismatch.');
  const authorizeSelection = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new BrowserError('Studio preflight expired.');
    const allowed = (ctx.beforePrepare ?? ctx.beforeSend)();
    if (allowed === false || allowed?.then) throw new BrowserError('Studio authorization changed.', 403);
  };
  if (!(await read('probe', { beforeDispatch: authorizeSelection })).opened
    || !(await read('compose', { beforeDispatch: authorizeSelection, waitFor: '[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]' })).selected
    || !(await read('compose', { waitFor: '[data-test-id="selected-tool-chip"]' })).composed)
    throw new BrowserError('Native Studio mode unavailable.');
  const submitted = await read('submit', { beforeDispatch() {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new BrowserError('Studio preflight expired.');
    const allowed = ctx.beforeSend();
    if (allowed === false || allowed?.then) throw new BrowserError('Studio authorization changed.', 403);
    signal.throwIfAborted();
    ctx.markAttempt();
  } });
  if (!submitted.submitted) throw new BrowserError('Studio submission could not be confirmed.');
  let externalConversationId;
  let previous;
  const stopAt = Date.now() + 120000;
  while (!signal.aborted && Date.now() < stopAt) {
    await delay(400, null, { signal });
    const path = await page.evaluate('location.origin === "https://gemini.google.com" ? location.pathname : null',
      signal, undefined, 'conversation-path');
    if (path === base && !externalConversationId) continue;
    if (!path?.startsWith(base + '/') || !chatId(path.slice(base.length + 1)))
      throw new BrowserError('Unknown Studio conversation.');
    const id = path.slice(base.length + 1);
    if (externalConversationId && externalConversationId !== id) throw new BrowserError('Studio conversation changed.');
    const result = await read('reply', { path });
    if (!externalConversationId) {
      externalConversationId = id;
      ctx.onConversation?.(id);
    }
    if (result.waiting) { previous = undefined; continue; }
    const key = JSON.stringify(result);
    if (key === previous) return { ...result, externalConversationId };
    previous = key;
  }
  throw new BrowserError('Studio operation interrupted.');
}

export async function readStudio(ctx, spec) {
  const { input, session, account, signal } = ctx;
  if (!chatId(input.externalConversationId) || !input.externalId)
    throw new BrowserError('Missing native Studio object binding.', 400);
  const path = route(account, 'app', input.externalConversationId);
  const page = await session.page(path, signal);
  const result = await readPage(page, studioPage, signal, {
    ...spec, identity: account.identity, path, phase: 'read', externalId: input.externalId, versionId: input.versionId,
    waitFor: spec.objectSelector,
  });
  if (result.waiting || result.externalId !== input.externalId || (input.versionId && result.versionId !== input.versionId))
    throw new BrowserError('Native Studio object incomplete or unavailable.');
  return { ...result, externalConversationId: input.externalConversationId };
}

export function artifact(ctx, filename, mimeType, bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 16 * 1024 * 1024)
    throw new BrowserError('Native Studio artifact empty or exceeds supported size.');
  return { path: ctx.writeArtifact(filename, bytes), filename, mimeType, sizeBytes: bytes.length };
}
