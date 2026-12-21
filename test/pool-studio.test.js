import test from 'node:test';
import assert from 'node:assert/strict';
import { execute as canvas } from '../src/gemini/features/canvas.js';
import { execute as slides } from '../src/gemini/features/slides.js';
import { execute as learning } from '../src/gemini/features/learning.js';
import { studioPage } from '../src/gemini/features/studio-native.js';

const identity = 'a'.repeat(64);
function pdfFixture() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = pdf.length;
  pdf += 'xref\n0 4\n0000000000 65535 f \n';
  for (const offset of offsets) pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(pdf + 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}
function fixture(name, operation, result, options = {}) {
  const events = [];
  let composes = 0;
  const page = {
    path: '/app',
    async evaluate(expression, signal, beforeDispatch, phase) {
      events.push(phase);
      if (phase === 'conversation-path') return '/app/remote-chat';
      beforeDispatch?.();
      const reply = {
        probe: { opened: true },
        compose: phase === 'compose' && ++composes === 1 ? { selected: true } : { composed: true },
        submit: { submitted: true },
        reply: result,
        read: result,
      }[phase];
      if (phase === 'probe') composes = 0;
      if (options.errorPhase === phase) return { identity, error: 'model' };
      return { identity, ...reply };
    },
    async download(selector) {
      events.push('download');
      assert.match(selector, /slides-panel.*data-native-export/);
      return options.bytes ?? pdfFixture();
    },
  };
  return {
    events, page, session: { page: async path => { assert.equal(path, '/app/remote-chat'); return page; } },
    account: { id: 'local', enabled: true, browser: 'test', identity, verified: { [name]: [operation] } },
    name, input: { operation, requestId: 'test', prompt: 'example' },
    signal: AbortSignal.timeout(5000), model: 'Pro', deadline: Date.now() + 4000,
    beforeSend() { events.push('authorize'); },
    markAttempt() { events.push('attempt'); },
    onConversation(id) { assert.equal(id, 'remote-chat'); events.push('bind'); },
    writeArtifact(filename, bytes) { assert.ok(Buffer.isBuffer(bytes)); events.push('artifact'); return '/virtual/' + filename; },
  };
}
const native = { externalId: 'actual-object', versionId: 'native-version', kind: 'code', content: 'const n = 1;', rows: [] };

test('create Canvas binds real object and saves source once', async () => {
  const ctx = fixture('gemini.canvas', 'create', native);
  ctx.input.kind = 'code';
  const result = await canvas(ctx);
  assert.equal(result.externalId, native.externalId);
  assert.equal(result.content, native.content);
  assert.equal(result.artifacts[0].sizeBytes, Buffer.byteLength(native.content));
  assert.deepEqual(ctx.events.filter(e => ['authorize', 'attempt', 'bind', 'artifact'].includes(e)),
    ['authorize', 'authorize', 'authorize', 'attempt', 'bind', 'artifact']);
});

test('unsupported option, unverified account, mode denial and authorization denial do not submit', async () => {
  for (const condition of ['option', 'verification', 'mode', 'authorization']) {
    const ctx = fixture('gemini.canvas', 'create', native, { errorPhase: condition === 'mode' ? 'compose' : '' });
    ctx.input.kind = 'code';
    if (condition === 'option') ctx.input.language = 'en';
    if (condition === 'verification') ctx.account.verified = {};
    if (condition === 'authorization') ctx.beforeSend = () => false;
    await assert.rejects(canvas(ctx));
    assert.ok(!ctx.events.includes('attempt'));
  }
});

test('ordinary chat response cannot pass native object extraction', async () => {
  const result = await studioPage({
    all: () => [], only: () => null, onTarget: () => true,
    options: { phase: 'reply', objectSelector: 'canvas-panel', kind: 'code' },
  });
  assert.deepEqual(result, { waiting: true });
});

test('read Canvas uses stored binding and does not mark attempt', async () => {
  const ctx = fixture('gemini.canvas', 'get', native);
  ctx.input = { operation: 'get', canvasId: 'local-object', externalId: native.externalId,
    externalConversationId: 'remote-chat', versionId: native.versionId };
  const result = await canvas(ctx);
  assert.equal(result.versionId, native.versionId);
  assert.deepEqual(ctx.events, ['read', 'artifact']);
});

test('Studio accepts the probe’s Chinese Auto label only with the right tool and no cost warning', async () => {
  let opens = 0;
  const editor = { innerText: '', closest: () => ({}) };
  const model = { ariaLabel: '选择模型', innerText: '自动', closest: () => null };
  const menu = { closest: () => null, click() { opens++; } };
  const options = { phase: 'probe', model: 'Auto', objectSelector: 'canvas-panel', deadline: Date.now() + 5000 };
  for (const fault of ['cost', 'multiple', 'expired', 'mode', 'none']) {
    const all = selector => {
      if (fault === 'cost' && selector.includes('.banner')) return [{ innerText: '超出限额，请充值' }];
      if (fault === 'multiple' && selector.includes('selected-tool-chip')) return [{}, {}];
      return [];
    };
    const only = selector => selector.includes('ql-editor') ? editor : selector.includes('bard-mode') ? model
      : selector.includes('tools-menu') ? menu : null;
    const result = await studioPage({ all, only, onTarget: () => true,
      options: { ...options, ...(fault === 'expired' && { deadline: 0 }), ...(fault === 'mode' && { model: 'Pro' }) } });
    assert.deepEqual(result, fault === 'none' ? { opened: true } : { error: 'unsafe' });
  }
  assert.equal(opens, 1);
});

test('read rejects mismatched native objects and versions before download or artifact writes', async () => {
  for (const [tool, execute, key] of [['canvas', canvas, 'canvasId'], ['slides', slides, 'presentationId']]) {
    for (const badField of ['externalId', 'versionId']) {
      const result = tool === 'canvas' ? native :
        { ...native, kind: 'slides', rows: [{ id: 'slide', text: 'Title' }], downloadable: true };
      const ctx = fixture('gemini.' + tool, 'get', result);
      ctx.input = { operation: 'get', [key]: 'local', externalConversationId: 'remote-chat',
        externalId: native.externalId, versionId: native.versionId, [badField]: 'different' };
      await assert.rejects(execute(ctx), /unavailable/);
      assert.deepEqual(ctx.events, ['read']);
    }
  }
});

test('slides require a native deck and PDF download', async () => {
  const deck = { ...native, kind: 'slides', rows: [{ id: 'slide-1', text: 'Title' }], downloadable: true };
  const ctx = fixture('gemini.slides', 'create', deck);
  const result = await slides(ctx);
  assert.equal(result.slides[0].slideId, 'slide-1');
  assert.equal(result.artifacts[0].mimeType, 'application/pdf');
  assert.ok(ctx.events.includes('download'));
  const invalid = fixture('gemini.slides', 'create', deck, { bytes: Buffer.from('not a pdf') });
  await assert.rejects(slides(invalid), /PDF/);
  assert.ok(!invalid.events.includes('artifact'));
});

test('native quiz and flashcards require exposed answers', async () => {
  const quiz = { ...native, kind: 'quiz', rows: [{ id: 'q1', text: 'Question?', type: 'singleChoice', options: ['A', 'B'], answer: 'A' }] };
  const ctx = fixture('gemini.learning', 'quiz', quiz);
  assert.equal((await learning(ctx)).questions[0].answer, 'A');
  const cards = { ...native, kind: 'flashcards', rows: [{ id: 'c1', text: 'Front', answer: 'Back' }] };
  assert.equal((await learning(fixture('gemini.learning', 'flashcards', cards))).cards[0].back, 'Back');
  await assert.rejects(learning(fixture('gemini.learning', 'quiz', { ...quiz, rows: [{ ...quiz.rows[0], answer: '' }] })), /answer/);
  await assert.rejects(learning(fixture('gemini.learning', 'storybook', { ...native, kind: 'storybook',
    rows: [{ id: 'p1', text: 'Story', image: 'https://example.invalid/image.png' }] })), /illustration/);
});
