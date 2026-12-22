import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { inspectMedia } from '../src/gemini/features/media-bytes.js';
import { mediaPage } from '../src/gemini/features/media-workflow.js';
import * as image from '../src/gemini/features/image.js';
import * as video from '../src/gemini/features/video.js';
import * as music from '../src/gemini/features/music.js';
import * as podcast from '../src/gemini/features/podcast.js';

const integer = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return Buffer.concat([integer(data.length), body, integer((crc ^ 0xffffffff) >>> 0)]);
}
function png() {
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([integer(1), integer(1), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3]))), chunk('IEND', Buffer.alloc(0))]);
}
function wav() {
  const out = Buffer.alloc(44 + 8000);
  out.write('RIFF'); out.writeUInt32LE(out.length - 8, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24); out.writeUInt32LE(8000, 28);
  out.writeUInt16LE(1, 32); out.writeUInt16LE(8, 34); out.write('data', 36); out.writeUInt32LE(8000, 40);
  return out;
}
function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([integer(body.length + 8), Buffer.from(type), body]);
}
function mp4() {
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(320 * 65536, 76); tkhd.writeUInt32BE(240 * 65536, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(1000, 12); mdhd.writeUInt32BE(1000, 16);
  const table = box('stbl', ...['stsd', 'stts', 'stsc', 'stco'].map(type => box(type, integer(0), integer(1))),
    box('stsz', integer(0), integer(0), integer(1)));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.from([1])),
    box('moov', box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd),
      box('hdlr', Buffer.alloc(8), Buffer.from('vide')), box('minf', table))))]);
}

test('PNG accepts complete inflated scanlines, rejects corruption and MIME mismatch', () => {
  assert.deepEqual(inspectMedia(png(), 'image'), { mimeType: 'image/png', extension: 'png', width: 1, height: 1 });
  assert.throws(() => inspectMedia(png().subarray(0, -1), 'image'));
  assert.throws(() => inspectMedia(png(), 'image', 'image/jpeg'));
});
test('PCM waveform validates rate, alignment and full file', () => {
  assert.equal(inspectMedia(wav(), 'audio').durationMs, 1000);
  assert.throws(() => inspectMedia(wav().subarray(0, -1), 'audio'));
  assert.throws(() => inspectMedia(png(), 'audio'));
});
test('MP4 container metadata requires media track, data and tables', () => {
  assert.deepEqual(inspectMedia(mp4(), 'video'), {
    mimeType: 'video/mp4', extension: 'mp4', width: 320, height: 240, durationMs: 1000, hasAudio: false,
  });
  assert.throws(() => inspectMedia(box('ftyp', Buffer.from('isom0000')), 'video'));
  assert.throws(() => inspectMedia(mp4().subarray(0, -1), 'video'));
});

// Simulate explicit DOM observations and run the actual page-side decision
// function, including result association and native download control selection.
function fixture(options, { wrongMode = false, extraControl = false, missingSource = false } = {}) {
  const element = (innerText = '') => ({ innerText, closest: () => null, getAttribute: () => null });
  const area = element(), editor = element(), mode = element('Auto');
  editor.closest = () => area;
  const chip = element(wrongMode ? 'Chat' : options.labels[0]);
  const query = element(options.prompt), response = element();
  query.compareDocumentPosition = () => 4;
  const source = element(options.filenames[0]);
  const native = element();
  const download = { ...element(), ariaLabel: options.download[0], tagName: 'BUTTON' };
  const all = (selector, root) => {
    if (selector === 'user-query') return [query];
    if (selector === 'model-response') return [response];
    if (selector.startsWith('.selected-tool')) return [chip];
    if (selector.startsWith('[role=radio]')) return options.variant ? [element(options.variant[0])] : [];
    if (root === query && selector.startsWith('.attachment-chip')) return missingSource ? [] : options.filenames.length ? [source] : [];
    if (root === response && selector.startsWith('button')) return extraControl ? [download, download] : [download];
    if (root === response && ['generated-image img', 'video', 'audio'].includes(selector)) return [native];
    return [];
  };
  return { all, only: selector => selector.startsWith('rich-textarea') ? editor : mode,
    options: { ...options, phase: 'reply', model: 'Auto' }, onTarget: () => true };
}

for (const [name, kind, labels, download, filenames, variant] of [
  ['image', 'image', ['Create images'], ['Download image'], []],
  ['video', 'video', ['Create videos'], ['Download video'], []],
  ['music', 'audio', ['Create music'], ['Download music'], [], ['Song']],
  ['podcast', 'audio', ['Audio Overview'], ['Download audio'], ['source.txt']],
]) {
  test(name + ' requires native mode, unique control and matching source', async () => {
    const options = { kind, labels, download, filenames, variant, prompt: 'sample' };
    const oldDocument = globalThis.document, oldNode = globalThis.Node;
    globalThis.document = { querySelectorAll: () => [{}] };
    globalThis.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
    try {
      assert.equal((await mediaPage(fixture(options))).selector, 'model-response button[aria-label="' + download[0] + '"]');
      assert.equal((await mediaPage(fixture(options, { wrongMode: true }))).error, 'model');
      assert.equal((await mediaPage(fixture(options, { extraControl: true }))).error, 'unsafe');
      if (filenames.length) assert.equal((await mediaPage(fixture(options, { missingSource: true }))).error, 'stale');
    } finally { globalThis.document = oldDocument; globalThis.Node = oldNode; }
  });
}

test('verified native transport required before selecting mode', async () => {
  for (const [module, name, operation] of [
    [image, 'gemini.image', 'generate'], [video, 'gemini.video', 'generate'],
    [music, 'gemini.music', 'song'], [podcast, 'gemini.podcast', 'generate'],
  ]) {
    const ctx = { name, input: { operation, requestId: 'offline', prompt: 'sample' },
      account: { enabled: true, identity: 'a'.repeat(64), verified: { [name]: [operation] } },
      page: { evaluate: () => assert.fail('unexpected page access') }, model: 'Auto', deadline: Date.now() + 10000 };
    await assert.rejects(module.execute(ctx), /prerequisites unavailable/);
    ctx.account.verified = {};
    await assert.rejects(module.execute(ctx), /operation unavailable/);
  }
});

test('workflow uploads only registered asset bytes, marks once and writes downloaded native media', async () => {
  for (const [module, name, operation, bytes, refs, mime] of [
    [image, 'gemini.image', 'edit', png(), ['asset'], 'image/png'],
    [video, 'gemini.video', 'generate', mp4(), [], 'video/mp4'],
    [music, 'gemini.music', 'instrumental', wav(), [], 'audio/wav'],
    [podcast, 'gemini.podcast', 'generate', wav(), ['asset'], 'audio/wav'],
  ]) {
    const identity = 'a'.repeat(64);
    const calls = [];
    const asset = name === 'gemini.podcast'
      ? { filename: 'source.txt', mimeType: 'text/plain', bytes: Buffer.from('sample') }
      : { filename: 'source.png', mimeType: 'image/png', bytes: png() };
    let selected, replyOptions;
    const fakePage = {
      path: '/app',
      async evaluate(expression, signal, before, phase) {
        if (phase === 'conversation-path') return '/app/native123';
        const start = expression.indexOf(')("/app');
        const end = expression.indexOf(',async function mediaPage');
        const [path, expected, options] = JSON.parse('[' + expression.slice(start + 2, end) + ']');
        assert.equal(expected, identity);
        if (phase === 'probe') {
          before();
          selected = true;
          return { identity, selected: true };
        }
        assert.ok(selected);
        if (phase === 'read') return { identity, ready: true, upload: refs.length ? 'input-area input[type=file]' : undefined };
        if (phase === 'compose') {
          if (refs.length) assert.ok(calls.includes('upload'));
          return { identity, composed: true };
        }
        if (phase === 'submit') {
          assert.equal(path, '/app');
          before();
          calls.push('submit');
          return { identity, submitted: true };
        }
        assert.equal(path, '/app/native123');
        replyOptions = options;
        return { identity, ...await mediaPage(fixture(options)) };
      },
      async upload(selector, assets) {
        assert.equal(selector, 'input-area input[type=file]');
        assert.deepEqual(assets, [asset]);
        calls.push('upload');
      },
      async download(selector) {
        assert.equal(selector, 'model-response button[aria-label="' + replyOptions.download[0] + '"]');
        assert.ok(calls.includes('submit'));
        calls.push('download');
        return bytes;
      },
    };
    const oldDocument = globalThis.document, oldNode = globalThis.Node;
    globalThis.document = { querySelectorAll: () => [{}] };
    globalThis.Node = { DOCUMENT_POSITION_FOLLOWING: 4 };
    try {
      const result = await module.execute({
        name, account: { enabled: true, identity, browser: 'fixture', verified: { [name]: [operation] } },
        input: { operation, requestId: 'fixture', prompt: 'sample',
          ...(name === 'gemini.image' ? { imageRef: 'asset' } : {}),
          ...(name === 'gemini.podcast' ? { inputRefs: refs } : {}) },
        page: fakePage, model: 'Auto', signal: new AbortController().signal, deadline: Date.now() + 10000,
        async readAsset(ref) { assert.equal(ref, 'asset'); calls.push('readAsset'); return asset; },
        beforeSend() { calls.push('authorize'); }, markAttempt() { calls.push('mark'); },
        onConversation(id) { assert.equal(id, 'native123'); calls.push('bind'); },
        writeArtifact(filename, value) { assert.deepEqual(value, bytes); calls.push('write'); return '/fixture/' + filename; },
      });
      assert.equal(result.artifacts[0].mimeType, mime);
      assert.equal(result.externalConversationId, 'native123');
      assert.deepEqual(calls, [...(refs.length ? ['readAsset', 'authorize', 'authorize', 'upload'] : ['authorize']), 'authorize', 'mark', 'submit', 'bind', 'download', 'write']);
    } finally { globalThis.document = oldDocument; globalThis.Node = oldNode; }
  }
});
