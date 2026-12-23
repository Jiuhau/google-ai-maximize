import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudioTools, setStudioAccount } from '../src/aistudio.js';

const integer = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([integer(body.length + 8), Buffer.from(type), body]);
};
// 1280x720, 4 seconds, without sound, behind as much picture data as asked for.
function mp4(size = 1) {
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(1280 * 65536, 76); tkhd.writeUInt32BE(720 * 65536, 80);
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(1000, 12); mdhd.writeUInt32BE(4000, 16);
  const table = box('stbl', ...['stsd', 'stts', 'stsc', 'stco'].map(type => box(type, integer(0), integer(1))),
    box('stsz', integer(0), integer(0), integer(1)));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(size)),
    box('moov', box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd),
      box('hdlr', Buffer.alloc(8), Buffer.from('vide')), box('minf', table))))]);
}

// Hands over the test's file `video.bin`. The prompt says what goes wrong.
const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw), home = process.env.GAM_HOME;
    fs.writeFileSync(path.join(home, 'request.json'), raw);
    const end = reply => process.stdout.write('{"event":"submitted"}\\n' + JSON.stringify(reply) + '\\n');
    if (request.prompt === 'SLOW') return end({ ok: false, error: { code: 'REPLY_TIMEOUT', remoteState: 'unknown', message: '页面显示远端已经开始生成。' } });
    const bytes = fs.readFileSync(path.join(home, 'video.bin'));
    fs.writeFileSync(path.join(request.stagingDir, 'video.mp4'), bytes);
    end({ ok: true, result: { model: request.model, generationSeconds: 24.2, file: { name: 'video.mp4', sizeBytes: bytes.length,
      sha256: request.prompt === 'DAMAGED' ? 'x' : crypto.createHash('sha256').update(bytes).digest('hex') } } });
  });
`;

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gam-aistudio-video-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setStudioAccount(home, 'a');
  const spawned = [];
  const tool = createStudioTools(home, { dedicated: () => true, occupy: (_, run) => run() }, {
    spawnProcess: (python, args, options) => { spawned.push(args); return spawn(process.execPath, ['-e', script], options); },
  }).find(({ name }) => name === 'aistudio.video');
  const parse = fields => tool.inputSchema.parse({ prompt: '一只纸船', requestId: 'r', ...fields });
  return {
    home, tool, spawned, parse,
    deliver: bytes => writeFileSync(join(home, 'video.bin'), bytes),
    request: () => JSON.parse(readFileSync(join(home, 'request.json'), 'utf8')),
    async make(fields) {
      const input = parse(fields);
      return tool.execute(input, { accountId: tool.bind(input), writeArtifact(name, bytes) {
        writeFileSync(join(home, name), bytes);
        return join(home, name);
      } });
    },
  };
}

test('a video is saved with its length and size, and the worker gets the settings', async t => {
  const f = fixture(t);
  const image = join(f.home, '图.png');
  writeFileSync(image, 'x');
  f.deliver(mp4());
  const { artifacts: [file], ...result } = await f.make({ images: [image], durationSeconds: 10, aspectRatio: '16:9', resolution: '720p' });
  assert.deepEqual(result, { model: 'gemini-omni-1.2-flash', generationSeconds: 24.2, format: 'mp4',
    durationMs: 4000, width: 1280, height: 720, hasAudio: false });
  assert.deepEqual([file.filename, file.mimeType, file.sizeBytes], ['video.mp4', 'video/mp4', mp4().length]);
  assert.deepEqual(readFileSync(file.path), mp4());
  const { stagingDir, ...request } = f.request();
  assert.deepEqual(request, { accountId: 'a', action: 'video', model: 'gemini-omni-1.2-flash', prompt: '一只纸船',
    durationSeconds: 10, aspectRatio: '16:9', resolution: '720p', files: [image] });
  assert.ok(!existsSync(stagingDir));
  assert.match(f.spawned[0][1], /direct[\\/]aistudio_video\.py$/);
  assert.ok(!JSON.stringify(f.spawned).includes('纸船'));
});

test('left out, the settings are those the page starts with', async t => {
  const f = fixture(t);
  f.deliver(mp4());
  await f.make();
  const { durationSeconds, aspectRatio, resolution, files } = f.request();
  assert.deepEqual([durationSeconds, aspectRatio, resolution, files], [10, 'Auto', '360p', undefined]);
});

test('a file too large to be checked whole still tells its length, and an odd one is kept', async t => {
  const f = fixture(t);
  f.deliver(mp4(65 * 1024 * 1024));
  assert.equal((await f.make()).durationMs, 4000);
  f.deliver(Buffer.from('something else'));
  const odd = await f.make();
  assert.deepEqual([odd.durationMs, odd.width, odd.artifacts.length], [null, null, 1]);
});

test('failures say whether it was sent', async t => {
  const f = fixture(t);
  f.deliver(mp4());
  await assert.rejects(f.make({ prompt: 'DAMAGED' }), { code: 'DOWNLOAD_FAILED', remoteState: 'completed' });
  await assert.rejects(f.make({ prompt: 'SLOW' }), error => error.remoteState === 'unknown' && /^REPLY_TIMEOUT: .*已经开始生成/.test(error.message));
});

test('settings the page does not have and unusable pictures are refused before anything runs', t => {
  const f = fixture(t);
  for (const fields of [{ prompt: ' ' }, { durationSeconds: 5 }, { durationSeconds: 15 }, { durationSeconds: '10' }, { aspectRatio: '1:1' },
    { resolution: '8k' }, { model: 'veo' }, { images: [] }, { images: ['a.png'] }, { fps: 30 }]) {
    assert.throws(() => f.parse(fields), JSON.stringify(fields));
  }
  const text = join(f.home, 'a.txt'), empty = join(f.home, 'empty.png');
  writeFileSync(text, 'x');
  writeFileSync(empty, '');
  for (const image of [text, empty, join(f.home, 'missing.png')]) {
    assert.throws(() => f.tool.bind(f.parse({ images: [image] })), { statusCode: 400 });
  }
  assert.throws(() => f.tool.bind(f.parse({ accountId: 'b' })), { statusCode: 404 });
  assert.equal(f.spawned.length, 0);
});
