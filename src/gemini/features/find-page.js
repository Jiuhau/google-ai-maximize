// Page selectors are capability candidates and must be verified against the live app before enabling.
export async function findPage({ all, only, onTarget, options: o }) {
  const editor = only('rich-textarea .ql-editor[contenteditable=true]');
  const mode = only('button[data-test-id="bard-mode-menu-button"]');
  const area = editor?.closest('input-area-v2, input-area, form');
  if (!editor || !mode || !area || mode.disabled) return { error: 'pending' };
  const label = mode.innerText.trim();
  const model = /^(自动|Auto)$/i.test(label) ? 'Auto' : label;
  if (model !== o.model) return { error: 'model' };
  const queries = all('user-query');
  const responses = all('model-response');
  const last = responses.at(-1);
  const body = last && only('message-content .markdown', last);
  const text = body?.innerText.trim();
  const count = responses.length;
  const draft = editor.innerText.replace(/\r\n/g, '\n').trim();
  const toolLabel = el => (el.ariaLabel || el.innerText || '').trim();
  const searchNames = ['在 Google 上搜索', 'Search Google', 'Search on Google'];
  const selectedTools = () => all('.selected-tool,[data-test-id="selected-tool-chip"]', area);
  const searchSelected = () => selectedTools().length === 1 && searchNames.includes(toolLabel(selectedTools()[0]));
  const blocked = () => all('[role=dialog],[role=alert],[data-test-id="quota-banner"]').length
    || (selectedTools().length && !(o.search && searchSelected()))
    || all('input-area-v2,input-area,[role=status],.banner,.notification').some(x =>
      /额外用量|达到限额|付费|购买|扣费|升级|积分|充值|超出限额|extra usage|upgrade|out of credits|payment|buy credits|limit reached/i.test(x.innerText.replace(editor.innerText, '')));
  const busy = () => all('[role=progressbar],[aria-busy=true],.uploading,.loading,.response-streaming,button.stop-button,button[aria-label="Stop response"],button[aria-label="停止回答"]').length;
  const chips = root => all('.attachment-chip,.file-preview,[data-test-id="attachment-chip"]', root)
    .filter(x => !x.parentElement.closest('.attachment-chip,.file-preview,[data-test-id="attachment-chip"]'));
  const matchesFile = root => {
    const items = chips(root);
    return items.length === 1 && [items[0].innerText.trim(), items[0].getAttribute('aria-label'),
      items[0].getAttribute('title'), ...all('[title]', items[0]).map(x => x.title)].includes(o.filename);
  };
  const uploadSelector = 'input-area-v2 input[type=file], input-area input[type=file]';
  if (!onTarget() || blocked()) return { error: 'unsafe' };
  let turnId;
  if (text) {
    const key = JSON.stringify([location.pathname, count, last.getAttribute('data-response-id') || null, text]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    turnId = 'sha256:' + Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, '0')).join('');
  }
  if (!onTarget() || editor !== only('rich-textarea .ql-editor[contenteditable=true]') ||
      mode.innerText.trim() !== label || blocked() || (body && body.innerText.trim() !== text)) return { error: 'stale' };
  if (o.phase === 'reply') {
    if (busy() || draft || count === o.before || queries.length === o.before || !text) return { waiting: true };
    const question = queries.at(-1);
    const exact = [question, ...question.querySelectorAll('.query-text,.query-text-line,user-query-content,p,span,div')]
      .some(x => x.innerText.trim() === o.prompt.trim());
    if (count !== o.before + 1 || queries.length !== count || !exact ||
        !(question.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING)) return { error: 'stale' };
    const actions = last.closest('conversation-container,.conversation-container') ?? last;
    if (!all('button', actions).some(x => !x.disabled && !x.closest('user-query') &&
        /复制|Copy|Good response|Bad response|好回答|重新生成|Regenerate/.test(x.ariaLabel))) return { waiting: true };
    if (o.filename && !matchesFile(question)) return { error: 'unsafe' };
    if (!o.search) return { text, turnId, model, attachment: o.filename };
    // Native grounding container and citation components must agree on the URL.
    // Do not trust ordinary markdown links or model-generated footnotes.
    const sourcePanels = all('source-list,grounding-sources,[data-test-id="grounding-sources"]', last);
    const sources = sourcePanels.flatMap(panel => all('a[href]', panel).map(a => ({
      url: a.href, title: a.innerText.trim() || a.title,
    })));
    const citations = all('inline-citation a[href],grounding-citation a[href],[data-test-id="inline-citation"] a[href]', body)
      .map(a => ({ url: a.href, answerSpan: a.closest('p,li')?.innerText.trim() }));
    return { text, turnId, model, sources, citations };
  }
  if (Date.now() >= o.deadline || count !== queries.length || turnId !== o.expectedTurnId ||
      (o.expectedTurnId ? !text || !queries.some(query => matchesFile(query) && query.innerText.includes(o.assetKey)) : count !== 0)) return { error: 'stale' };
  if (o.phase === 'select-search') {
    if (!o.search || draft || busy() || chips(area).length) return { error: 'unsafe' };
    if (searchSelected()) return { selected: true };
    const choices = all('[role=menuitemcheckbox],[role=menuitemradio],[role=menuitem]').filter(x => searchNames.includes(toolLabel(x)));
    const menus = all('button', area).filter(x => ['上传和工具', 'Tools', '工具'].includes(toolLabel(x)));
    const control = choices.length === 1 ? choices[0] : !choices.length && menus.length === 1 && menus[0].ariaExpanded !== 'true' ? menus[0] : null;
    if (!control || control.disabled || control.ariaDisabled === 'true' || control.getAttribute('aria-checked') === 'true'
      || control.closest('[inert],[aria-hidden=true]') || !onTarget()) return { error: 'model' };
    control.click();
    return { selected: false };
  }
  if (o.search && !searchSelected() && o.phase !== 'preflight') return { error: 'model' };
  if (o.phase === 'preflight') {
    if (draft || busy() || chips(area).length) return { error: 'unsafe' };
    const inputs = [...document.querySelectorAll(uploadSelector)];
    const upload = inputs.length === 1 && area.contains(inputs[0]) && !inputs[0].disabled;
    return { count, priorText: o.expectedTurnId ? text : undefined, uploadSelector: upload ? uploadSelector : undefined };
  }
  if (o.phase === 'upload-status') {
    if (draft || chips(area).length > 1) return { error: 'unsafe' };
    const chip = chips(area)[0];
    const status = chip?.getAttribute('data-upload-state') ?? chip?.getAttribute('data-state');
    if (/^(error|failed|rejected)$/i.test(status ?? '') || /upload failed|上传失败/i.test(chip?.innerText ?? '')) return { error: 'unsafe' };
    return { ready: matchesFile(area) && !busy() && /^(complete|completed|uploaded|ready)$/i.test(status ?? '') };
  }
  const chip = chips(area)[0];
  const ready = o.filename ? matchesFile(area) && /^(complete|completed|uploaded|ready)$/i.test(chip?.getAttribute('data-upload-state') ?? chip?.getAttribute('data-state') ?? '') : chips(area).length === 0;
  if (!ready || busy()) return { error: 'unsafe' };
  if (o.phase === 'compose') {
    if (draft) return { error: 'unsafe' };
    editor.focus({ preventScroll: true });
    if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
    return { count };
  }
  if (o.phase === 'submit') {
    const send = only('button.send-button,button[aria-label="发送"],button[aria-label="Send"]', area);
    if (!send || send.disabled || send.ariaDisabled === 'true' || count !== o.before || draft !== o.prompt.trim() ||
        !/^(发送|发送提示|发送消息|Send|Send message|Submit|Submit prompt)$/i.test(send.ariaLabel)) return { error: 'unsafe' };
    const rect = send.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !send.contains(hit)) return { error: 'unsafe' };
    send.click();
    return { submitted: true };
  }
  return { error: 'unsafe' };
}
