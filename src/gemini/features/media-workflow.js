import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, chatId, route } from '../browser/session.js';
import { readPage } from '../browser/dom.js';
import { inspectMedia, maxMediaBytes } from './media-bytes.js';

const fail = (message, status = 422) => { throw new BrowserError(message, status); };
const config = {
  'gemini.image': { kind: 'image', labels: ['Create images', '制作图片', '生成图片', '创建图片'], download: ['Download image', '下载图片', 'Download full size image', '下载完整尺寸图片'] },
  'gemini.video': { kind: 'video', labels: ['Create videos', '制作视频', '生成视频', '创建视频'], download: ['Download video', '下载视频'] },
  'gemini.music': { kind: 'audio', labels: ['Create music', '制作音乐', '生成音乐', '创作音乐'], download: ['Download audio', 'Download music', '下载音频', '下载音乐'] },
  'gemini.podcast': { kind: 'audio', labels: ['Audio Overview', '音频概览'], download: ['Download audio', '下载音频'] },
};

// Entirely self-contained for readPage serialization. Native controls must be
// unique, visible and in the correct composer or response.
export async function mediaPage({ all, only, options: o, onTarget }) {
  const label = el => (el.ariaLabel || el.innerText || '').trim();
  const exact = (elements, labels) => elements.filter(el => labels.includes(label(el)));
  const enabled = el => el && !el.disabled && el.ariaDisabled !== 'true' && !el.closest('[inert],[aria-hidden=true]');
  const editor = only('rich-textarea .ql-editor[contenteditable=true]');
  const mode = only('button[data-test-id="bard-mode-menu-button"]');
  if (!editor || !enabled(mode) || (mode.innerText.trim() === '自动' ? 'Auto' : mode.innerText.trim()) !== o.model) return { error: 'model' };
  const blocked = all('[role=dialog],[role=alert],[role=alertdialog],[data-test-id="quota-banner"],.error-message')
    .some(el => el.innerText.trim()) || all('input-area, input-area-v2, .banner, .notification').some(el =>
      /额外用量|达到限额|付费|购买|扣费|升级|积分|充值|extra usage|upgrade|out of credits|payment|buy credits|limit reached/i
        .test(el.innerText.replace(editor.innerText, '')));
  if (blocked || !onTarget()) return { error: 'unsafe' };
  const area = editor.closest('input-area-v2,input-area,form');
  if (!area) return { error: 'unsafe' };
  const chosen = all('.selected-tool,[data-test-id="selected-tool-chip"]', area);
  const selected = chosen.length === 1 && o.labels.includes(label(chosen[0]));
  const queries = all('user-query');
  const responses = all('model-response');
  const draft = editor.innerText.replace(/\r\n/g, '\n').trim();
  const attachments = all('.attachment-chip,.file-preview', area);
  const names = attachments.map(item => {
    const inner = item.querySelector('[data-test-id="attachment-name"]');
    return (inner?.innerText || item.getAttribute('title') || item.innerText).trim();
  });
  const uploaded = attachments.every(item => /^(complete|completed|uploaded|ready)$/i.test(item.getAttribute('data-upload-state') ?? item.getAttribute('data-state') ?? ''));
  const bound = names.length === o.filenames.length && o.filenames.every(name => names.filter(value => value === name).length === 1);
  const variant = !o.variant || exact(all('[role=radio][aria-checked=true],button[aria-pressed=true]', area), o.variant).length === 1;

  if (o.phase === 'reply') {
    if (draft || queries.length > 1 || responses.length > 1) return { error: 'stale' };
    if (!queries.length || !responses.length) return { waiting: true };
    const query = queries[0], response = responses[0];
    if (!(query.compareDocumentPosition(response) & Node.DOCUMENT_POSITION_FOLLOWING)) return { error: 'stale' };
    const texts = all('.query-text,.query-text-line,user-query-content', query);
    if (o.prompt && ![query, ...texts].some(el => el.innerText.trim() === o.prompt)) return { error: 'stale' };
    if (o.filenames.some(name => !all('.attachment-chip,.file-preview,[data-test-id="attachment-name"]', query)
      .some(el => label(el) === name || el.getAttribute('title') === name))) return { error: 'stale' };
    if (!selected || !variant) return { error: 'model' };
    if (all('[aria-busy=true],.response-streaming,.loading,button.stop-button,button[aria-label="Stop response"]').length) return { waiting: true };
    const media = all({ image: 'generated-image img', video: 'video', audio: 'audio' }[o.kind], response);
    const controls = exact(all('button[aria-label]', response), o.download);
    if (!media.length || !controls.length) return { waiting: true };
    if (media.length !== 1 || controls.length !== 1 || !enabled(controls[0])) return { error: 'unsafe' };
    const control = controls[0];
    // Never return a media URL. The browser performs the native download.
    const selector = 'model-response ' + control.tagName.toLowerCase() + '[aria-label=' + JSON.stringify(control.ariaLabel) + ']';
    if (document.querySelectorAll(selector).length !== 1 || !onTarget()) return { error: 'unsafe' };
    return { selector };
  }

  if (queries.length || responses.length) return { error: 'stale' };
  if (o.phase === 'probe') {
    if (o.deadline && Date.now() >= o.deadline) return { error: 'unsafe' };
    if (draft || attachments.length || (chosen.length && !selected)) return { error: 'unsafe' };
    if (selected) {
      if (!variant) {
        const modes = exact(all('[role=radio],button[aria-pressed]', area), o.variant);
        if (modes.length !== 1 || !enabled(modes[0])) return { error: 'model' };
        modes[0].click();
      }
      return { selected: true };
    }
    const tools = exact(all('button,[role=menuitem],[role=menuitemcheckbox],[role=option]', area), o.labels);
    const menuOptions = exact(all('[role=menu] [role=menuitem],[role=menuitemcheckbox],[role=listbox] [role=option]'), o.labels);
    const candidates = [...new Set([...tools, ...menuOptions])];
    if (!candidates.length) {
      const menus = exact(all('button', area), ['Tools', '工具', '上传和工具']);
      if (menus.length !== 1 || !enabled(menus[0]) || menus[0].ariaExpanded === 'true') return { error: 'model' };
      menus[0].click();
      return { selected: false };
    }
    if (candidates.length !== 1 || !enabled(candidates[0]) || candidates[0].getAttribute('aria-checked') === 'true') return { error: 'model' };
    candidates[0].click();
    return { selected: false };
  }
  if (!selected || !variant) return { error: 'model' };
  if (o.phase === 'read') {
    if (draft) return { error: 'unsafe' };
    if (o.checkAssets) {
      if (names.some(name => !o.filenames.includes(name))) return { error: 'unsafe' };
      return { ready: bound && uploaded && !all('[aria-busy=true],.uploading,.loading', area).length };
    }
    if (attachments.length) return { error: 'unsafe' };
    if (!o.filenames.length) return { ready: true };
    const selector = 'input-area-v2 input[type=file],input-area input[type=file]';
    const files = document.querySelectorAll(selector);
    if (files.length !== 1 || !area.contains(files[0]) || files[0].disabled
        || (o.filenames.length > 1 && !files[0].multiple)) return { error: 'unsafe' };
    return { ready: true, upload: selector };
  }
  if (!bound || !uploaded || (o.deadline && Date.now() >= o.deadline)) return { error: 'unsafe' };
  if (o.phase === 'compose') {
    if (draft) return { error: 'unsafe' };
    if (o.prompt) {
      editor.focus({ preventScroll: true });
      if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
    }
    return { composed: true };
  }
  if (o.phase === 'submit') {
    const send = exact(all('button.send-button,button[aria-label="Send"],button[aria-label="发送"]', area), ['Send', 'Send message', '发送', '发送消息']);
    if (draft !== o.prompt || send.length !== 1 || !enabled(send[0])) return { error: 'unsafe' };
    const rect = send[0].getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !send[0].contains(hit) || !onTarget()) return { error: 'unsafe' };
    send[0].click();
    return { submitted: true };
  }
  return { error: 'unsafe' };
}

async function prepare(ctx, operations) {
  const { account, name, input, page, model, signal, deadline } = ctx;
  if (!config[name] || !operations.includes(input.operation) || account.enabled !== true
      || !account.verified?.[name]?.includes(input.operation) || !/^[0-9a-f]{64}$/.test(account.identity)
      || (input.accountId && input.accountId !== account.id)) fail('Native media operation unavailable.', 403);
  if (!Number.isFinite(deadline) || deadline <= Date.now() || !model || (input.model && input.model !== model)
      || typeof page.download !== 'function' || typeof ctx.beforeSend !== 'function'
      || typeof ctx.markAttempt !== 'function' || typeof ctx.writeArtifact !== 'function'
      || typeof ctx.onConversation !== 'function') fail('Native media prerequisites unavailable.', 503);
  const fields = ['accountId', 'requestId', 'operation', 'model', 'prompt'];
  let refs = [], variant;
  if (name === 'gemini.image' && input.operation === 'edit') { fields.push('imageRef'); refs = [input.imageRef]; }
  if (name === 'gemini.image' && input.operation === 'blend') { fields.push('imageRefs'); refs = input.imageRefs; }
  if (name === 'gemini.video') { fields.push('imageRefs'); refs = input.imageRefs ?? []; }
  if (name === 'gemini.music') variant = input.operation === 'song' ? ['Song', '歌曲'] : ['Instrumental', '纯音乐'];
  if (name === 'gemini.podcast') { fields.push('inputRefs'); refs = input.inputRefs ?? []; }
  if (Object.keys(input).some(key => !fields.includes(key))) fail('Requested media option or version is unsupported.');
  if (!input.requestId || (!input.prompt?.trim() && name !== 'gemini.podcast')
      || (name === 'gemini.podcast' && !refs.length) || (input.operation === 'blend' && refs.length < 2)
      || refs.length > 4 || new Set(refs).size !== refs.length) fail('Invalid media inputs.');
  if (refs.length && (typeof page.upload !== 'function' || typeof ctx.readAsset !== 'function')) fail('Native asset upload unavailable.');
  const assets = [];
  for (const ref of refs) {
    signal.throwIfAborted();
    const asset = await ctx.readAsset(ref);
    if (!asset || !/^[\p{L}\p{N}_. -]{1,120}$/u.test(asset.filename) || asset.filename.startsWith('.')
        || !Buffer.isBuffer(asset.bytes) || !asset.bytes.length || asset.bytes.length > maxMediaBytes
        || assets.some(previous => previous.filename === asset.filename)) fail('Invalid or ambiguous asset.');
    if (name === 'gemini.podcast') {
      if (asset.mimeType !== 'text/plain' || !/\.txt$/i.test(asset.filename) || asset.bytes.includes(0)) fail('Only plain text podcast sources are supported.');
      try { new TextDecoder('utf-8', { fatal: true }).decode(asset.bytes); } catch { fail('Unreadable source text.'); }
    } else {
      inspectMedia(asset.bytes, 'image', asset.mimeType);
      if (!/\.png$/i.test(asset.filename)) fail('Image filename mismatch.');
    }
    assets.push({ filename: asset.filename, mimeType: asset.mimeType, bytes: asset.bytes });
  }
  if (assets.reduce((total, asset) => total + asset.bytes.length, 0) > maxMediaBytes) fail('Asset limit exceeded.');
  return { assets, refs, variant };
}

export async function executeMedia(ctx, operations) {
  const { account, input, name, page, signal, model, deadline } = ctx;
  const { assets, refs, variant } = await prepare(ctx, operations);
  const base = route(account, 'app');
  const common = { ...config[name], identity: account.identity, model, variant,
    prompt: (input.prompt ?? '').replace(/\r\n/g, '\n').trim(), filenames: assets.map(asset => asset.filename) };
  const read = (phase, options = {}) => readPage(page, mediaPage, signal, { ...common, path: base, phase, ...options });
  const authorize = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) fail('Media preflight expired.', 503);
    const allowed = (ctx.beforePrepare ?? ctx.beforeSend)();
    if (allowed === false || allowed?.then) fail('Media authorization changed.', 403);
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    if ((await read('probe', { beforeDispatch: authorize, deadline })).selected) break;
    await delay(250, null, { signal });
  }
  const ready = await read('read');
  if (Date.now() >= deadline || !ready.ready) fail('Native media mode unavailable.');
  if (assets.length) {
    if (!ready.upload) fail('Native asset binding unavailable.');
    authorize();
    await page.upload(ready.upload, assets, signal);
    let bound = false;
    while (Date.now() < deadline) {
      if ((await read('read', { checkAssets: true })).ready) { bound = true; break; }
      await delay(200, null, { signal });
    }
    if (!bound) fail('Native asset binding expired.');
  }
  const composed = await read('compose', { deadline });
  if (!composed.composed) fail('Native composer unavailable.');
  const submitted = await read('submit', { deadline, beforeDispatch() {
    if (Date.now() >= deadline) fail('Media preflight expired.', 503);
    signal.throwIfAborted();
    const allowed = ctx.beforeSend();
    if (allowed === false || allowed?.then) fail('Media authorization changed.', 403);
    ctx.markAttempt();
  } });
  if (!submitted.submitted) fail('Media submission unconfirmed.', 503);
  let externalConversationId;
  let boundConversation = false;
  for (let i = 0; i < 180; i++) {
    signal.throwIfAborted();
    if (!externalConversationId) {
      const path = await page.evaluate('location.origin === "https://gemini.google.com" && !location.search && !location.hash ? location.pathname : null', signal, undefined, 'conversation-path');
      if (path === base) { await delay(500, null, { signal }); continue; }
      if (!path?.startsWith(base + '/') || !chatId(path.slice(base.length + 1))) fail('Unexpected media conversation.', 503);
      externalConversationId = path.slice(base.length + 1);
    }
    const options = { path: route(account, 'app', externalConversationId) };
    const reply = await read('reply', options);
    if (!boundConversation) {
      ctx.onConversation(externalConversationId);
      boundConversation = true;
    }
    if (reply.waiting) { await delay(1000, null, { signal }); continue; }
    if (!reply.selector || (await read('reply', options)).selector !== reply.selector) fail('Media result changed.');
    signal.throwIfAborted();
    const bytes = await page.download(reply.selector, signal);
    signal.throwIfAborted();
    const metadata = inspectMedia(bytes, config[name].kind);
    if ((await read('reply', options)).selector !== reply.selector) fail('Media result changed during download.');
    const { extension, mimeType, ...details } = metadata;
    const filename = 'generated.' + extension;
    const path = ctx.writeArtifact(filename, bytes);
    return { externalConversationId, ...details, artifacts: [{ path, filename, mimeType, sizeBytes: bytes.length }],
      ...(name === 'gemini.image' ? { count: 1, lineage: refs } : {}),
      ...(name === 'gemini.video' ? { lineage: refs } : {}),
      ...(name === 'gemini.music' ? { musicType: input.operation } : {}),
      ...(name === 'gemini.podcast' ? { usedSources: refs, transcriptUnavailable: true } : {}) };
  }
  fail('Native media completion timed out.', 503);
}
