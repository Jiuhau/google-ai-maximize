import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { z } from 'zod/v4';
import { exportArtifacts } from '../src/artifact-library.js';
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
  const env = { store, home, tasks: { submit(tool, input) {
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
