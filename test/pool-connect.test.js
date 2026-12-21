import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { browserProvider, createProvider } from '../src/gemini/provider.js';
import { definitions } from '../src/gemini/contracts.js';
import { isQuery, loadFeatures, probeNativeModes } from '../src/gemini/features/index.js';
import { BrowserError, BrowserPermissionError } from '../src/gemini/browser/session.js';

const identity = createHash('sha256').update('fixture@example.invalid').digest('hex');
const account = verified => ({ id: 'one', enabled: true, browser: 'fixture', identity, verified });
const sample = () => ({
  checkedAt: Date.now(), identity, model: 'Auto', billingState: 'disabled',
  windows: ['5h', 'week'].map(kind => ({ kind, remainingPercent: 70 })),
});
const search = 'gemini.search';
const research = 'gemini.research';
const query = { operation: 'search', requestId: 'one', query: 'example' };
const submit = c => { c.beforeSend(); c.markAttempt(); };

function fixture(t, verified, execute, state = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pool-connect-'));
  const app = state.app ?? { path: '/app', async upload() {}, async download() {} };
  const events = [];
  const session = { async close() { events.push('close'); }, page: state.page };
  const modules = Object.fromEntries(Object.entries(verified).map(([name, operations]) =>
    [name, async () => ({ operations, execute })]));
  const provider = browserProvider(async () => { events.push('open'); return session; },
    async () => ({ ...sample(), app, ...state.sample }), home,
    { modules, probeModes: state.app ? undefined : async () => state.visible ?? verified });
  t.after(async () => {
    await provider.close();
    rmSync(home, { recursive: true, force: true });
  });
  const a = account(verified);
  const dir = join(home, 'gemini-receipts');
  return {
    provider, account: a, home, events, app, session,
    probe: () => provider.probe(a),
    run: (name = search, input = query, options = {}) => provider.execute(a, name, input, {
      taskId: input.requestId, beforeSend: () => { events.push('check'); }, ...options,
    }),
    records: () => existsSync(dir) ? readdirSync(dir).map(file => JSON.parse(readFileSync(join(dir, file)))) : [],
  };
}

test('the allowlist covers exactly twelve tools and only declared, verified contract operations', async () => {
  const defs = definitions.filter(d => d.name !== 'gemini.chat');
  const a = account(Object.fromEntries(defs.map(d => [d.name, [...d.operations, 'foreign']])));
  const modules = Object.fromEntries(defs.map(({ name, operations }) =>
    [name, () => ({ operations: [...operations, 'foreign'], execute() {} })]));
  let loaded = false;
  a.verified['../untrusted'] = ['search'];
  modules['../untrusted'] = () => { loaded = true; };
  const features = await loadFeatures(a, modules);
  assert.equal(features.size, 12);
  for (const { name, operations } of defs) assert.deepEqual(features.get(name).operations, operations);
  assert.equal(loaded, false);
  modules[research] = () => { throw new Error(); };
  modules[search] = () => ({ operations: ['search'] });
  delete modules['gemini.canvas'];
  a.verified['gemini.image'] = ['edit'];
  const partial = await loadFeatures(a, modules);
  assert.equal(partial.size, 9);
  assert.deepEqual(partial.get('gemini.image').operations, ['edit']);
  assert.equal((await loadFeatures({ ...a, enabled: false }, modules)).size, 0);
});

test('local is lazy, receives the trusted options, and never falls back to browser', async () => {
  const events = [];
  const make = kind => ({
    probe(a) {
      events.push(kind);
      return { ...sample(), identity: a.identity, capabilities: { [search]: ['search', 'other'], [research]: ['plan'] } };
    },
    async execute(a, name, input, options) {
      events.push(kind);
      assert.equal(options.confirmed, true);
      if (options.fail) throw new Error('private');
      return { text: kind };
    },
    close() { events.push('close ' + kind); },
  });
  const p = createProvider(undefined, {
    browser: make('browser'), loadLocal: async () => { events.push('load'); return make('local'); },
  });
  const a = account({ [search]: ['search'] });
  const local = { ...a, transport: 'local' };
  await assert.rejects(p.probe({ ...local, verified: {} }), { remoteState: 'notStarted' });
  await assert.rejects(p.execute(local, research, { operation: 'plan' }), { remoteState: 'notStarted' });
  await p.probe(a);
  assert.deepEqual(events, ['browser']);
  assert.deepEqual((await p.probe(local)).capabilities, a.verified);
  assert.deepEqual(await p.execute(local, search, query, { confirmed: true }), { text: 'local' });
  await assert.rejects(p.execute(local, search, query, { fail: true, confirmed: true }),
    { remoteState: 'unknown', retryable: false, message: /^Gemini submission state unknown/ });
  await Promise.all([p.close(), p.close()]);
  assert.deepEqual(events, ['browser', 'load', 'local', 'local', 'local', 'close browser', 'close local']);
  await assert.rejects(p.probe(a), { remoteState: 'notStarted' });
});

test('no capability from verified alone, incomplete quota evidence, or a mutated report', async t => {
  const v = { [search]: ['search'], 'gemini.chat': ['continue'] };
  const state = { visible: {} };
  const f = fixture(t, v, () => assert.fail(), state);
  const report = await f.probe();
  assert.deepEqual(report.capabilities, { 'gemini.chat': ['continue'] });
  report.capabilities[search] = ['search'];
  await assert.rejects(f.run(), { remoteState: 'notStarted' });
  state.visible = v;
  state.sample = { billingState: 'unknown' };
  assert.deepEqual((await f.probe()).capabilities, {});
  state.sample = { windows: [sample().windows[0]] };
  assert.deepEqual((await f.probe()).capabilities, {});
  state.sample = { identity: 'b'.repeat(64) };
  await assert.rejects(f.probe(), { remoteState: 'notStarted' });
  assert.deepEqual(f.records(), []);
});

test('one session, synchronous authorization, asset and artifact callbacks, durable conversation ID', async t => {
  const name = 'gemini.image';
  const f = fixture(t, { [name]: ['edit'] }, async c => {
    assert.equal(c.name, name);
    assert.equal(c.session, f.session);
    assert.equal(c.page, f.app);
    assert.equal(c.input.externalId, 'source');
    assert.equal(c.model, 'Auto');
    assert.ok(c.deadline > Date.now());
    assert.equal(c.confirmed, false);
    const { bytes } = await c.readAsset(c.input.imageRef);
    submit(c);
    c.onConversation('remote');
    const path = c.writeArtifact('result.png', bytes);
    return { externalConversationId: 'remote', artifacts: [
      { path, filename: 'result.png', mimeType: 'image/png', sizeBytes: bytes.length },
    ] };
  });
  await f.probe();
  const input = { operation: 'edit', requestId: 'edit', imageRef: 'asset', prompt: 'edit', externalId: 'source' };
  const result = await f.run(name, input, {
    async readAsset(ref) { assert.equal(ref, 'asset'); return { filename: 'source.png', mimeType: 'image/png', bytes: Buffer.alloc(7) }; },
    writeArtifact(filename) { return join(f.home, filename); },
  });
  assert.equal(result.artifacts[0].sizeBytes, 7);
  assert.deepEqual(f.events, ['open', 'check', 'close']);
  assert.equal(f.records().length, 2);
  assert.ok(f.records().some(row => row.taskId === 'edit' && row.externalConversationId === 'remote'));
  await assert.rejects(f.run(name, input, { readAsset: async () => ({}) }), { remoteState: 'notStarted' });
});

test('native search, analysis upload and media preparation preserve the single submission grant', async t => {
  const { execute: searchFeature } = await import('../src/gemini/features/search.js');
  const { execute: analyzeFeature } = await import('../src/gemini/features/analyze.js');
  const { execute: podcastFeature } = await import('../src/gemini/features/podcast.js');
  const asset = { filename: 'source.txt', mimeType: 'text/plain', bytes: Buffer.from('hello') };
  const url = 'https://example.org/source';
  const pcm = Buffer.alloc(8044);
  pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(8000, 24); pcm.writeUInt32LE(8000, 28); pcm.writeUInt16LE(1, 32);
  pcm.writeUInt16LE(8, 34); pcm.write('data', 36); pcm.writeUInt32LE(8000, 40);
  for (const [name, input, feature, expectedPrepare] of [
    [search, query, searchFeature, 3],
    ['gemini.analyze', { operation: 'analyze', requestId: 'analysis', inputRefs: ['asset'], prompt: 'read' }, analyzeFeature, 1],
    ['gemini.podcast', { operation: 'generate', requestId: 'audio', inputRefs: ['asset'], prompt: 'read' }, podcastFeature, 4],
  ]) {
    const f = fixture(t, { [name]: [input.operation] }, feature);
    let selections = 0, prepares = 0, sends = 0, uploads = 0;
    f.app.evaluate = async (expression, signal, guard, phase) => {
      guard?.();
      if (phase === 'conversation-path') return '/app/remote';
      const reply = { text: 'fact', model: 'Auto', turnId: 'turn', sources: [{ url, title: 'source' }],
        citations: [{ url, answerSpan: 'fact' }] };
      const data = {
        preflight: { count: 0, uploadSelector: 'input-area input[type=file]' },
        'select-search': () => ({ selected: ++selections === 3 }),
        'upload-status': { ready: true },
        probe: () => ({ selected: ++selections === 3 }),
        read: { ready: true, upload: 'input-area input[type=file]' },
        compose: { count: 0, composed: true }, submit: { submitted: true },
        reply: name === search ? reply : name === 'gemini.analyze' ? {
          ...reply, attachment: asset.filename, text: '{"answer":"hello","evidence":[{"quote":"hello","line":1}]}',
        } : { selector: 'model-response button' },
      }[phase];
      assert.ok(data, phase);
      return { identity, ...(typeof data === 'function' ? data() : data) };
    };
    f.app.upload = async (_, files) => { assert.deepEqual(files, [asset]); assert.ok(prepares > 0); uploads++; };
    f.app.download = async () => pcm;
    const result = await f.run(name, input, {
      beforePrepare() { assert.equal(sends, 0); prepares++; },
      beforeSend() { assert.equal(++sends, 1); },
      readAsset: async () => asset,
      writeArtifact: filename => join(f.home, filename),
    });
    assert.equal(prepares, expectedPrepare);
    assert.equal(sends, 1);
    assert.equal(uploads, name === search ? 0 : 1);
    assert.equal(result.externalConversationId, 'remote');
    assert.ok(f.records().some(row => row.externalConversationId === 'remote'));
  }
});

test('preparation never grants markAttempt and authorization is rechecked before submission', async t => {
  for (const [action, allowedSend] of [
    [c => { c.beforePrepare(); c.markAttempt(); }, true],
    [c => { c.beforeSend(); c.beforePrepare(); c.markAttempt(); }, true],
    [c => { c.beforePrepare(); c.beforePrepare(); submit(c); }, false],
  ]) {
    const f = fixture(t, { [search]: ['search'] }, action);
    await assert.rejects(f.run(search, query, { beforePrepare: () => true, beforeSend: () => allowedSend }),
      { remoteState: 'notStarted' });
    assert.deepEqual(f.records(), []);
  }
});


test('only explicit trusted approval passes and never overrides feature checks', async t => {
  const f = fixture(t, { [research]: ['confirmPlan', 'plan'], 'gemini.agent': ['confirmAction'], 'gemini.schedule': ['pause'] }, async c => {
    assert.equal(c.confirmed, true);
    throw new BrowserError('Target requires independent confirmation.', 403);
  });
  for (const [name, input] of [
    [research, { operation: 'confirmPlan', requestId: 'a' }],
    [research, { operation: 'plan', requestId: 'b', startMode: 'auto' }],
    ['gemini.agent', { operation: 'confirmAction', requestId: 'c' }],
    ['gemini.schedule', { operation: 'pause', requestId: 'p' }],
  ]) {
    await assert.rejects(f.run(name, input), { remoteState: 'notStarted' });
    await assert.rejects(f.run(name, input, { confirmed: 'true' }), { remoteState: 'notStarted' });
    await assert.rejects(f.run(name, { ...input, confirmed: true }), { remoteState: 'notStarted' });
  }
  assert.deepEqual(f.events, []);
  await assert.rejects(f.run(research, { operation: 'confirmPlan', requestId: 'd' }, { confirmed: true }),
    { remoteState: 'notStarted', message: /independent confirmation/ });
  assert.deepEqual(f.records(), []);
});

test('expired, asynchronous, revoked and skipped checks cannot authorize a write', async t => {
  const f = fixture(t, { [search]: ['search'] }, submit);
  for (const beforeSend of [() => false, async () => true, () => { throw new Error('private'); }]) {
    await assert.rejects(f.run(search, query, { beforeSend }), { remoteState: 'notStarted' });
  }
  await assert.rejects(f.run(search, { ...query, model: 'Pro' }), { remoteState: 'notStarted' });
  assert.deepEqual(f.records(), []);
  for (const action of [c => c.markAttempt(), async c => { c.beforeSend(); await 0; c.markAttempt(); },
    c => { c.beforeSend(); c.account.profile = '1'; c.markAttempt(); },
    c => { c.beforeSend(); c.account.enabled = false; c.markAttempt(); }, () => ({ text: 'no dispatch' })]) {
    const g = fixture(t, { [search]: ['search'] }, action);
    await assert.rejects(g.run(), { remoteState: 'notStarted' });
    assert.deepEqual(g.records(), []);
  }
  const expired = fixture(t, { [search]: ['search'] }, submit, { sample: { checkedAt: Date.now() - 16000 } });
  await assert.rejects(expired.run(), { remoteState: 'notStarted' });
  assert.deepEqual(expired.records(), []);
});

test('attempted disconnects, denial and duplicate dispatch persist one attempt and freeze writes', async t => {
  for (const action of [() => { throw new Error('private'); }, () => { throw new BrowserPermissionError('submit', 'evaluate'); },
    c => c.markAttempt()]) {
    const f = fixture(t, { [search]: ['search'] }, c => { submit(c); action(c); });
    await assert.rejects(f.run(), { remoteState: 'unknown', retryable: false });
    await assert.rejects(f.run(), { remoteState: 'notStarted' });
    assert.equal(f.records().length, 1);
    assert.deepEqual(f.events, ['open', 'check', 'close']);
  }
});

test('queries never create receipts or leave a reconciliation lock, even after a disconnect', async t => {
  const queries = definitions.flatMap(d => d.operations.filter(op => isQuery(d.name, op)).map(op => [d.name, op]));
  assert.equal(queries.length, 11);
  for (const [name, operation] of queries) {
    let phase = 0;
    const f = fixture(t, { [name]: [operation] }, c => {
      if (++phase === 1) throw new Error('disconnect');
      if (phase === 2) submit(c);
      return { state: 'ready', externalId: 'object', researchState: 'researching' };
    });
    const run = () => f.run(name, { operation });
    await assert.rejects(run(), { remoteState: 'notStarted' });
    await assert.rejects(run(), { remoteState: 'notStarted' });
    assert.equal((await run()).state, 'ready');
    assert.deepEqual(f.records(), []);
  }
});

test('shutdown interrupts a stuck handler, prevents late submission and distinguishes attempted work', async t => {
  for (const attempted of [false, true]) {
    const start = Promise.withResolvers();
    const f = fixture(t, { [search]: ['search'] }, c => {
      if (attempted) submit(c);
      start.resolve(c);
      return new Promise(() => {});
    });
    const result = assert.rejects(f.run(), { remoteState: attempted ? 'unknown' : 'notStarted' });
    const c = await start.promise;
    await f.provider.close();
    await result;
    assert.throws(() => submit(c));
    assert.equal(f.records().length, Number(attempted));
    assert.equal(f.events.at(-1), 'close');
  }
});

test('ordinary answers cannot masquerade as native media or research plans', async t => {
  for (const [name, operation] of [['gemini.image', 'generate'], ['gemini.music', 'instrumental'],
    ['gemini.podcast', 'generate'], ['gemini.video', 'gif'], [research, 'plan'], [search, 'search']]) {
    const f = fixture(t, { [name]: [operation] }, c => { submit(c); return { text: 'answer' }; });
    await assert.rejects(f.run(name, { operation, requestId: 'only' }), { remoteState: 'unknown' });
  }
});

function menuPage(state) {
  const element = props => ({
    checkVisibility: () => true, getClientRects: () => [{}], closest: () => null, innerText: '', ...props,
  });
  const control = element({
    ariaLabel: state.trigger ?? 'Tools', getAttribute: key => ({
      'aria-expanded': String(state.open ?? false), 'aria-controls': state.noOwner ? null : 'tools', 'aria-haspopup': 'menu',
    })[key],
    click() { state.open = !state.open; state.clicks.push(state.open); },
  });
  const menu = element({
    id: state.wrongMenu ? 'other' : 'tools',
    innerText: state.menuText ?? '',
    querySelectorAll(selector) {
      const items = state.labels.map(label => typeof label === 'string' ? { innerText: label, role: 'menuitem' } : label);
      return items.filter(item => selector === '[role=menuitemcheckbox][aria-checked=true]'
        ? item.role === 'menuitemcheckbox' && item.checked
        : selector.includes('[role=' + item.role + ']'))
        .map(item => element({ ...item, disabled: item.innerText === state.disabled,
          click() { throw Error('mode activation forbidden'); } }));
    },
  });
  const area = element({ querySelectorAll: () => state.ambiguous ? [control, control] : [control] });
  const editor = element({ closest: () => area, innerText: state.draft ?? '' });
  const mode = element({ innerText: state.mode ?? 'Auto' });
  const document = {
    querySelectorAll(selector) {
      if (selector.startsWith('a[href')) return [element({ ariaLabel: 'Google Account (fixture@example.invalid)' })];
      if (selector.startsWith('rich-textarea')) return [editor];
      if (selector.startsWith('button[data-test-id')) return [mode];
      if (selector.startsWith('nav a[href]')) return (state.links ?? []).map(link => element({
        hasAttribute: () => false, getAttribute: () => null, ...link,
        querySelectorAll: () => link.status ? [element({ getAttribute: () => link.status })] : [],
      }));
      if (selector.startsWith('[role=menu]') && state.open) return [menu];
      return [];
    },
  };
  const location = { origin: 'https://gemini.google.com', pathname: '/app' };
  return {
    path: '/app',
    evaluate(expression, signal, beforeDispatch) {
      assert.equal(beforeDispatch, undefined);
      return runInNewContext(expression, { document, location, crypto, TextEncoder });
    },
  };
}

test('inspect and restore the actual collapsed menu without activating tools or inferring other learning modes', async () => {
  const state = { clicks: [], labels: ['Deep Research', 'Upload files', 'Create images', 'Quiz', 'Google Search'],
    disabled: 'Google Search' };
  const a = account({
    [research]: ['status', 'confirmPlan', 'revisePlan'], 'gemini.analyze': ['followUp'],
    'gemini.image': ['generate', 'blend'], 'gemini.learning': ['quiz', 'flashcards'], [search]: ['search'],
  });
  const available = await probeNativeModes(menuPage(state), a, undefined, 'Auto');
  assert.deepEqual(available, {
    [research]: ['revisePlan', 'confirmPlan', 'status'], 'gemini.analyze': ['followUp'],
    'gemini.image': ['generate', 'blend'], 'gemini.learning': ['quiz'],
  });
  assert.deepEqual(state.clicks, [true, false]);
  assert.equal(state.open, false);
  for (const changes of [{ draft: 'Deep Research' }, { open: true }, { wrongMenu: true }]) {
    const unsafe = { ...state, ...changes, clicks: [] };
    await assert.rejects(probeNativeModes(menuPage(unsafe), a, undefined, 'Auto'));
    assert.deepEqual(unsafe.clicks, changes.wrongMenu ? [true] : []);
  }
  const other = { ...a, identity: 'c'.repeat(64) };
  await assert.rejects(probeNativeModes(menuPage(state), other, undefined, 'Auto'), /identity mismatch/);
  assert.deepEqual(state.clicks, [true, false]);
});

test('combined upload and tools popup discovers exact visible Chinese commands once', async () => {
  const labels = ['在 Google 上搜索', '制作图片', '制作视频', '制作音乐', 'Canvas', 'Deep Research', '学习辅导']
    .map(innerText => ({ innerText, role: 'menuitemcheckbox', checked: false }));
  labels.push(...['上传文件. 文档、数据、代码文件', '从云端硬盘添加. 表格、文档、幻灯片', '更多上传选项']
    .map(innerText => ({ innerText, role: 'menuitem' })));
  const state = { clicks: [], trigger: '上传和工具', mode: '自动', noOwner: true, labels };
  const verified = {
    [search]: ['search'], [research]: ['plan'], 'gemini.analyze': ['analyze'], 'gemini.image': ['generate'],
    'gemini.video': ['generate'], 'gemini.music': ['song'], 'gemini.canvas': ['get'],
    'gemini.learning': ['quiz', 'flashcards'], 'gemini.podcast': ['generate'],
  };
  const actual = await probeNativeModes(menuPage(state), account(verified), undefined, 'Auto');
  const { 'gemini.learning': learning, 'gemini.podcast': podcast, ...expected } = verified;
  assert.deepEqual(actual, expected);
  assert.deepEqual(state.clicks, [true, false]);
  assert.equal(state.open, false);

  const english = {
    trigger: 'Upload and tools', clicks: [], labels: [
      { role: 'menuitemcheckbox', innerText: 'Search on Google' },
      { role: 'menuitemcheckbox', innerText: 'Create images' },
      { role: 'menuitem', innerText: 'Upload files. Documents, data, code files' },
    ],
  };
  assert.deepEqual(await probeNativeModes(menuPage(english), account(verified), undefined, 'Auto'), {
    [search]: ['search'], 'gemini.image': ['generate'], 'gemini.analyze': ['analyze'],
  });
  assert.deepEqual(english.clicks, [true, false]);
});

test('combined menu ignores unrelated, disabled and near-match controls; restores unsafe popup', async () => {
  const state = { trigger: '上传和工具', mode: '自动', clicks: [], disabled: '制作图片',
    labels: [
      { role: 'menuitemcheckbox', innerText: '制作图片' },
      { role: 'menuitemcheckbox', innerText: '学习辅导' },
      { role: 'menuitemcheckbox', innerText: '制作视频教程' },
      { role: 'menuitem', innerText: '从云端硬盘添加. 表格、文档、幻灯片' },
      { role: 'menuitem', innerText: '更多上传选项' },
      { role: 'heading', innerText: '制作音乐' },
    ] };
  const a = account({
    'gemini.image': ['generate'], 'gemini.video': ['generate'], 'gemini.music': ['song'],
    'gemini.analyze': ['analyze'], 'gemini.learning': ['quiz', 'flashcards', 'storybook'],
  });
  assert.deepEqual(await probeNativeModes(menuPage(state), a, undefined, 'Auto'), {});
  assert.deepEqual(state.clicks, [true, false]);
  for (const changes of [
    { menuText: '升级' },
    { labels: [{ role: 'menuitemcheckbox', innerText: '制作图片', checked: true }] },
  ]) {
    const unsafe = { ...state, ...changes, clicks: [] };
    await assert.rejects(probeNativeModes(menuPage(unsafe), a, undefined, 'Auto'));
    assert.deepEqual(unsafe.clicks, [true, false]);
    assert.equal(unsafe.open, false);
  }
  const ambiguous = { ...state, ambiguous: true, clicks: [] };
  await assert.rejects(probeNativeModes(menuPage(ambiguous), a, undefined, 'Auto'));
  assert.deepEqual(ambiguous.clicks, []);
});

test('base mode enables discovery, but the target page must independently prove the native operation', async t => {
  const state = { clicks: [], labels: ['Deep Research'] };
  const f = fixture(t, { [research]: ['confirmPlan'] }, async c => {
    const page = await c.session.page('/app/' + c.input.externalConversationId, c.signal);
    if (!page.confirmable) throw new BrowserError('Target plan unavailable.', 409);
    submit(c);
  }, { app: menuPage(state), async page(path) {
    assert.equal(path, '/app/remote');
    return { confirmable: false };
  } });
  assert.deepEqual((await f.probe()).capabilities, { [research]: ['confirmPlan'] });
  await assert.rejects(f.run(research, {
    operation: 'confirmPlan', requestId: 'confirm', externalConversationId: 'remote',
  }, { confirmed: true }), { remoteState: 'notStarted', message: /Target plan unavailable/ });
  assert.deepEqual(f.records(), []);
  assert.deepEqual(state.clicks, [true, false]);
  assert.deepEqual(f.events, ['open', 'close']);
});

test('an existing report can be exported locally without a remote dispatch receipt', async t => {
  const f = fixture(t, { [research]: ['export'] }, c => {
    const path = c.writeArtifact('report.md', Buffer.from('report'));
    return { externalId: 'report', externalConversationId: 'remote', versionId: 'v1', format: 'markdown', researchState: 'completed',
      artifacts: [{ path, filename: 'report.md', mimeType: 'text/markdown', sizeBytes: 6 }] };
  });
  const result = await f.run(research, { operation: 'export', requestId: 'export', versionId: 'v1',
    externalConversationId: 'remote', format: 'markdown' }, {
    beforePrepare() { f.events.push('prepare'); },
    beforeSend() { assert.fail('Local export must not authorize a remote send'); },
    writeArtifact: file => join(f.home, file),
  });
  assert.equal(result.artifacts.length, 1);
  assert.deepEqual(f.records(), []);
  assert.deepEqual(f.events, ['open', 'prepare', 'close']);
});

test('availability requires actual upload/download methods in addition to base mode and verification', async t => {
  const verified = {
    'gemini.image': ['generate', 'edit', 'blend'], 'gemini.analyze': ['followUp'], 'gemini.slides': ['get'],
    'gemini.podcast': ['generate'], 'gemini.video': ['generate'], 'gemini.music': ['song'],
  };
  const app = menuPage({ clicks: [], labels: [
    'Create images', 'Upload files', 'Create slides', 'Audio Overview', 'Create videos', 'Create music',
  ] });
  const f = fixture(t, verified, () => assert.fail(), { app });
  assert.deepEqual((await f.probe()).capabilities, {});
  app.download = async () => {};
  assert.deepEqual((await f.probe()).capabilities, {
    'gemini.image': ['generate'], 'gemini.slides': ['get'], 'gemini.video': ['generate'], 'gemini.music': ['song'],
  });
  app.upload = async () => {};
  assert.deepEqual((await f.probe()).capabilities, verified);
});

test('cancel a hanging inspection and close its session before any feature can submit', async t => {
  const start = Promise.withResolvers();
  const controller = new AbortController();
  let closes = 0;
  const provider = browserProvider(async () => ({ async close() { closes++; } }), async () => {
    start.resolve();
    return new Promise(() => {});
  });
  t.after(() => provider.close());
  const pending = assert.rejects(provider.probe(account({ 'gemini.chat': ['new'] }),
    { signal: controller.signal }), { remoteState: 'notStarted' });
  await start.promise;
  controller.abort();
  await pending;
  assert.equal(closes, 1);
});

test('existing task status and schedule list use visible same-profile sidebar evidence without opening a menu', async () => {
  const state = { labels: [], clicks: [], links: [
    { innerText: 'Scheduled', href: 'https://gemini.google.com/scheduled' },
    { href: 'https://gemini.google.com/app/abc', status: 'In progress' },
  ] };
  const a = account({ 'gemini.schedule': ['list'], 'gemini.agent': ['status'] });
  const probe = () => probeNativeModes(menuPage(state), a, undefined, 'Auto');
  assert.deepEqual(await probe(), a.verified);
  state.links[0].href = 'https://gemini.google.com/u/1/scheduled';
  state.links[1].href = 'https://example.invalid/app/abc';
  assert.deepEqual(await probe(), {});
  assert.deepEqual(state.clicks, []);
});

test('local diagnostics without execution identity never grant capabilities or select a browser', async t => {
  const a = { ...account({ [search]: ['search'] }), transport: 'local' };
  const provider = createProvider(undefined, {
    browser: { probe() { assert.fail(); }, close() {} },
    loadLocal: () => ({
      probe: () => ({ identity: null, paidFallbackDisabled: true, diagnostics: { missing: ['executionIdentity'] },
        capabilities: a.verified }),
      execute() { throw Object.assign(new Error('private'), { remoteState: 'notStarted', statusCode: 403 }); },
      close() {},
    }),
  });
  t.after(() => provider.close());
  const report = await provider.probe(a);
  assert.deepEqual(report.capabilities, {});
  assert.equal(report.paidFallbackDisabled, null);
  assert.deepEqual(report.diagnostics.missing, ['executionIdentity']);
  await assert.rejects(provider.execute(a, search, query),
    { remoteState: 'notStarted', statusCode: 403, message: /^Local Gemini/ });
});
