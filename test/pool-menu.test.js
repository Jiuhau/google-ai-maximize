import test from 'node:test';
import assert from 'node:assert/strict';
import { findPage } from '../src/gemini/features/find-page.js';
import { mediaPage } from '../src/gemini/features/media-workflow.js';
import { studioPage } from '../src/gemini/features/studio-native.js';

function composer(label, options = {}) {
  let open = false, chosen = false;
  const events = [];
  const element = (innerText, extra = {}) => ({ innerText, closest: () => null, getAttribute: () => null, ...extra });
  const area = {};
  const model = element('自动');
  const editor = element('', { closest: () => area });
  const entry = element('', { ariaLabel: '上传和工具', get ariaExpanded() { return String(open); },
    click() { open = true; events.push('open'); } });
  // Preserve the dynamic property after the fixture object is constructed.
  Object.defineProperty(entry, 'ariaExpanded', { get: () => String(open) });
  const item = element('', { ariaLabel: label,
    getAttribute: key => key === 'aria-checked' ? 'false' : null,
    click() { chosen = !options.noChip; open = false; events.push('select'); } });
  const chip = element(label);
  const all = (selector, root) => {
    if (selector.startsWith('.selected-tool') || selector === '[data-test-id="selected-tool-chip"]') return chosen ? [chip] : [];
    if (selector.includes('[role=menuitemcheckbox]')) return open ? [item] : [];
    if (selector === 'button' && root === area) return [entry];
    return [];
  };
  return { events, run(page, phase, extra = {}) {
    return page({ all, only: (selector, root) => selector.includes('ql-editor') ? editor
      : selector.includes('bard-mode-menu-button') ? model
      : all(selector, root).length === 1 ? all(selector, root)[0] : null,
    onTarget: () => true, options: { phase, model: 'Auto', deadline: Date.now() + 5000, ...extra } });
  }};
}

test('Chinese search opens the actual checkbox menu and requires an independently selected mode', async () => {
  const f = composer('在 Google 上搜索');
  const extra = { search: true };
  assert.deepEqual(await f.run(findPage, 'select-search', extra), { selected: false });
  assert.deepEqual(await f.run(findPage, 'select-search', extra), { selected: false });
  assert.deepEqual(await f.run(findPage, 'select-search', extra), { selected: true });
  assert.deepEqual(f.events, ['open', 'select']);
  const missing = composer('在 Google 上搜索', { noChip: true });
  await missing.run(findPage, 'select-search', extra);
  await missing.run(findPage, 'select-search', extra);
  assert.equal((await missing.run(findPage, 'submit', extra)).error, 'model');
});

for (const label of ['制作图片', '制作视频', '制作音乐']) {
  test(label + ' opens and selects the checkbox before composing', async () => {
    const f = composer(label);
    const extra = { labels: [label], filenames: [] };
    assert.deepEqual(await f.run(mediaPage, 'probe', extra), { selected: false });
    assert.deepEqual(await f.run(mediaPage, 'probe', extra), { selected: false });
    assert.deepEqual(await f.run(mediaPage, 'probe', extra), { selected: true });
    assert.deepEqual(f.events, ['open', 'select']);
    const missing = composer(label, { noChip: true });
    await missing.run(mediaPage, 'probe', extra);
    await missing.run(mediaPage, 'probe', extra);
    assert.equal((await missing.run(mediaPage, 'submit', extra)).error, 'model');
  });
}

test('Canvas can select the native checkbox but learning tutoring does not satisfy Quiz', async () => {
  const f = composer('Canvas');
  const extra = { mode: 'Canvas', objectSelector: 'canvas-panel' };
  assert.deepEqual(await f.run(studioPage, 'probe', extra), { opened: true });
  assert.deepEqual(await f.run(studioPage, 'compose', extra), { selected: true });
  assert.deepEqual(f.events, ['open', 'select']);
  const learning = composer('学习辅导');
  assert.deepEqual(await learning.run(studioPage, 'probe', { ...extra, mode: 'Quiz' }), { opened: true });
  assert.equal((await learning.run(studioPage, 'compose', { ...extra, mode: 'Quiz' })).error, 'model');
  assert.deepEqual(learning.events, ['open']);
});
