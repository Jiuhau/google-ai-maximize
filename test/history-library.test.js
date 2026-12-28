import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { z } from 'zod/v4';
import { assertExportDirectory, exportArtifacts } from '../src/artifact-library.js';
import { makeHistory } from '../src/history.js';
import { createStore } from '../src/store.js';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'history-library-'));
  const home = mkdtempSync(join(root, 'home-'));
  const out = mkdtempSync(join(root, 'output-'));
  const store = createStore(join(home, 'tasks.sqlite'), [{ name: 'notebook.studio', pool: 'notebook',
    inputSchema: z.object({ operation: z.literal('get') }), bind: q => q.accountId },
  { name: 'gemini.canvas', pool: 'gemini', inputSchema: z.object({ operation: z.literal('get') }) }]);
  const calls = [];
  const env = { store, home, tasks: { submit(tool, input, options) {
    assert.equal(options, undefined);
    calls.push(input);
    return { tool, id: randomUUID(), accountId: input.accountId, input, status: 'queued' };
  } } };
  const module = makeHistory(env);
  const accountId = 'fake-account';
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: accountId, displayName: '样例账号', enabled: true, identity: 'a'.repeat(64), transport: 'gemini-webapi' },
  ] }));
  t.after(() => {
    module.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  function task(tool = 'notebook.studio', input = {}, result = {}) {
    const id = randomUUID();
    const book = tool.startsWith('notebook.') ? { notebookId: 'example-book' } : {};
    const row = { id, accountId, tool, createdAt: new Date(2026, 3, 2, 23, 59).toISOString(), status: 'succeeded',
      input: { ...book, accountId, ...input }, result: { ...book, accountId, artifacts: [], ...result } };
    for (const status of ['queued', 'running', 'succeeded']) store.save({ ...row, status });
    return row;
  }
  function file(row, filename = 'report.md', mimeType = 'text/markdown', content = 'example') {
    const dir = join(home, 'artifacts', row.id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, filename);
    writeFileSync(path, content);
    const f = { filename, mimeType, path, sizeBytes: Buffer.byteLength(content) };
    row.result.artifacts.push(f);
    store.save(row);
    return f;
  }
  const call = async (n, input) => JSON.parse((await module.tools[n].call(input)).content[0].text);
  return { task, file, out, root, store, env, calls, module, search: q => call(0, q), manage: q => call(1, q),
    copy: (ids, directory = out) => exportArtifacts(env, { taskIds: ids, directory }) };
}

test('local day, multi-word, display name, status and type filters return distinct receipts without private text', async t => {
  const { task, search, manage, calls } = fixture(t);
  const a = task('notebook.sources', { operation: 'researchStart', query: '示例 weather private' }, { researchId: 'research-a' });
  task('notebook.sources', { operation: 'addText', text: 'Weather 示例 private' }, { sourceId: 'sample-source' });
  task('notebook.sources', { operation: 'researchImport' }, { researchId: 'research-b', sourceIds: ['source-example'] });
  const list = await search({ from: '2026-04-02', to: '2026-04-02', account: '样例账号',
    type: 'notebook.sources', keyword: '示例 weather', status: 'succeeded' });
  assert.equal(list.total, 2);
  assert.equal(list.needsSelection, true);
  assert.equal(list.items[0].resume.sourceId, 'sample-source');
  assert.equal(list.items[1].resume.researchId, 'research-a');
  assert.equal(list.items[1].operation, 'researchStart');
  assert.doesNotMatch(JSON.stringify(list), /private|weather|query|identity/i);
  assert.deepEqual((await search({ type: 'researchImport' })).items[0].resume.sourceIds, ['source-example']);
  assert.equal((await search({ to: '2026-04-01' })).total, 0);
  assert.equal((await search({ from: '2026-02-29' })).ok, false);
  assert.equal((await search({ from: '2026-04-03', to: '2026-04-02' })).ok, false);
  assert.equal((await manage({ action: 'recover', taskId: a.id })).ok, false);
  assert.equal(calls.length, 0);
});

test('research type spans Notebook start, status and import plus Gemini, with exact operations still selectable', async t => {
  const { task, search } = fixture(t);
  const researchId = 'sample-research';
  const start = task('notebook.sources', { operation: 'researchStart', mode: 'fast', query: '海洋生态' },
    { researchId, status: 'submitted' });
  const status = task('notebook.sources', { operation: 'researchStatus', researchId },
    { researchId, status: 'completed', summary: 'private' });
  task('notebook.sources', { operation: 'addText', text: '研究 research 海洋生态' }, { sourceId: 'ordinary' });
  for (const type of ['研究', 'research', ' Research ', 'RESEARCH', '调研']) {
    const page = await search({ type, account: '样例账号', status: 'succeeded' });
    assert.equal(page.total, 2, type);
    assert.deepEqual(page.items.map(row => row.taskId), [status.id, start.id]);
    assert.ok(page.items.every(row => row.resume.researchId === researchId && !row.recoverable));
    assert.doesNotMatch(JSON.stringify(page), /private|海洋生态/);
  }
  const imported = task('notebook.sources', { operation: 'researchImport', researchId },
    { researchId, status: 'imported', sourceIds: ['sample-source'] });
  task('gemini.research', { operation: 'run', topic: '海洋生态' }, { researchId: 'sample-gemini' });
  assert.equal((await search({ type: '研究' })).total, 4);
  assert.equal((await search({ type: 'research', keyword: '海洋生态' })).total, 2);
  assert.equal((await search({ type: 'notebook.sources' })).total, 4);
  for (const row of [start, status, imported]) {
    const exact = await search({ type: row.input.operation });
    assert.deepEqual(exact.items.map(item => item.taskId), [row.id]);
  }
});

test('table aliases require actual CSV delivery for ask and keep failed questions searchable', async t => {
  const { task, search, store } = fixture(t);
  const input = { question: '表格', outputFormat: 'csv' };
  const artifacts = [{ filename: 'dataTable.csv', mimeType: 'text/csv', sizeBytes: 25 }];
  const delivered = task('notebook.ask', input, { table: { ok: true }, artifacts });
  task('notebook.ask', input, { table: { ok: false }, artifacts });
  task('notebook.ask', input, { table: { ok: true } });
  const failed = task('notebook.ask', input);
  store.save({ ...failed, status: 'failed', result: undefined, progress: { table: { ok: false, code: 'INVALID_CSV' } } });
  const existing = task('notebook.studio', { operation: 'get' }, { kind: 'dataTable', artifacts });
  for (const type of ['csv', 'CSV', 'dataTable', '表格', '数据表']) {
    const page = await search({ type });
    assert.deepEqual(page.items.map(r => r.taskId), [existing.id, delivered.id]);
  }
  assert.equal((await search({ type: 'notebook.ask', status: 'failed' })).total, 1);
  assert.equal((await search({ keyword: '表格' })).total, 4);
});

test('Studio report variants, learning products, single-slide revision and verified batch files', async t => {
  const { task, search } = fixture(t);
  for (const [reportType, alias] of [['studyGuide', '学习指南'], ['briefingDoc', '简报'], ['blogPost', '博客'],
    ['conceptExplanation', '概念讲解'], ['custom', '自定义报告']]) {
    const input = reportType === 'briefingDoc' ? {} : { reportType };
    const row = task('notebook.studio', { operation: 'report', ...input }, { kind: 'report' });
    for (const type of [reportType, alias]) assert.deepEqual((await search({ type })).items.map(r => r.taskId), [row.id]);
  }
  assert.equal((await search({ type: '报告' })).total, 5);
  task('notebook.studio', { operation: 'quiz' }, { kind: 'quiz' });
  task('notebook.studio', { operation: 'flashcards' }, { kind: 'flashcards' });
  task('notebook.studio', { operation: 'reviseSlide', artifactId: 'sample-parent' }, { kind: 'slides', artifactId: 'sample-revision' });
  const items = ['quiz', 'dataTable', 'flashcards', 'report', 'mindMap'].map((kind, i) => ({
    kind, artifactId: 'batch-' + i, status: ['downloaded', 'downloaded', 'skipped', 'failed', 'downloaded'][i],
    filenames: [i + 1 + '-' + kind + (i === 1 ? '.csv' : '.json')],
  }));
  const artifacts = items.slice(0, 2).map(({ artifactId, filenames }, i) => ({
    artifactId, filename: filenames[0], mimeType: i ? 'text/csv' : 'application/json', sizeBytes: 42,
  }));
  task('notebook.studio', { operation: 'downloadAll' }, { items, artifacts, ok: false });
  for (const [type, total] of [['测验', 2], ['quiz', 2], ['学习卡', 1], ['闪卡', 1], ['报告', 5], ['思维导图', 0],
    ['单页修订', 1], ['幻灯片', 1], ['CSV', 1], ['表格', 1], ['批量下载', 1]]) {
    assert.equal((await search({ type })).total, total, type);
  }
});

test('slide revision recovery requires its own receipt even when the original has one', async t => {
  const { task, search, manage, env, calls } = fixture(t);
  const row = task('notebook.studio', { operation: 'reviseSlide', artifactId: 'example-parent', page: 2 },
    { kind: 'slides', artifactId: 'example-revised' });
  const folder = join(env.home, 'direct', 'studio-receipts');
  mkdirSync(folder, { recursive: true });
  const path = id => join(folder, createHash('sha256').update('["slide_deck", "example-book", "' + id + '"]').digest('hex'));
  const proof = 'a'.repeat(128);
  writeFileSync(path(row.input.artifactId), proof);
  const canRecover = async () => (await search({ taskId: row.id })).items[0].recoverable;
  const recover = () => manage({ action: 'recover', taskId: row.id });
  assert.equal(await canRecover(), false);
  assert.equal((await recover()).ok, false);
  const file = path(row.result.artifactId);
  writeFileSync(file, 'x'.repeat(128));
  assert.equal(await canRecover(), false);
  writeFileSync(file, proof);
  assert.equal(await canRecover(), true);
  renameSync(file, file + '.missing');
  assert.equal((await recover()).ok, false);
  assert.deepEqual(calls, []);
  renameSync(file + '.missing', file);
  let observed;
  env.tasks.submit = async (tool, input, options) => {
    observed = { input, options };
    return { id: randomUUID(), accountId: input.accountId, tool, input, status: 'queued' };
  };
  assert.ok((await recover()).ok);
  assert.deepEqual(observed.options, { requireRevisionReceipt: true, expectedKind: 'slides' });
  assert.equal(observed.input.artifactId, row.result.artifactId);
  assert.equal(observed.input.operation, 'get');
  assert.ok(!('requireRevisionReceipt' in observed.input || 'expectedKind' in observed.input));
  const strict = task('notebook.studio', { operation: 'get', artifactId: row.result.artifactId }, row.result);
  strict.revisionGet = true;
  env.store.save(strict);
  const again = () => manage({ action: 'recover', taskId: strict.id });
  observed = undefined;
  assert.ok((await again()).ok);
  assert.deepEqual(observed.options, { requireRevisionReceipt: true, expectedKind: 'slides' });
  assert.equal(observed.input.artifactId, strict.input.artifactId);
  observed = undefined;
  env.store.save({ ...strict, result: { ...strict.result, artifactId: row.input.artifactId } });
  assert.equal((await again()).ok, false);
  env.store.save({ ...row, result: { ...row.result, artifactId: row.input.artifactId } });
  assert.equal((await recover()).ok, false);
  env.store.save(strict);
  renameSync(file, file + '.missing');
  assert.equal((await again()).ok, false);
  assert.equal(observed, undefined);
});

test('turn, project, media, version and account remain scoped to the original receipt', async t => {
  const { task, search, manage, calls, store } = fixture(t);
  const chat = task('gemini.chat', {}, { conversationId: 'example-chat', turnId: 'example-turn', externalConversationId: 'private' });
  const flow = task('flow.video', {}, { projectId: 'example-project', artifacts: [{ mediaId: 'example-media' }] });
  const image = task('gemini.image', {}, { imageId: 'example-image', artifacts: [{ versionId: 'example-version' }] });
  const find = async row => (await search({ taskId: row.id })).items[0];
  assert.equal((await find(chat)).resume.expectedTurnId, 'example-turn');
  assert.doesNotMatch(JSON.stringify(await find(chat)), /private/);
  assert.equal((await find(flow)).resume.projectId, 'example-project');
  assert.equal((await find(flow)).artifacts[0].mediaId, 'example-media');
  assert.equal((await find(image)).artifacts[0].expectedVersionId, 'example-version');
  const good = task('notebook.studio', { operation: 'slides', format: 'pptx' }, { artifactId: 'example-art' });
  assert.ok((await find(good)).recoverable);
  assert.ok((await manage({ action: 'recover', taskId: good.id })).ok);
  assert.deepEqual(calls.map(({ requestId, ...input }) => input), [{
    accountId: good.accountId, operation: 'get', notebookId: 'example-book', artifactId: 'example-art', format: 'pptx', download: true,
  }]);
  for (const bad of [{ accountId: 'other' }, { artifactId: 'https://example.invalid/' }, { notebookId: 'other' }]) {
    store.save({ ...good, result: { ...good.result, ...bad } });
    assert.equal((await find(good)).recoverable, false);
    assert.equal((await manage({ action: 'recover', taskId: good.id })).ok, false);
  }
  store.save(good);
  store.setEnabled('pool', 'notebook', false);
  assert.equal((await find(good)).recoverable, false);
  assert.equal((await manage({ action: 'recover', taskId: good.id, operation: 'slides' })).ok, false);
  assert.equal(calls.length, 1);
});

test('a restart keeps original identity, never stamps old or rebound tasks during a lookup', async t => {
  const { task, env, module } = fixture(t);
  const row = task('notebook.studio', { operation: 'report' }, { artifactId: 'report-example' });
  module.close();
  const old = { ...row, id: randomUUID() };
  env.store.save(old);
  for (const identity of ['a', 'b', 'a']) {
    writeFileSync(join(env.home, 'accounts.json'), JSON.stringify({ accounts: [
      { id: row.accountId, identity: identity.repeat(64), enabled: true, transport: 'gemini-webapi' },
    ] }));
    const reopened = makeHistory(env);
    try {
      const search = await reopened.tools[0].call({});
      const items = JSON.parse(search.content[0].text).items;
      assert.equal(items.find(item => item.taskId === row.id).recoverable, identity === 'a');
      assert.equal(items.find(item => item.taskId === old.id).recoverable, false);
    } finally { reopened.close(); }
  }
});

test('no continuation identifiers without execution-time proof, including search and preview selection', async t => {
  const { task, env, search, manage, calls } = fixture(t);
  const refs = [{ artifactId: 'hidden-artifact', versionId: 'hidden-version', mediaId: 'hidden-media' },
    { artifactId: 'hidden-other' }];
  const cases = [
    ['notebook.manage', { operation: 'create' }, {}],
    ['notebook.sources', { operation: 'researchStart' }, { researchId: 'hidden-research' }],
    ['notebook.sources', { operation: 'researchImport' }, { sourceIds: ['hidden-source'] }],
    ['notebook.sources', { operation: 'addText' }, { sourceId: 'hidden-source' }],
    ['notebook.ask', {}, { conversationId: 'hidden-chat' }],
    ['notebook.studio', { operation: 'downloadAll' }, { artifacts: refs }],
    ['flow.video', {}, { projectId: 'hidden-project', artifacts: refs }],
    ['flowmusic.song', {}, { clipId: 'hidden-clip' }],
    ['aimode.search', {}, { conversationId: 'hidden-search' }],
    ['gemini.chat', {}, { conversationId: 'hidden-chat', turnId: 'hidden-turn' }],
    ['gemini.analyze', {}, { conversationId: 'hidden-analysis', turnId: 'hidden-turn' }],
    ['gemini.image', {}, { imageId: 'hidden-image', artifacts: refs }],
  ];
  const rows = cases.map(args => task(...args));
  const config = join(env.home, 'accounts.json');
  const original = readFileSync(config);
  const find = async id => (await search({ taskId: id })).items[0];
  const withheld = async id => {
    const summary = await find(id);
    assert.equal(summary.taskId, id);
    assert.deepEqual(summary.resume, {});
    assert.equal(summary.recoverable, false);
    assert.doesNotMatch(JSON.stringify(summary), /hidden-|example-book|fake-account/);
    if (summary.artifacts.length) {
      const selection = await manage({ action: 'preview', taskId: id });
      assert.equal(selection.code, 'SELECT_INDEX');
      assert.doesNotMatch(JSON.stringify(selection), /hidden-/);
    }
    assert.equal((await manage({ action: 'recover', taskId: id })).ok, false);
  };
  for (const row of rows) {
    assert.match(JSON.stringify((await find(row.id)).resume), /hidden-|example-book/);
    const old = { ...row, id: randomUUID() };
    env.store.save(old);
    await withheld(old.id);
  }
  assert.deepEqual(readFileSync(config), original);
  writeFileSync(config, JSON.stringify({ accounts: [
    { id: rows[0].accountId, identity: 'b'.repeat(64), enabled: true, transport: 'gemini-webapi' },
  ] }));
  for (const row of rows) await withheld(row.id);
  assert.deepEqual(calls, []);
});

test('legacy Gemini ownership requires the actual object or conversation turn, never the alias alone', async t => {
  const { env, search, task } = fixture(t);
  const chat = { ...task('gemini.chat', {}, { conversationId: 'example-chat', turnId: 'example-turn' }), id: randomUUID() };
  const image = { ...task('gemini.image', {}, { imageId: 'example-image' }), id: randomUUID() };
  env.store.save(chat);
  env.store.save(image);
  const db = new DatabaseSync(join(env.home, 'gemini.sqlite'));
  try {
    db.exec('CREATE TABLE owners(accountId TEXT,fingerprint TEXT); CREATE TABLE objects(accountId TEXT,tool TEXT,id TEXT);'
      + ' CREATE TABLE conversations(accountId TEXT,id TEXT,turnId TEXT)');
    db.prepare('INSERT INTO owners VALUES (?,?)').run(chat.accountId, createHash('sha256').update('a'.repeat(64)).digest('hex'));
    const query = async row => (await search({ taskId: row.id })).items[0].resume;
    assert.deepEqual(await query(image), {});
    db.prepare('INSERT INTO conversations VALUES (?,?,?)').run(chat.accountId, 'example-chat', 'other-turn');
    assert.deepEqual(await query(chat), {});
    db.prepare('UPDATE conversations SET turnId=?').run('example-turn');
    db.prepare('INSERT INTO objects VALUES (?,?,?)').run(image.accountId, image.tool, 'example-image');
    assert.equal((await query(chat)).expectedTurnId, 'example-turn');
    assert.equal((await query(image)).imageId, 'example-image');
    db.exec('DELETE FROM owners');
    assert.deepEqual(await query(image), {});
    assert.deepEqual(await query(chat), {});
  } finally { db.close(); }
});

test('get requires verified operation, object, revision and original owner', async t => {
  const { task, env, search, manage, calls } = fixture(t);
  const canvasId = randomUUID(), versionId = 'example-revision';
  const row = task('gemini.canvas', {}, { canvasId, versionId });
  const config = identity => {
    const a = { id: row.accountId, transport: 'gemini-webapi', enabled: true, identity };
    a.automatic = { binding: acceptanceBinding(a, 'direct', 'automatic'), excluded: [], pendingPools: [] };
    writeFileSync(join(env.home, 'accounts.json'), JSON.stringify({ accounts: [a] }));
  };
  const canGet = async () => (await search({ taskId: row.id })).items[0].recoverable;
  config('a'.repeat(64));
  const db = new DatabaseSync(join(env.home, 'gemini.sqlite'));
  db.exec('CREATE TABLE owners(accountId TEXT,fingerprint TEXT); CREATE TABLE objects(accountId TEXT,tool TEXT,id TEXT);'
    + ' CREATE TABLE revisions(objectId TEXT,version TEXT)');
  db.prepare('INSERT INTO owners VALUES (?,?)').run(row.accountId, createHash('sha256').update('a'.repeat(64)).digest('hex'));
  db.prepare('INSERT INTO objects VALUES (?,?,?)').run(row.accountId, row.tool, canvasId);
  try {
    assert.equal(await canGet(), false);
    db.prepare('INSERT INTO revisions VALUES (?,?)').run(canvasId, versionId);
  } finally { db.close(); }
  assert.equal(await canGet(), true);
  const q = { action: 'recover', taskId: row.id };
  assert.equal((await manage(q)).ok, true);
  assert.equal(calls[0].versionId, versionId);
  config('b'.repeat(64));
  assert.equal(await canGet(), false);
  assert.equal((await manage(q)).ok, false);
  assert.equal(calls.length, 1);
});

test('registered pictures render as MCP images and never as unbounded text', async t => {
  const { task, file, module } = fixture(t);
  const row = task('flow.image');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64');
  const f = file(row, 'example.png', 'image/png', bytes);
  const show = () => module.tools[1].call({ action: 'preview', taskId: row.id });
  const { content } = await show();
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].data, bytes.toString('base64'));
  assert.doesNotMatch(content[0].text, /base64|path/);
  bytes[30] ^= 1;
  writeFileSync(f.path, bytes);
  assert.equal((await show()).isError, true);
});

test('bounded preview, explicit selection, exclusive filenames, mixed batch, restricted destinations', async t => {
  const { task, file, manage, copy, out, root, env } = fixture(t);
  const row = task();
  file(row, 'report.md', 'text/markdown', 'a'.repeat(1800));
  file(row, 'words.json', 'application/json', '[]');
  const preview = { action: 'preview', taskId: row.id };
  assert.equal((await manage(preview)).code, 'SELECT_INDEX');
  const p = await manage({ ...preview, index: 0 });
  assert.equal(p.excerpt.length, 1200);
  assert.equal(p.untrusted, true);
  assert.equal(p.truncated, true);
  assert.equal((await manage({ ...preview, path: out })).ok, false);
  const first = await copy([row.id]);
  assert.equal(first.items.length, 2);
  assert.ok(first.ok);
  writeFileSync(first.items[0].path, 'preserve');
  const again = await copy([row.id, randomUUID()]);
  assert.equal(again.ok, false);
  assert.equal(again.items[0].ok, true);
  assert.notEqual(again.items[0].path, first.items[0].path);
  assert.equal(readFileSync(first.items[0].path, 'utf8'), 'preserve');
  const via = join(root, 'via');
  symlinkSync(out, via, 'junction');
  for (const s of ['.ssh', 'Startup', '.git']) mkdirSync(join(root, s));
  for (const dir of ['relative', 'https://example.invalid/', via, env.home, join(root, '.ssh'), join(root, 'Startup'),
    join(root, '.git'), join(root, 'missing'), out + '/..', out + ':stream']) {
    assert.equal((await copy([row.id], dir)).ok, false);
  }
  assert.equal((await copy([row.id, row.id])).ok, false);
});

test('synchronous workflow preflight rejects restricted ancestors without writing and export rechecks', async t => {
  const { task, file, env, out, root, copy } = fixture(t);
  const row = task();
  file(row);
  const check = dir => assertExportDirectory(env.home, dir);
  assert.equal(check(out), out);
  assert.deepEqual(readdirSync(out), []);
  const via = join(root, 'shortcut');
  const child = join(out, 'sub');
  mkdirSync(child);
  symlinkSync(out, via, 'junction');
  const blocked = [env.home, join(env.home, 'artifacts'), join(root, 'missing'), join(via, 'sub'),
    join(env.home, 'tasks.sqlite'), 'relative', 'https://example.invalid/', out + '/..', out + ':stream'];
  for (const segment of ['.ssh', '.git', '.codex', 'Startup', 'User Data', 'Windows']) {
    const dir = join(root, segment, 'nested');
    mkdirSync(dir, { recursive: true });
    blocked.push(dir);
  }
  for (const dir of blocked) {
    assert.throws(() => check(dir), { code: 'INVALID_EXPORT_DIRECTORY' });
    assert.equal((await copy([row.id], dir)).ok, false);
  }
  assert.equal(existsSync(join(root, 'missing')), false);
  assert.equal(check(child), child);
  const moved = join(root, 'original');
  renameSync(out, moved);
  symlinkSync(moved, out, 'junction');
  assert.equal((await copy([row.id], child)).ok, false);
  assert.deepEqual(readdirSync(join(moved, 'sub')), []);
});

test('reject swapped task, hard link, junction, size, unsafe content and false formats', async t => {
  const { task, file, store, copy, root, env } = fixture(t);
  const row = task();
  const f = file(row);
  const other = task();
  const alien = file(other);
  for (const edit of [{ path: alien.path }, { filename: '../report.md' }, { sizeBytes: -1 }, { mimeType: 'image/png' }]) {
    store.save({ ...row, result: { ...row.result, artifacts: [{ ...f, ...edit }] } });
    assert.equal((await copy([row.id])).ok, false);
  }
  store.save(row);
  linkSync(f.path, join(root, 'linked'));
  assert.equal((await copy([row.id])).ok, false);
  const alias = task();
  const dir = join(env.home, 'artifacts', alias.id);
  symlinkSync(join(env.home, 'artifacts', other.id), dir, 'junction');
  alias.result.artifacts.push({ ...alien, path: join(dir, alien.filename) });
  store.save(alias);
  assert.equal((await copy([alias.id])).ok, false);
  for (const args of [['report.md', 'text/markdown', '<script>alert(1)</script>'], ['text.json', 'application/json', 'invalid'],
    ['report.pdf', 'application/pdf', 'fake'], ['map.html', 'text/html', '<html></html>'],
    ['dataTable.csv', 'text/csv', 'name,value\nsample,=1+1']]) {
    const bad = task();
    file(bad, ...args);
    assert.equal((await copy([bad.id])).ok, false);
  }
});

test('Gemini original digest and artifact version must match, including same-length changes', async t => {
  const { task, file, env, copy } = fixture(t);
  const row = task('gemini.canvas');
  const f = file(row, 'canvas.txt', 'text/plain', 'example');
  Object.assign(f, { artifactId: randomUUID(), versionId: 'fake-v1' });
  env.store.save(row);
  const db = new DatabaseSync(join(env.home, 'gemini.sqlite'));
  db.exec('CREATE TABLE files(id TEXT,accountId TEXT,version TEXT,digest TEXT)');
  db.prepare('INSERT INTO files VALUES (?,?,?,?)').run(f.artifactId, row.accountId, f.versionId,
    createHash('sha256').update('example').digest('hex'));
  db.close();
  assert.ok((await copy([row.id])).ok);
  writeFileSync(f.path, 'changed');
  assert.equal((await copy([row.id])).ok, false);
});

test('only exact local map renderer output paired with its own JSON is exported, including downloadAll',
  { skip: !existsSync(new URL('../src/notebook-map.js', import.meta.url)) }, async t => {
    const { mapPage } = await import('../src/notebook-map.js');
    const { task, file, copy, store, manage } = fixture(t);
    const data = Buffer.from(JSON.stringify({ name: 'sample', children: [{ name: '<script>ignored</script>' }] }));
    const html = mapPage(data);
    const rows = [];
    for (const prefix of ['', '1-']) {
      const row = task('notebook.studio', { operation: prefix ? 'downloadAll' : 'mindMap' }, { artifactId: 'map-example' });
      const json = file(row, prefix + 'mind-map.json', 'application/json', data);
      const page = file(row, prefix + 'mind-map.html', 'text/html', html);
      if (prefix) {
        json.artifactId = page.artifactId = 'map-example';
        row.result.items = [{ artifactId: 'map-example', status: 'downloaded', filenames: [json.filename, page.filename] }];
        store.save(row);
        assert.equal((await manage({ action: 'recover', taskId: row.id })).ok, false);
        assert.ok((await manage({ action: 'recover', taskId: row.id, index: 1 })).ok);
      }
      rows.push(row);
      const result = await copy([row.id]);
      assert.ok(result.ok);
      assert.deepEqual(readFileSync(result.items[1].path), html);
    }
    assert.equal((await copy(rows.map(r => r.id))).items.filter(item => item.ok).length, 4);
    const [json, page] = rows[0].result.artifacts;
    writeFileSync(page.path, Buffer.alloc(html.length, 65));
    assert.equal((await copy([rows[0].id])).items[1].ok, false);
    writeFileSync(page.path, html);
    writeFileSync(json.path, Buffer.alloc(data.length, 32));
    assert.equal((await copy([rows[0].id])).items[1].ok, false);
  });
