import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudioTools, setStudioAccount } from '../src/aistudio.js';
import { inspectImage } from '../src/aistudio-image.js';

const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('0000050000000300', 'hex'), Buffer.alloc(9)]);
// An APP0 block and a table come before the frame header with the size.
const jpg = Buffer.from('ffd8ffe000044a46ffc400040000ffc00011080300050003', 'hex');

// A worker with real pipes that hands over the pictures named in the prompt.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    fs.writeFileSync(path.join(process.env.GAM_HOME, 'request.json'), raw);
    const files = request.prompt.split(' ').map((data, i) => {
      const bytes = Buffer.from(data, 'hex'), name = 'image-' + (i + 1) + '.jpg';
      fs.writeFileSync(path.join(request.stagingDir, name), bytes);
      return { name, sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    process.stdout.write('{"event":"submitted"}\\n' + JSON.stringify({ ok: true, result: { model: request.model, generationSeconds: 1, files } }) + '\\n');
  });
`;

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-aistudio-image-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setStudioAccount(home, 'a');
  const gemini = { dedicated: () => true, occupy: (_, run) => run() };
  const tool = createStudioTools(home, gemini, { spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) })
    .find(({ name }) => name === 'aistudio.image');
  return { home, tool,
    request: () => JSON.parse(readFileSync(join(home, 'request.json'), 'utf8')),
    run: input => tool.execute(tool.inputSchema.parse({ requestId: 'r', ...input }), { accountId: 'a',
      writeArtifact(name, data) { const path = join(home, name); writeFileSync(path, data); return path; } }) };
}

test('pictures are saved as artifacts with their size', async t => {
  const f = fixture(t);
  const file = join(f.home, '原图.png');
  writeFileSync(file, png);
  assert.equal(f.tool.bind({ files: [file] }), 'a');
  assert.throws(() => f.tool.bind({ files: [join(f.home, 'missing.png')] }), { statusCode: 400 });
  const prompt = `${png.toString('hex')} ${jpg.toString('hex')}`;
  const { artifacts, ...result } = await f.run({ prompt, files: [file], aspectRatio: '16:9', resolution: '1K' });
  assert.deepEqual(result, { model: 'gemini-nano-banana-3', generationSeconds: 1 });
  assert.deepEqual(artifacts.map(({ path, ...rest }) => rest), [
    { filename: 'image-1.jpg', sizeBytes: png.length, mimeType: 'image/png', width: 1280, height: 768 },
    { filename: 'image-2.jpg', sizeBytes: jpg.length, mimeType: 'image/jpeg', width: 1280, height: 768 }]);
  assert.deepEqual(readFileSync(artifacts[0].path), png);
  const { stagingDir, ...request } = f.request();
  assert.deepEqual(request, { accountId: 'a', action: 'image', prompt, model: 'gemini-nano-banana-3', aspectRatio: '16:9',
    resolution: '1K', files: [file] });
});

test('a file that is no picture is reported as not downloaded', async t => {
  await assert.rejects(fixture(t).run({ prompt: '3c68746d6c3e' }), { code: 'DOWNLOAD_FAILED', remoteState: 'completed' });
});

test('fields outside the contract are refused', t => {
  const { tool } = fixture(t);
  for (const fields of [{ model: 'gemini-4-hydrogen' }, { aspectRatio: '7:5' }, { resolution: '3K' }, { background: 'red' }, { files: [] },
    { files: ['a.png'] }, { files: ['C:\\a.txt'] }, { count: 2 }, { prompt: ' ' }]) {
    assert.equal(tool.inputSchema.safeParse({ prompt: '猫', requestId: 'r', ...fields }).success, false, JSON.stringify(fields));
  }
  assert.ok(tool.inputSchema.safeParse({ prompt: '猫', requestId: 'r', files: [process.platform === 'win32' ? 'C:/图/a.JPEG' : '/图/a.JPEG'] }).success);
});

test('the size is read from WebP headers too', () => {
  const webp = (type, body) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP' + type + '\0\0\0\0', 'latin1'), Buffer.from(body, 'hex')]);
  const size = { mimeType: 'image/webp', width: 1280, height: 768 };
  assert.deepEqual(inspectImage(webp('VP8X', '00000000ff0400ff0200')), size);
  assert.deepEqual(inspectImage(webp('VP8L', '2fffc4bf0000')), size);
  assert.deepEqual(inspectImage(webp('VP8 ', '0000009d012a00050003')), size);
  assert.equal(inspectImage(Buffer.from('ffd8ff', 'hex')), undefined);
});
