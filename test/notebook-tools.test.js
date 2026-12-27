import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { exampleInput } from '../src/cli-help.js';
import { createHandler } from '../src/http.js';
import { listenLoopback } from '../src/listen.js';
import { onboarding } from '../src/login-tool.js';
import { createMcpHandler } from '../src/mcp.js';
import { createNotebookTools } from '../src/notebook.js';
import { withNotebookStage } from '../src/notebook-files.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const book = { notebookId: 'example-book', accountId: 'example' };
const source = { sourceId: 'example-source', title: '示例', status: 'ready' };
const artifactId = 'example-product';
const get = { ...book, operation: 'get', artifactId };
const product = { notebookId: book.notebookId, artifactId, status: 'ready' };
const pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

function fixture(t, reply, runBatch) {
  const home = mkdtempSync(join(tmpdir(), 'nb-tools-'));
  const bind = digit => writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [
    { id: book.accountId, identity: digit.repeat(64), enabled: true, transport: 'gemini-webapi' },
  ] }));
  bind('a');
  const requests = [];
  function spawnProcess() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.kill = () => child.stdout.end(() => setImmediate(() => child.emit('close')));
    child.stdin.once('data', data => {
      const req = JSON.parse(data);
      requests.push(req);
      const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
      const result = reply(req, send);
      if (result !== undefined) send({ ok: true, result });
      child.kill();
    });
    return child;
  }
  let locked = false;
  const gemini = { dedicated: () => true, async occupy(id, work) {
    assert.equal(id, book.accountId);
    assert.equal(locked, false);
    locked = true;
    try { return await work(); } finally { locked = false; }
  } };
  const tools = createNotebookTools(home, gemini, { spawnProcess, runBatch, resolveHost: async () => [{ address: '8.8.8.8' }] });
  const store = createStore(':memory:', tools);
  const access = onboarding(home, store);
  const tasks = createTasks(store, home, gemini, access);
  const execute = (name, input, context) => {
    const tool = store.getTool('notebook.' + name);
    return tool.execute(tool.inputSchema.parse(input), { accountId: book.accountId, ...context });
  };
  t.after(() => {
    tasks.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return { store, home, requests, tasks, access, execute, bind };
}

function box(name, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + data.length);
  header.write(name, 4);
  return Buffer.concat([header, Buffer.from(data)]);
}
const video = Buffer.concat([box('ftyp', 'isom0000'), box('mdat', 'sample'),
  box('moov', box('trak', box('mdia', box('hdlr', '00000000vide'))))]);
// Minimal stored OOXML package with real headers, lengths and CRCs.
function deck() {
  const body = [], directory = [];
  for (const [name, xml] of [['[Content_Types].xml', '<Types><Override ContentType="' + pptx + '.main+xml"/></Types>'],
    ['ppt/presentation.xml', '<presentation/>']]) {
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt32LE(crc32(xml), 16);
    entry.writeUInt32LE(xml.length, 20);
    entry.writeUInt32LE(xml.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(Buffer.concat(body).length, 42);
    directory.push(entry, Buffer.from(name));
    body.push(Buffer.from('PK\x03\x04'), entry.subarray(6, 32), Buffer.from(name + xml));
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(Buffer.concat(body).length, 16);
  return Buffer.concat([...body, ...directory, end]);
}

const files = {
  report: ['report.md', 'text/markdown', Buffer.from('# 示例')],
  video: ['overview.mp4', 'video/mp4', video],
  mindMap: ['mind-map.json', 'application/json', Buffer.from('{"name":"example","children":[{"name":"leaf"}]}')],
  infographic: ['infographic.png', 'image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')],
  slides: ['slides.pptx', pptx, deck()],
};

function deliver(req, kind, [name, mimeType, data] = files[kind]) {
  const bytes = Buffer.from(data);
  writeFileSync(join(req.stagingDir, name), bytes);
  return { ...product, kind, file: { name, mimeType, sizeBytes: bytes.length } };
}

test('MCP catalog, MCP submissions and CLI use the same routes and task artifacts', async t => {
  let kind;
  const f = fixture(t, req => {
    if (req.action === 'driveCheck') return { ...book, sources: [{ ...source, driveState: 'stale' }] };
    if (req.action === 'driveSync') return { ...book, ...source, driveState: 'fresh', synced: false };
    if (req.action.startsWith('source')) return { ...book, ...source };
    return deliver(req, kind);
  }, async ({ input, executeOne }) => {
    const items = [];
    for (const item of input.items) {
      const { sourceId } = await executeOne(item);
      items.push({ index: items.length, operation: item.operation, sourceId, status: 'added' });
    }
    return { ...book, total: items.length, added: items.length, skipped: 0, items };
  });
  const mcp = createMcpHandler({ listTools: f.access.catalog, submit: f.tasks.submit, getTask: f.tasks.getTask });
  const token = randomUUID();
  const server = createServer(createHandler({ store: f.store, tasks: f.tasks, mcp, token }));
  await listenLoopback(server);
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const rpc = async (method, params) => {
      const response = await fetch(url + '/mcp', { method: 'POST', headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token,
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const body = await response.json();
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result;
    };
    const { tools } = await rpc('tools/list', {});
    assert.doesNotMatch(JSON.stringify(tools), /expectedIdentity|fileSha256/);
    for (kind of [...Object.keys(files), 'addDrive', 'checkDrive', 'syncDrive', 'batch']) {
      const name = files[kind] ? 'notebook.studio' : 'notebook.sources';
      const fields = tools.find(item => item.name === name).inputSchema.properties;
      assert.ok(fields.operation.enum.includes(kind));
      assert.ok(!fields.noBrowser && !fields.expectedKind);
      const input = { ...exampleInput(name, kind) };
      delete input.download;
      const response = await rpc('tools/call', { name, arguments: input });
      const { id } = JSON.parse(response.content[0].text);
      let row;
      for (let i = 0; i < 300; i++) {
        row = f.tasks.getTask(id);
        if (!['queued', 'running'].includes(row.status)) break;
        await delay(10);
      }
      assert.equal(row.status, 'succeeded', row.error);
      if (files[kind]) {
        const [artifact] = row.result.artifacts;
        assert.equal(artifact.mimeType, files[kind][1]);
        assert.deepEqual(readFileSync(artifact.path), files[kind][2]);
        assert.equal(f.requests.at(-1).waitSeconds, 600);
        assert.equal(f.requests.at(-1).language, 'zh_Hans');
      }
      if (kind === 'syncDrive') assert.equal(row.result.synced, false);
    }
    assert.deepEqual(f.requests.map(r => r.action), ['studioReport', 'studioVideo', 'studioMindMap', 'studioInfographic',
      'studioSlides', 'sourceDrive', 'driveCheck', 'driveSync', 'sourceText', 'sourceUrl']);
    assert.ok(f.requests.every(req => req.expectedIdentity === 'a'.repeat(64) && !req.fileSha256));
    assert.equal(f.requests[4].format, 'pptx');
    assert.equal(f.requests[5].driveId, 'example-file');
    assert.equal(f.requests[6].sourceId, source.sourceId);
    kind = 'slides';
    writeFileSync(join(f.home, 'connection.json'), JSON.stringify({ url, token }));
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.js', import.meta.url)),
      'run', 'notebook.studio', '-', '--wait'], { env: { ...process.env, GAM_HOME: f.home }, windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    child.stdin.end(JSON.stringify({ ...get, format: 'pptx' }));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
    assert.match(output, /slides\.pptx/);
    assert.equal(f.requests.at(-1).action, 'studioGet');
    assert.equal(f.requests.at(-1).format, 'pptx');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});


test('generation without downloads retains readiness and the recovery receipt', async t => {
  let kind;
  const f = fixture(t, (req, send) => {
    send({ event: 'submitted', notebookId: req.notebookId, artifactId });
    return { ...product, kind };
  });
  for (kind of ['audio', ...Object.keys(files)]) {
    const progress = [];
    const result = await f.execute('studio', { ...book, requestId: kind, operation: kind, download: false,
      sourceIds: ['a', 'a'], instructions: '提纲', language: 'zh-CN', waitSeconds: 0,
      ...(kind === 'slides' && { format: 'pptx' }) }, { onProgress: value => progress.push(value) });
    const req = f.requests.at(-1);
    assert.equal(req.stagingDir, undefined);
    assert.equal(req.download, false);
    assert.equal(req.waitSeconds, 0);
    assert.equal(req.instructions, '提纲');
    assert.deepEqual(req.sourceIds, ['a']);
    assert.equal(result.artifactId, artifactId);
    assert.equal(result.status, 'ready');
    assert.ok(!result.artifacts && !result.file);
    assert.ok(progress.at(-1).ready && progress.at(-1).submittedAt);
    if (kind === 'slides') assert.equal(progress.at(-1).format, 'pptx');
  }
});

test('read-only recovery passes internal constraints, and refuses mismatched kinds and IDs', async t => {
  const f = fixture(t, () => ({ ...product, kind: 'video' }));
  assert.throws(() => f.execute('studio', { ...exampleInput('notebook.studio', 'slides'), download: 'false' }));
  const context = { noBrowser: true, expectedKind: 'video', expectedIdentity: 'a'.repeat(64) };
  await f.execute('studio', { ...get, download: false }, context);
  assert.deepEqual(f.requests[0], { ...book, artifactId, action: 'studioGet', waitSeconds: 0, download: false, ...context });
  for (const patch of [{ noBrowser: true }, { expectedKind: 'video' }]) {
    assert.throws(() => f.execute('studio', { ...get, ...patch }));
  }
  for (const patch of [{ artifactId: 'other' }, { notebookId: 'other' }, { format: 'pdf' }]) {
    await assert.rejects(f.execute('studio', { ...get, ...patch, download: false }), /INVALID_RESPONSE/);
  }
  await assert.rejects(f.execute('studio', get, { expectedKind: 'report' }), /INVALID_RESPONSE/);
  await assert.rejects(f.execute('studio', exampleInput('notebook.studio', 'report')), /INVALID_RESPONSE/);
});

test('file type, explicit slide format, UTF-8 and tree structure must match before publication', async t => {
  let kind, sample;
  const f = fixture(t, req => deliver(req, kind, sample));
  let writes = 0;
  for (const [type, name, mime, bytes, format] of [
    ['slides', 'slides.pdf', 'application/pdf', '%PDF-1.5\n%%EOF', 'pptx'],
    ['slides', ...files.slides],
    ['slides', 'slides.pptx', pptx, 'PK', 'pptx'],
    ['report', 'report.md', 'text/markdown', '<html>error</html>'],
    ['report', 'report.md', 'text/markdown', Buffer.from([0xff])],
    ['mindMap', 'mind-map.json', 'application/json', '{"name":"ok","children":[{}]}'],
    ['mindMap', 'mind-map.json', 'application/json', '{"name":"ok","html":"bad"}'],
    ['video', 'overview.mp4', 'video/mp4', 'not video'],
    ['infographic', 'infographic.jpg', 'image/jpeg', files.infographic[2]],
    ['infographic', 'infographic.png', 'image/jpeg', files.infographic[2]],
  ]) {
    kind = type;
    sample = [name, mime, bytes];
    await assert.rejects(f.execute('studio', { ...get, format }, { writeArtifact() { writes++; } }),
      { code: 'DOWNLOAD_FAILED', remoteState: 'completed' });
  }
  assert.equal(writes, 0);
});

test('Drive scope and strict batch item shapes are checked before an upload', async t => {
  const f = fixture(t, () => ({ ...book, sources: [{ ...source, driveState: 'fresh' }] }));
  const tool = f.store.getTool('notebook.sources');
  const parse = input => tool.inputSchema.safeParse(input).success;
  const example = operation => exampleInput('notebook.sources', operation);
  const batch = example('batch');
  const [text] = batch.items;
  for (const items of [[], Array(51).fill(text), [{ ...text, accountId: 'other' }], [example('addDrive')],
    [{ operation: 'addUrl', url: 'http://example.org/' }], [{ operation: 'addFile' }]]) {
    assert.equal(parse({ ...batch, items }), false);
  }
  assert.equal(parse({ ...example('addDrive'), mimeType: 'application/pdf' }), false);
  assert.equal(parse({ ...example('syncDrive'), sourceId: undefined }), false);
  assert.equal(tool.concurrent(example('checkDrive')), true);
  assert.equal(tool.concurrent(example('syncDrive')), false);
  assert.equal(f.requests.length, 0);
  await assert.rejects(f.execute('sources', { ...example('checkDrive'), sourceId: 'other' }), /INVALID_RESPONSE/);
  const result = await f.execute('sources', { ...book, operation: 'checkDrive' });
  assert.equal(result.sources[0].driveState, 'fresh');
});

test('batch callback uploads only the staged bytes, lists without a nested lock and stops on rebinding', async t => {
  const root = mkdtempSync(join(tmpdir(), 'nb-upload-'));
  const path = join(root, 'example.txt');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path, 'original');
  const fileSha256 = createHash('sha256').update('original').digest('hex');
  const f = fixture(t, req => {
    if (req.action === 'sourceList') return { ...book, sources: [] };
    assert.equal(readFileSync(join(req.stagingDir, req.filename), 'utf8'), 'original');
    assert.ok(!req.file && !req.items && !req.requestId);
    assert.equal(req.fileSha256, fileSha256);
    return { ...book, ...source };
  }, async ({ home, input, executeOne }) => {
    await executeOne({ operation: 'list' });
    const [item] = input.items;
    return withNotebookStage(home, item.file, async stage => {
      writeFileSync(path, 'changed');
      for (const bad of [undefined, 'a', fileSha256.toUpperCase()]) {
        assert.throws(() => executeOne(item, { stage, fileSha256: bad }), /INVALID_FILE/);
      }
      await executeOne(item, { stage, fileSha256 });
      f.bind('b');
      await executeOne(item, { stage, fileSha256 });
    });
  });
  await assert.rejects(f.execute('sources', { ...book, operation: 'batch', requestId: 'batch',
    items: [{ operation: 'addFile', file: path }] }), /BINDING_CHANGED/);
  assert.deepEqual(f.requests.map(r => r.action), ['sourceList', 'sourceFile']);
  assert.ok(f.requests.every(req => req.expectedIdentity === 'a'.repeat(64)));
  assert.equal(f.requests[0].fileSha256, undefined);
});


test('Studio list and manual get cover every new kind without initiating generation', async t => {
  const items = Object.keys(files).map(kind => ({ kind, artifactId: kind, status: 'ready' }));
  const f = fixture(t, req => req.action === 'studioList' ? { ...book, items }
    : { ...product, kind: req.artifactId, artifactId: req.artifactId });
  const listed = await f.execute('studio', { ...book, operation: 'list' });
  assert.deepEqual(listed.items, items);
  for (const item of items) {
    const result = await f.execute('studio', { ...get, artifactId: item.artifactId, download: false });
    assert.equal(result.kind, item.kind);
    assert.equal(f.requests.at(-1).action, 'studioGet');
    assert.ok(!f.requests.at(-1).stagingDir);
  }
});

test('queued identity is checked before work and again before dispatch, including recovery and batch', async t => {
  const f = fixture(t, () => assert.fail('unexpected worker'), () => assert.fail('unexpected batch'));
  for (const [name, op] of [['manage', 'list'], ['sources', 'batch'], ['sources', 'checkDrive'],
    ['ask', 'ask'], ['studio', 'slides'], ['studio', 'get']]) {
    const input = exampleInput('notebook.' + name, op);
    await assert.rejects(f.execute(name, input, { expectedIdentity: 'b'.repeat(64), noBrowser: true }),
      { code: 'BINDING_CHANGED', remoteState: 'notStarted' });
    for (const key of ['expectedIdentity', 'fileSha256']) {
      assert.throws(() => f.execute(name, { ...input, [key]: 'a'.repeat(64) }));
    }
  }
  await assert.rejects(f.execute('studio', { ...get, download: false }, { assertEnabled: () => f.bind('b') }),
    { code: 'BINDING_CHANGED', remoteState: 'notStarted' });
  assert.equal(f.requests.length, 0);
});

test('internal binding stays out of results, progress and worker diagnostics', async t => {
  const f = fixture(t, (req, send) => {
    if (req.action === 'quota') {
      send({ ok: false, error: { code: 'BINDING_CHANGED', remoteState: 'notStarted', message: req.expectedIdentity } });
      return;
    }
    send({ ...req, event: 'submitted', artifactId });
    return { ...req, ...product, kind: 'slides' };
  });
  const progress = [];
  const result = await f.execute('studio', { ...get, download: false }, { onProgress: row => progress.push(row) });
  assert.ok(progress.length);
  assert.doesNotMatch(JSON.stringify({ result, progress }), /expectedIdentity|a{64}/);
  const quota = await f.store.getTool('notebook.studio').poolQuota(undefined, book.accountId, true);
  assert.equal(f.requests.at(-1).expectedIdentity, 'a'.repeat(64));
  assert.match(quota[0].reason, /BINDING_CHANGED/);
  assert.doesNotMatch(JSON.stringify(quota), /expectedIdentity|a{64}/);
});
