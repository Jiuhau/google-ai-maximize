import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createGemini } from '../src/gemini/index.js';
import { definitions } from '../src/gemini/contracts.js';
import { importAsset } from '../src/gemini/assets.js';
import { nativeResult } from '../src/gemini/access/native.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const operations = Object.fromEntries(definitions.map(({ name, operations }) => [name, operations]));
const account = id => ({ id, enabled: true, identity: 'opaque-' + id, browser: 'offline', verified: operations });
const request = (operation, fields = {}) => ({ operation, requestId: randomUUID(), ...fields });

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gam-pool-'));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const f = {
    home, calls: [], evidence: {},
    configure(...accounts) { writeFileSync(path.join(home, 'accounts.json'), JSON.stringify({ accounts })); },
    async import(id, filename, data) {
      const source = path.join(root, filename);
      writeFileSync(source, data);
      return (await importAsset(home, id, source)).ref;
    },
    open() {
      return createGemini(home, {
        probe({ identity }) {
          return {
            identity, model: 'Auto', capabilities: operations, paidFallbackDisabled: true,
            windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 90 })), ...f.evidence,
          };
        },
        async execute(a, name, input, options) {
          f.calls.push({ id: a.id, name, input, confirmed: options.confirmed });
          return f.reply(input, options, name);
        },
      });
    },
    prepare(tool, input) { return f.gateway.prepare('gemini.' + tool, input); },
    execute(tool, input, accountId = 'a', extra = {}) {
      const taskId = randomUUID();
      return f.gateway.tools.find(item => item.name === 'gemini.' + tool).execute(input, {
        accountId, taskId, writeArtifact(filename, bytes) {
          const dir = path.join(home, 'artifacts', taskId);
          mkdirSync(dir, { recursive: true });
          const target = path.join(dir, filename);
          writeFileSync(target, bytes, { flag: 'wx' });
          return target;
        }, ...extra,
      });
    },
  };
  f.configure(account('a'), account('b'));
  f.gateway = f.open();
  t.after(async () => {
    await f.gateway.close();
    rmSync(root, { recursive: true, force: true });
  });
  return f;
}

const grounding = {
  text: 'A result', sources: [{ sourceId: 's', title: 'Source', url: 'https://example.org/doc' }],
  citations: [{ answerSpan: 'result', sourceId: 's' }],
};
const canvas = { externalId: 'remote', externalConversationId: 'thread', kind: 'document', content: 'text', versionId: 'v1' };
const create = () => request('create', { kind: 'document', prompt: 'doc' });

test('the 13 routes require per-account live evidence, verified operations and safe transports', async t => {
  const f = fixture(t);
  const local = { ...account('l'), transport: 'local', endpoint: 'http://127.0.0.1:9999', tokenEnv: 'GAM_LOCAL_OFFLINE' };
  delete local.browser;
  f.configure(local);
  const state = await f.gateway.describe();
  assert.equal(state.tools.filter(tool => tool.available).length, 13);
  assert.ok(!state.tools.find(row => row.id === 'gemini.schedule').operations.includes('create'));
  assert.doesNotMatch(JSON.stringify(state), /127\.0\.0\.1|GAM_LOCAL|opaque-/);
  for (const changes of [
    ...['https://127.0.0.1:80', 'http://localhost:80', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
      'http://127.0.0.1:80/', 'http://127.0.0.1:80#x', 'http://127.0.0.1:80@evil.invalid'].map(endpoint => ({ endpoint })),
    { transport: 'browser' }, { tokenEnv: 'OTHER' }, { tokenEnv: 'GAM_LOCAL_' }, { tokenEnv: undefined },
  ]) {
    f.configure({ ...local, ...changes });
    assert.deepEqual(await f.gateway.availableTools(), []);
  }
  f.configure({ ...account('a'), verified: { 'gemini.canvas': ['create'] } });
  assert.deepEqual((await f.gateway.availableTools()).map(tool => tool.name), ['gemini.canvas']);
  for (const evidence of [{ capabilities: {} }, { identity: 'unbound' }, { paidFallbackDisabled: false }]) {
    f.evidence = evidence;
    await assert.rejects(f.prepare('canvas', create()), { statusCode: 503 });
  }
  assert.equal(f.calls.length, 0);
});

test('canvas persists ownership and versions across restart and serializes competing updates', async t => {
  const f = fixture(t);
  f.reply = () => canvas;
  const first = await f.execute('canvas', create(), 'b');
  assert.notEqual(first.canvasId, first.externalId);
  await f.gateway.close();
  f.gateway = f.open();
  const update = request('update', { canvasId: first.canvasId, expectedVersionId: 'v1', instructions: 'edit' });
  assert.deepEqual(await f.prepare('canvas', update), { accountId: 'b' });
  for (const fields of [{ accountId: 'a' }, { canvasId: first.externalId }]) {
    await assert.rejects(f.prepare('canvas', { ...update, ...fields }), { statusCode: 404 });
  }
  await assert.rejects(f.execute('canvas', update), { statusCode: 404 });
  for (const fields of [{ confirmed: true }, { externalId: 'native' }, { externalConversationId: 'thread' }]) {
    await assert.rejects(f.prepare('canvas', { ...update, ...fields }), { statusCode: 400 });
  }
  f.reply = () => ({ ...canvas, versionId: 'v2' });
  const [ok, stale] = await Promise.allSettled([f.execute('canvas', update, 'b'), f.execute('canvas', update, 'b')]);
  assert.equal(ok.value.parentVersionId, 'v1');
  assert.equal(ok.value.canvasId, first.canvasId);
  assert.equal(stale.reason.statusCode, 409);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].input.externalId, canvas.externalId);
  assert.equal(f.calls[1].input.externalConversationId, canvas.externalConversationId);
  const read = { operation: 'get', canvasId: first.canvasId, versionId: 'v1' };
  await assert.rejects(f.prepare('canvas', { ...read, versionId: 'foreign' }), { statusCode: 404 });
  await assert.rejects(f.execute('canvas', read, 'b'), /query result/);
  f.reply = () => canvas;
  assert.equal((await f.execute('canvas', read, 'b')).versionId, 'v1');
  await assert.rejects(f.prepare('canvas', update), { statusCode: 409 });
  const versions = { operation: 'versions', canvasId: first.canvasId };
  f.reply = () => ({ externalId: canvas.externalId, versions: [{ versionId: 'v0', accountId: 'a' }] });
  await assert.rejects(f.execute('canvas', versions, 'b'), /query result/);
  await assert.rejects(f.prepare('canvas', { ...read, versionId: 'v0' }), { statusCode: 404 });
  f.reply = () => ({ externalId: canvas.externalId, versions: [{ versionId: 'v0' }] });
  await f.execute('canvas', versions, 'b');
  assert.deepEqual(await f.prepare('canvas', { ...read, versionId: 'v0' }), { accountId: 'b' });
  await assert.rejects(f.prepare('canvas', update), { statusCode: 409 });
});

test('Tasks status preserves limited evidence and refuses completion without a verifiable run', () => {
  const status = result => nativeResult('gemini.agent', { operation: 'status' }, result, [], []);
  const limited = { objectKind: 'taskThread', nativeStatus: 'Ready', externalRunId: null,
    agentState: 'unknown', steps: [], stepsState: 'unknown' };
  assert.deepEqual(status(limited), limited);
  assert.throws(() => status({ ...limited, agentState: 'completed' }));
  assert.throws(() => status({ agentState: 'completed', externalRunId: 'run', summary: 'Done', steps: [] }));
});

test('analysis reads only declared material, preserves ownership on follow-up and cannot become ordinary chat', async t => {
  const f = fixture(t);
  const ref = await f.import('b', 'doc.txt', 'line one');
  const other = await f.import('b', 'other.txt', 'not requested');
  const input = request('analyze', { prompt: 'read', inputRefs: [ref] });
  assert.deepEqual(await f.prepare('analyze', input), { accountId: 'b' });
  await assert.rejects(f.execute('analyze', input, 'a'), { statusCode: 403 });
  await assert.rejects(f.prepare('analyze', { ...input, inputRefs: ['../file'] }), { statusCode: 403 });
  await assert.rejects(f.prepare('analyze', { ...input, sourceRefs: [{ connectorId: 'cloud', sourceId: 'id' }] }), { statusCode: 403 });
  assert.equal(f.calls.length, 0);
  f.reply = async (input, { readAsset }) => {
    await assert.rejects(readAsset(other), { statusCode: 403 });
    if (input.inputRefs) assert.equal((await readAsset(ref)).bytes.toString(), 'line one');
    return { externalConversationId: 'analysis', turnId: randomUUID(), model: 'Auto', text: 'one',
      processedInputs: [{ inputRef: ref, status: 'attachmentVerified', evidenceStatus: 'verified' }],
      evidence: [{ inputRef: ref, lineRange: { start: 1, end: 1 } }] };
  };
  const first = await f.execute('analyze', input, 'b');
  const follow = request('followUp', { prompt: 'more', conversationId: first.conversationId, expectedTurnId: first.turnId });
  await assert.rejects(f.prepare('chat', { ...follow, operation: 'continue' }), { statusCode: 404 });
  const next = await f.execute('analyze', follow, 'b');
  assert.equal(next.parentTurnId, first.turnId);
  assert.equal(f.calls.at(-1).input.externalConversationId, 'analysis');
  await assert.rejects(f.prepare('analyze', follow), { statusCode: 409 });
});

test('research plan IDs are local, stale revisions and unapproved actions never reach the provider', async t => {
  const f = fixture(t);
  const plan = { externalId: 'research', externalConversationId: 'thread', planId: 'native-plan', versionId: 'v1',
    researchState: 'awaitingConfirmation', planText: 'Review' };
  f.reply = () => plan;
  const first = await f.execute('research', request('plan', { topic: 'test' }));
  assert.notEqual(first.planId, plan.planId);
  const ids = { planId: first.planId, researchId: first.researchId, expectedVersionId: 'v1' };
  const confirm = request('confirmPlan', { ...ids, confirmationId: 'untrusted' });
  await assert.rejects(f.execute('research', confirm), { statusCode: 403, remoteState: 'notStarted' });
  await assert.rejects(f.execute('research', request('plan', { topic: 'test', startMode: 'auto', authorizationId: 'untrusted' })), { statusCode: 403 });
  await assert.rejects(f.execute('agent', request('start', { goal: 'read only' })), { statusCode: 403 });
  assert.equal(f.calls.length, 1);
  f.reply = () => ({ ...plan, planText: 'Revised', versionId: 'v2' });
  const next = await f.execute('research', request('revisePlan', { ...ids, instructions: 'change' }));
  assert.equal(f.calls.at(-1).input.planId, plan.planId);
  assert.equal(f.calls.at(-1).confirmed, false);
  assert.equal(next.parentVersionId, 'v1');
  await assert.rejects(f.prepare('research', confirm), { statusCode: 409 });
  await assert.rejects(f.prepare('research', request('export', { researchId: first.researchId, versionId: 'v2', format: 'pdf' })), { statusCode: 404 });
});

test('schedule list maps account-local objects and cursors without granting authority to pause', async t => {
  const f = fixture(t);
  const row = { externalId: 'schedule', kind: 'chat', state: 'active', versionId: 'v1', nextRunAt: '2031-01-01T00:00:00Z',
    timing: { timeZone: 'UTC', mode: 'once', runAt: '2031-01-01T00:00:00Z' } };
  f.reply = () => ({ schedules: [row], nextCursor: 'remote-cursor' });
  const list = { operation: 'list', accountId: 'a' };
  const { schedules: [item], nextCursor } = await f.execute('schedule', list);
  assert.notEqual(item.scheduleId, row.externalId);
  assert.notEqual(nextCursor, 'remote-cursor');
  await assert.rejects(f.prepare('schedule', { ...list, cursor: nextCursor, accountId: 'b' }), { statusCode: 404 });
  assert.equal((await f.execute('schedule', { ...list, cursor: nextCursor })).schedules[0].scheduleId, item.scheduleId);
  assert.equal(f.calls.at(-1).input.cursor, 'remote-cursor');
  const pause = request('pause', { scheduleId: item.scheduleId, expectedVersionId: item.versionId });
  await assert.rejects(f.execute('schedule', pause), { statusCode: 403 });
  await assert.rejects(f.execute('schedule', pause, 'b'), { statusCode: 404 });
  f.reply = () => ({ coverage: 'visibleSections', complete: false, schedules: [{ externalId: 'limited', objectKind: 'scheduleDetailLink', state: 'active',
    title: 'Schedule', versionId: null, kind: null, timing: null, timingState: 'unknown', detailPath: '/scheduled-actions/limited' }] });
  const visible = await f.execute('schedule', list);
  assert.equal(visible.complete, false);
  const limited = visible.schedules[0];
  assert.equal(limited.versionId, null);
  await assert.rejects(f.prepare('schedule', { ...pause, scheduleId: limited.scheduleId }), { statusCode: 409 });
});

test('bad native search citations leave a durable pending submission; no alternative account on re-execution', async t => {
  const f = fixture(t);
  const input = request('search', { query: 'q', accountId: 'a' });
  f.reply = () => ({ ...grounding, citations: [{ answerSpan: 'other', sourceId: 'foreign' }] });
  await assert.rejects(f.execute('search', input), { remoteState: 'unknown' });
  await f.gateway.close();
  f.gateway = f.open();
  await assert.rejects(f.prepare('search', input), { statusCode: 503 });
  assert.equal(f.calls.length, 1);
});

test('scheduler replays search by request ID after disabling the pool and rejects conflicting accounts', async t => {
  const f = fixture(t);
  const store = createStore(path.join(f.home, 'tasks.sqlite'), f.gateway.tools);
  const tasks = createTasks(store, f.home, f.gateway);
  try {
    f.reply = (_, { beforeSend }) => { beforeSend(); return grounding; };
    const input = request('search', { query: 'q' });
    const submitted = await tasks.submit('gemini.search', input);
    for (let n = 0; n < 100 && tasks.getTask(submitted.id).status !== 'succeeded'; n++) await setImmediate();
    tasks.setEnabled('pool', 'gemini', false);
    const replay = await tasks.submit('gemini.search', input);
    assert.equal(replay.id, submitted.id);
    assert.equal(replay.result.text, grounding.text);
    await assert.rejects(tasks.submit('gemini.search', { ...input, accountId: 'b' }), { statusCode: 409 });
    await assert.rejects(tasks.submit('gemini.search', { ...input, requestId: randomUUID() }), { statusCode: 404 });
    assert.equal(f.calls.length, 1);
  } finally {
    tasks.close();
    store.close();
  }
});

function save(options, filename, mimeType, bytes) {
  return { filename, mimeType, path: options.writeArtifact(filename, bytes), sizeBytes: bytes.length };
}

test('image edits require an authorized re-import and its latest version, with a task-scoped output', async t => {
  const f = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  f.reply = async (input, options) => {
    if (input.imageRef) assert.deepEqual((await options.readAsset(input.imageRef)).bytes, png);
    options.beforeSend();
    return { width: 1, height: 1, externalId: 'image', artifacts: [save(options, 'test.png', 'image/png', png)] };
  };
  const { artifacts: [file] } = await f.execute('image', request('generate', { prompt: 'dot' }));
  const ref = await f.import('a', 'test.png', png);
  const edit = request('edit', { imageRef: ref, prompt: 'change', expectedVersionId: file.versionId });
  await assert.rejects(f.prepare('image', { ...edit, expectedVersionId: undefined }), { statusCode: 409 });
  await assert.rejects(f.execute('image', edit, 'b'), { statusCode: 403 });
  const changed = await f.execute('image', edit);
  assert.equal(f.calls.at(-1).input.externalId, 'image');
  assert.equal(changed.artifacts[0].parentVersionId, file.versionId);
  assert.deepEqual(changed.lineage, [ref]);
  await assert.rejects(f.prepare('image', edit), { statusCode: 409 });
  f.reply = () => ({ width: 1, height: 1, artifacts: [file] });
  await assert.rejects(f.execute('image', request('generate', { prompt: 'other' }), 'b'), { remoteState: 'unknown' });
});

test('slides bind slide IDs and export formats to a known version', async t => {
  const f = fixture(t);
  f.reply = (input, options) => ({
    externalId: 'deck', versionId: 'v1', format: input.format,
    slides: [{ slideId: 'slide', index: 1, title: 'Opening' }],
    artifacts: [save(options, 'deck.pdf', 'application/pdf', Buffer.from('%PDF-1.7\n%%EOF'))],
  });
  const { presentationId } = await f.execute('slides', request('create', { prompt: 'deck', slideCount: 1 }));
  const change = request('update', { presentationId, instructions: 'fix', expectedVersionId: 'v1', slideIds: ['other'] });
  await assert.rejects(f.prepare('slides', change), { statusCode: 404 });
  const download = request('export', { presentationId, versionId: 'v1', format: 'pdf' });
  assert.equal((await f.execute('slides', download)).presentationId, presentationId);
  await assert.rejects(f.execute('slides', { ...download, format: 'pptx' }), { remoteState: 'unknown' });
});

test('audio and video must have the expected metadata and sources; learning needs a native object', async t => {
  const f = fixture(t);
  const ref = await f.import('a', 'show.txt', 'Show notes');
  const sound = Buffer.alloc(8044, 128);
  sound.write('RIFF');
  sound.writeUInt32LE(sound.length - 8, 4);
  sound.write('WAVEfmt ', 8);
  sound.writeUInt32LE(16, 16);
  sound.writeUInt16LE(1, 20);
  sound.writeUInt16LE(1, 22);
  sound.writeUInt32LE(8000, 24);
  sound.writeUInt32LE(8000, 28);
  sound.writeUInt16LE(1, 32);
  sound.writeUInt16LE(8, 34);
  sound.write('data', 36);
  sound.writeUInt32LE(8000, 40);
  f.reply = async (input, options, name) => {
    if (name === 'gemini.learning') return { kind: 'flashcards', externalId: 'cards', cards: [{ cardId: 'c', front: 'A', back: 'B' }] };
    if (name === 'gemini.video') {
      return { externalConversationId: 'thread', durationMs: 1000, width: 1, height: 1, hasAudio: false,
        artifacts: [save(options, 'movie.mp4', 'video/mp4', Buffer.from('0000ftypisom'))] };
    }
    if (input.inputRefs) await options.readAsset(ref);
    return { musicType: input.operation, usedSources: input.inputRefs, durationMs: 1000, externalRunId: 'run',
      artifacts: [save(options, 'audio.wav', 'audio/wav', sound)] };
  };
  assert.equal((await f.execute('music', request('instrumental', { prompt: 'song' }))).musicType, 'instrumental');
  assert.deepEqual((await f.execute('podcast', request('generate', { inputRefs: [ref] }))).usedSources, [ref]);
  await assert.rejects(f.execute('video', request('generate', { prompt: 'intro' }), 'b'), { remoteState: 'unknown' });
  const cards = await f.execute('learning', request('flashcards', { prompt: 'study' }));
  assert.notEqual(cards.learningId, cards.externalId);
  f.reply = () => ({ text: 'just text' });
  await assert.rejects(f.execute('learning', request('quiz', { prompt: 'outline' })), { remoteState: 'unknown' });
});

test('dispatch repeats expiry and switch checks; disabled or expired requests cannot spend', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let sent = 0;
  f.reply = (_, { beforeSend }) => {
    t.mock.timers.tick(16_000);
    beforeSend();
    sent++;
    return grounding;
  };
  await assert.rejects(f.execute('search', request('search', { query: 'a' })), { remoteState: 'notStarted' });
  let enabled = true;
  f.reply = (_, { beforeSend }) => {
    enabled = false;
    beforeSend();
    sent++;
    return grounding;
  };
  await assert.rejects(f.execute('search', request('search', { query: 'b' }), 'a', {
    assertEnabled() { if (!enabled) throw Object.assign(new Error(), { remoteState: 'notStarted' }); },
  }), { remoteState: 'notStarted' });
  assert.equal(sent, 0);
});

test('gateway checks preparation repeatedly without consuming the single send, and denies revoked preparation', async t => {
  const f = fixture(t);
  let sent = 0;
  f.reply = (_, { beforePrepare, beforeSend }) => {
    beforePrepare();
    beforePrepare();
    beforeSend();
    sent++;
    return grounding;
  };
  assert.equal((await f.execute('search', request('search', { query: 'prepared' }))).text, grounding.text);
  assert.equal(sent, 1);
  let enabled = true;
  f.reply = (_, { beforePrepare, beforeSend }) => {
    beforePrepare();
    enabled = false;
    beforePrepare();
    beforeSend();
    sent++;
    return grounding;
  };
  await assert.rejects(f.execute('search', request('search', { query: 'revoked' }), 'a', {
    assertEnabled() { if (!enabled) throw Object.assign(new Error(), { remoteState: 'notStarted' }); },
  }), { remoteState: 'notStarted' });
  assert.equal(sent, 1);
});
