import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createTransfer } from '../src/gemini/browser/transfer.js';

const asset = (filename = 'note.txt', mimeType = 'text/plain', bytes = Buffer.from('test')) =>
  ({ filename, mimeType, bytes });

function fixture({ origin = 'https://gemini.google.com', path = '/app', duplicate = false,
  action = 'upload', label = 'Download image', error = false, wrongTab = false, download,
  controller, permission = false, accept = null } = {}) {
  const calls = [];
  let staged;
  const attrs = action === 'upload' ? { type: 'file', multiple: '', accept } : { 'aria-label': label };
  const element = {
    tagName: action === 'upload' ? 'INPUT' : 'BUTTON', type: action === 'upload' ? 'file' : 'button',
    files: [], multiple: true, textContent: '', closest: () => null,
    checkVisibility: () => true, getClientRects: () => [1],
    getAttribute: name => attrs[name] ?? null,
  };
  const window = {};
  window.top = window;
  const transfer = createTransfer({
    scope: 'gam-00000000-0000-4000-8000-000000000000', session: 'session', tabId: 3,
    call: async (tool, action, params) => {
      calls.push(action);
      assert.equal(params.tab_id, 3);
      if (action === 'observe') return { ok: true };
      if (action === 'sync') return { tab_id: wrongTab ? 4 : 3, context_id: 'context', observation_id: 'obs' };
      assert.equal(params.context, 'context');
      assert.equal(params.observation, 'obs');
      return { ok: true, tab_id: 3, value: runInNewContext(params.params.expression, {
        window, location: { origin, pathname: path, search: '', hash: '' },
        document: { querySelectorAll: () => duplicate ? [element, element] : [element] },
      }) };
    },
    client: { async callTool(request) {
      const args = request.arguments;
      calls.push(args.action);
      assert.equal(request.name, 'bsk_interact');
      assert.equal(args.scope, 'gam-00000000-0000-4000-8000-000000000000');
      assert.equal(args.session, 'session');
      assert.equal(args.tab_id, 3);
      assert.equal(args.context, 'context');
      assert.equal(args.observation, 'obs');
      assert.ok(args.expect.some(fact => fact.field === 'exists'));
      if (args.action === 'upload') {
        staged = args.params.files[0];
        assert.equal(args.params.mode, 'input');
        assert.equal(await readFile(staged, 'utf8'), 'test');
      } else {
        staged = args.params.out;
        assert.equal(args.params.overwrite, false);
        if (download) await download(staged);
        else await writeFile(staged, 'downloaded');
      }
      controller?.abort();
      if (error) throw Error('fake MCP error');
      if (permission) return { isError: true, content: [{ text: JSON.stringify({ code: 'permission_denied' }) }] };
      return { content: [{ text: JSON.stringify({ ok: true, tab_id: 3 }) }] };
    } },
  });
  return { transfer, calls, staged: () => staged };
}

test('stages controlled bytes, targets native file input and removes temporary upload', async () => {
  const f = fixture();
  await f.transfer.upload('input[type=file]', [asset()]);
  assert.deepEqual(f.calls, ['observe', 'sync', 'evaluate', 'upload']);
  await assert.rejects(access(dirname(f.staged())), { code: 'ENOENT' });
});

test('rejects unsafe asset types, paths, collisions, invalid bytes and oversized files before browser use', async () => {
  const f = fixture();
  for (const assets of [
    [], [asset('../note.txt')], [asset('C:\\note.txt')], [asset('CON.txt')],
    [asset('file.exe', 'application/octet-stream')], [asset('file.pdf', 'application/pdf')],
    [asset('a.txt'), asset('A.TXT')], [{ ...asset(), path: '/local/file' }],
    [asset('note.txt', 'text/plain', Buffer.alloc(32 * 1024 * 1024 + 1))],
  ]) await assert.rejects(f.transfer.upload('input[type=file]', assets));
  assert.deepEqual(f.calls, []);
});

test('fails closed on foreign routes, duplicate elements and wrong tab', async () => {
  for (const options of [{ origin: 'https://gemini.google.com.evil.test' }, { path: '/usage' },
    { duplicate: true }, { wrongTab: true }]) {
    const f = fixture(options);
    await assert.rejects(f.transfer.upload('input[type=file]', [asset()]));
    assert.ok(!f.calls.includes('upload'));
  }
});

test('captures only the native download output and cleans it', async () => {
  const f = fixture({ action: 'download' });
  assert.deepEqual(await f.transfer.download('button[aria-label="Download image"]'), Buffer.from('downloaded'));
  await assert.rejects(access(dirname(f.staged())), { code: 'ENOENT' });
});

test('rejects non-download buttons and directory or empty download output', async () => {
  const f = fixture({ action: 'download', label: 'Send' });
  await assert.rejects(f.transfer.download('button'));
  assert.ok(!f.calls.includes('download'));
  for (const download of [async file => mkdir(file), async file => writeFile(file, ''),
    async file => writeFile(file, Buffer.alloc(32 * 1024 * 1024 + 1)),
    async file => { await writeFile(file, 'ok'); await writeFile(file + '.extra', 'x'); }]) {
    const f = fixture({ action: 'download', download });
    await assert.rejects(f.transfer.download('button'));
    await assert.rejects(access(dirname(f.staged())), { code: 'ENOENT' });
  }
});

test('cleanup and no replay after ambiguous effect or cancellation', async () => {
  const controller = new AbortController();
  for (const options of [{ error: true }, { controller }]) {
    const f = fixture(options);
    await assert.rejects(f.transfer.upload('input[type=file]', [asset()], options.controller?.signal));
    await assert.rejects(access(dirname(f.staged())), { code: 'ENOENT' });
    await assert.rejects(f.transfer.upload('input[type=file]', [asset()]), /unknown/);
    assert.equal(f.calls.filter(a => a === 'upload').length, 1);
  }
});

test('rejects mismatched accept, cancellation before dispatch and explicit permission denial', async () => {
  const f = fixture({ accept: 'image/*' });
  await assert.rejects(f.transfer.upload('input[type=file]', [asset()]));
  assert.ok(!f.calls.includes('upload'));
  const controller = new AbortController();
  controller.abort();
  const canceled = fixture();
  await assert.rejects(canceled.transfer.upload('input[type=file]', [asset()], controller.signal));
  assert.deepEqual(canceled.calls, []);
  const denied = fixture({ permission: true });
  await assert.rejects(denied.transfer.upload('input[type=file]', [asset()]), { code: 'permission_denied' });
  await assert.rejects(access(dirname(denied.staged())), { code: 'ENOENT' });
});
