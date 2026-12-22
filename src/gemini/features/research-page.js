// Serialized into the isolated Gemini tab. These narrow selectors are a candidate
// DOM contract requiring live validation before account capability is enabled.
export function researchPage({ all, only, onTarget, options: o }) {
  const panel = only('[data-test-id="deep-research-panel"]');
  const unsafe = () => all('[role=alertdialog], [role=dialog], [data-test-id="quota-banner"], [role=alert]')
    .length > 0 || all('input-area-v2, input-area, [role=status], .banner, .notification')
    .some(el => /额外用量|达到限额|超出限额|购买|扣费|付费|积分|充值|升级|extra usage|upgrade|payment|buy credits|out of credits|limit reached/i.test(el.innerText));
  if (!onTarget() || unsafe()) return { error: 'unsafe' };
  const label = el => (el?.ariaLabel || el?.innerText || '').trim();
  const exactButton = (root, names) => {
    const matches = all('button', root).filter(el => names.includes(label(el)));
    return matches.length === 1 ? matches[0] : null;
  };
  const enabled = el => el && !el.disabled && el.ariaDisabled !== 'true' && !el.closest('[inert],[aria-hidden=true]');
  const click = el => {
    if (!enabled(el) || !onTarget() || unsafe()) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !el.contains(hit)) return false;
    el.click();
    return true;
  };
  if (o.action !== 'read' && o.action !== 'cancel') {
    const model = only('button[data-test-id="bard-mode-menu-button"]');
    const current = model?.innerText.trim();
    if (!enabled(model) || !o.model || (current === '自动' ? 'Auto' : current) !== o.model
        || !Number.isFinite(o.deadline) || Date.now() >= o.deadline) return { error: 'model' };
  }
  if (['open', 'select', 'prepare', 'plan'].includes(o.action)) {
    const names = ['Deep Research', '深度研究'];
    const mode = only('[data-test-id="selected-tool-chip"]');
    const editor = only('rich-textarea .ql-editor[contenteditable=true]');
    const area = editor?.closest('input-area-v2, input-area, form');
    if (!editor || !area || panel || all('user-query, model-response, .attachment-chip, .file-preview, button.stop-button').length
        || all('[data-test-id="selected-tool-chip"]').length > 1) return { error: 'model' };
    if (o.action === 'open' || o.action === 'select') {
      if (mode || editor.innerText.trim()) return { error: 'stale' };
      if (o.action === 'open') {
        if (all('[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]').some(x => names.includes(label(x)))) return { opened: true };
        const menus = all('button', area).filter(x => ['上传和工具', 'Tools', '工具'].includes(label(x)));
        if (menus.length > 1) return { error: 'model' };
        const menu = menus[0] ?? only('button[data-test-id="tools-menu-button"]', area);
        return menu?.ariaExpanded !== 'true' && click(menu) ? { opened: true } : { error: 'model' };
      }
      const choices = all('[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]').filter(x => names.includes(label(x)));
      return choices.length === 1 && choices[0].getAttribute('aria-checked') !== 'true' && click(choices[0]) ? { selected: true } : { error: 'model' };
    }
    if (!mode || !names.includes(label(mode))) return { error: 'model' };
    const button = exactButton(area, ['Create research plan', '创建研究计划', '制定研究计划']);
    if (!button || Date.now() >= o.deadline) return { error: 'unsafe' };
    if (o.action === 'prepare') {
      if (editor.innerText.trim()) return { error: 'stale' };
      editor.focus({ preventScroll: true });
      if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
      return { prepared: true };
    }
    if (editor.innerText.trim() !== o.prompt || !click(button)) return { error: 'unsafe' };
    return { submitted: true };
  }
  if (!panel) return { error: 'model' };
  if (o.topicPrompt !== undefined) {
    const question = only('user-query');
    if (!question || question.innerText.trim() !== o.topicPrompt) return { error: 'stale' };
  }
  const state = panel.getAttribute('data-research-state');
  const externalId = panel.getAttribute('data-research-id');
  const plan = only('[data-test-id="research-plan"]', panel);
  const report = only('[data-test-id="research-report"]', panel);
  const planText = plan?.innerText.trim() || null;
  const planId = plan?.getAttribute('data-plan-id') || null;
  const reportText = report?.innerText.trim() || null;
  const sources = all('[data-test-id="research-source"] a[href]', panel).map(a => ({
    sourceId: a.closest('[data-test-id="research-source"]').getAttribute('data-source-id'),
    title: a.innerText.trim(), url: a.href,
  }));
  const citations = report ? all('[data-source-id][data-test-id="research-citation"]', report).map(el => ({
    answerSpan: el.innerText.trim(), sourceId: el.getAttribute('data-source-id'),
  })) : [];
  const snapshot = { externalId, state, planId, planText, reportText, sources, citations };
  if (o.action === 'read') return snapshot;
  if (JSON.stringify(snapshot) !== JSON.stringify(o.snapshot) || Date.now() >= o.deadline) return { error: 'stale' };
  if (o.action === 'edit') {
    const editor = only('[data-test-id="research-plan-edit"] [contenteditable=true]', panel);
    if (!editor || editor.innerText.trim()) return { error: 'unsafe' };
    editor.focus({ preventScroll: true });
    if (!document.execCommand('insertText', false, o.prompt)) return { error: 'unsafe' };
    return { prepared: true };
  }
  const labels = {
    revisePlan: ['Update research plan', '更新研究计划'],
    confirmPlan: ['Start research', '开始研究'],
    cancel: ['Cancel research', '取消研究'],
  };
  if (!Object.hasOwn(labels, o.action)) return { error: 'unsafe' };
  if (o.action === 'revisePlan') {
    const editor = only('[data-test-id="research-plan-edit"] [contenteditable=true]', panel);
    if (!editor || editor.innerText.trim() !== o.prompt) return { error: 'stale' };
  }
  const button = exactButton(panel, labels[o.action]);
  return click(button) ? { submitted: true } : { error: 'unsafe' };
}
