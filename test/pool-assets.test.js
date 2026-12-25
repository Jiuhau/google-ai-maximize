import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, link, symlink } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { importAsset, importTaskAsset, readAsset, MAX_ASSET_BYTES } from '../src/gemini/assets.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gam-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  await mkdir(home);
  const accounts = [
    { id: 'a', identity: 'identity-a', browser: 'fixture' },
    { id: 'b', identity: 'identity-b', browser: 'fixture' },
  ];
  const config = () => writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts }));
  await config();
  const file = async (name, data) => {
    const target = path.join(root, name);
    await writeFile(target, data);
    return target;
  };
  return { home, root, file, accounts, config };
}

test('imports a copied opaque asset, isolates account and identity, rejects malformed refs', async t => {
  const { home, file, accounts, config } = await fixture(t);
  const source = await file('large.txt', '材料'.repeat(100000));
  const first = await importAsset(home, 'a', source);
  const second = await importAsset(home, 'a', source);
  assert.notEqual(first.ref, second.ref);
  assert.match(first.ref, /^[a-f0-9]{112}$/);
  await rm(source);
  assert.deepEqual(await readAsset(home, 'a', first.ref), {
    filename: 'large.txt', mimeType: 'text/plain', bytes: Buffer.from('材料'.repeat(100000)),
  });
  await assert.rejects(readAsset(home, 'b', first.ref));
  await assert.rejects(readAsset(home, 'unknown', first.ref));
  for (const bad of ['../a', '..\\a', '/etc/passwd', first.ref + 'x', 'a'.repeat(112)]) {
    await assert.rejects(readAsset(home, 'a', bad));
  }
  accounts[0].identity = 'changed';
  await config();
  await assert.rejects(readAsset(home, 'a', first.ref));
});

test('rejects edited metadata, changed bytes, and link redirection', async t => {
  const { home, file, root } = await fixture(t);
  const source = await file('test.txt', 'some text');
  const { ref } = await importAsset(home, 'a', source);
  const [owner] = await readdir(path.join(home, 'assets'));
  const stored = path.join(home, 'assets', owner, ref.slice(0, 48));
  const original = await readFile(stored);
  await writeFile(stored, Buffer.from(original.toString().replace('test.txt', 'fake.txt')));
  await assert.rejects(readAsset(home, 'a', ref));
  await writeFile(stored, original);
  const other = path.join(root, 'hardlink.txt');
  await link(stored, other);
  await assert.rejects(readAsset(home, 'a', ref));
  await rm(other);
  await rm(stored);
  await link(source, stored);
  await assert.rejects(readAsset(home, 'a', ref));
  await assert.rejects(importAsset(home, 'a', stored));
  const junction = path.join(root, 'junction');
  await symlink(home, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(importAsset(junction, 'a', source));
});

test('checks MIME, limits, filenames, and source links', async t => {
  const { home, root, file } = await fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const wav = Buffer.alloc(46);
  wav.write('RIFF'); wav.writeUInt32LE(38, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(2, 40);
  const box = (name, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8);
    head.write(name, 4);
    return Buffer.concat([head, body]);
  };
  const handler = Buffer.alloc(12); handler.write('vide', 8);
  const video = Buffer.concat([
    box('ftyp', Buffer.from('mp420000')), box('mdat', Buffer.from([1])),
    box('moov', box('trak', box('mdia', box('hdlr', handler)))),
  ]);
  for (const [name, data, mime] of [
    ['pixel.png', png, 'image/png'], ['sheet.csv', 'a,b\n1,2', 'text/csv'],
    ['report.pdf', '%PDF-1.4\n%%EOF\n', 'application/pdf'], ['sound.wav', wav, 'audio/wav'],
    ['clip.mp4', video, 'video/mp4'],
  ]) {
    const imported = await importAsset(home, 'a', await file(name, data));
    assert.equal(imported.mimeType, mime);
    assert.equal((await readAsset(home, 'a', imported.ref)).mimeType, mime);
  }
  for (const [name, data] of [
    ['fake.png', 'MZabc'], ['bad.jpg', png], ['invalid.txt', Buffer.from([0xff])],
    ['script.txt', '#!/bin/sh\nexit'], ['name.exe', 'abc'], ['empty.txt', ''],
    ['huge.txt', Buffer.alloc(MAX_ASSET_BYTES + 1, 65)],
    ['fake.docx', Buffer.from('PK\x03\x04junk')],
  ]) await assert.rejects(importAsset(home, 'a', await file(name, data)));
  const source = await file('regular.txt', 'hello');
  const alias = path.join(root, 'alias.txt');
  await link(source, alias);
  await assert.rejects(importAsset(home, 'a', alias));
  await assert.rejects(importAsset(home, 'a', root + path.sep + '..' + path.sep + path.basename(root) + path.sep + 'regular.txt'));
});

test('references only recorded successful artifacts owned by the registered account', async t => {
  const { home, accounts, config } = await fixture(t);
  let db = new DatabaseSync(path.join(home, 'gemini.sqlite'));
  db.exec('CREATE TABLE owners (accountId TEXT PRIMARY KEY, fingerprint TEXT)');
  for (const account of accounts) db.prepare('INSERT INTO owners VALUES (?, ?)').run(account.id,
    createHash('sha256').update(account.identity).digest('hex'));
  db.close();
  const taskId = randomUUID();
  const dir = path.join(home, 'artifacts', taskId);
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, 'result.txt');
  await writeFile(target, 'result');
  const artifact = { path: target, filename: 'result.txt', mimeType: 'text/plain', sizeBytes: 6 };
  const task = { id: taskId, tool: 'gemini.analyze', status: 'succeeded', accountId: 'a', result: { artifacts: [artifact] } };
  db = new DatabaseSync(path.join(home, 'tasks.sqlite'));
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, data TEXT)');
  const save = () => db.prepare('INSERT OR REPLACE INTO tasks VALUES (?, ?)').run(taskId, JSON.stringify(task));
  save();
  const result = await importTaskAsset(home, 'a', taskId, 'result.txt');
  assert.equal((await readAsset(home, 'a', result.ref)).bytes.toString(), 'result');
  await assert.rejects(importTaskAsset(home, 'b', taskId, 'result.txt'));
  await assert.rejects(importTaskAsset(home, 'a', taskId, '../result.txt'));
  await assert.rejects(importAsset(home, 'a', target));
  artifact.mimeType = 'image/png'; save();
  await assert.rejects(importTaskAsset(home, 'a', taskId, 'result.txt'));
  artifact.mimeType = 'text/plain'; artifact.path = path.join(home, 'outside.txt'); save();
  await assert.rejects(importTaskAsset(home, 'a', taskId, 'result.txt'));
  artifact.path = target; task.status = 'failed'; save();
  await assert.rejects(importTaskAsset(home, 'a', taskId, 'result.txt'));
  task.status = 'succeeded'; save();
  accounts[0].identity = 'new'; await config();
  await assert.rejects(importTaskAsset(home, 'a', taskId, 'result.txt'));
  db.close();
});

test('CLI imports from isolated GAM_HOME with no service', async t => {
  const { home, file } = await fixture(t);
  const source = await file('cli.txt', 'hello');
  const args = ['src/assets-cli.js', 'import', 'a', source];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, GAM_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readAsset(home, 'a', JSON.parse(result.stdout).ref)).bytes.toString(), 'hello');
  const denied = spawnSync(process.execPath, ['src/assets-cli.js', 'import', 'unknown', source],
    { encoding: 'utf8', env: { ...process.env, GAM_HOME: home } });
  assert.equal(denied.status, 1);
});



function storedZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    const entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    entry.writeUInt32LE(0x02014b50);
    local.writeUInt32LE(crc32(data), 14);
    entry.writeUInt32LE(crc32(data), 16);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24);
    local.writeUInt16LE(filename.length, 26); entry.writeUInt16LE(filename.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, filename, data); central.push(entry, filename);
    offset += local.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

test('OOXML lets printer settings through and no other binary part', async t => {
  const { home, file } = await fixture(t);
  for (const [ext, root, main, kind] of [
    ['docx', 'word', 'word/document.xml', 'wordprocessingml.document'],
    ['xlsx', 'xl', 'xl/workbook.xml', 'spreadsheetml.sheet'],
    ['pptx', 'ppt', 'ppt/presentation.xml', 'presentationml.presentation'],
  ]) {
    const mime = 'application/vnd.openxmlformats-officedocument.' + kind;
    const entries = [['[Content_Types].xml', '<Types><Override PartName="/' + main + '" ContentType="' + mime + '.main+xml"/></Types>'], [main, '<root/>']];
    const printer = root + '/printerSettings/printerSettings1.bin';
    const accepted = storedZip([...entries, [printer, 'page setup'], [root + '/printerSettings/printerSettings12.bin', 'more']]);
    assert.equal((await importAsset(home, 'a', await file('printer.' + ext, accepted))).mimeType, mime);
    for (const [index, [name, content]] of [[root + '/embeddings/oleObject1.bin', 'bad'], [root + '/vbaProject.bin', 'bad'],
      [root + '/activeX/activeX1.bin', 'bad'], [root + '/printerSettings/other.bin', 'bad'], [root + '/media/image1.bin', 'bad'],
      ['printerSettings/printerSettings1.bin', 'bad'], [root + '/embeddings/printerSettings/printerSettings1.bin', 'bad'],
      [printer, 'MZ program'], [printer, '\x7fELF program']].entries()) {
      await assert.rejects(importAsset(home, 'a', await file(index + '.' + ext, storedZip([...entries, [name, content]]))), name);
    }
  }
});

test('OOXML distinguishes Office formats and rejects archive traversal, macros and corrupt data', async t => {
  const { home, file } = await fixture(t);
  for (const [ext, main, kind] of [
    ['docx', 'word/document.xml', 'wordprocessingml.document'],
    ['xlsx', 'xl/workbook.xml', 'spreadsheetml.sheet'],
    ['pptx', 'ppt/presentation.xml', 'presentationml.presentation'],
  ]) {
    const mime = 'application/vnd.openxmlformats-officedocument.' + kind;
    const entries = [['[Content_Types].xml', '<Types><Override PartName="/' + main + '" ContentType="' + mime + '.main+xml"/></Types>'], [main, '<root/>']];
    const zip = storedZip(entries);
    const imported = await importAsset(home, 'a', await file('valid.' + ext, zip));
    assert.equal(imported.mimeType, mime);
    for (const name of ['../outside.xml', 'word/vbaProject.bin', 'evil.exe']) {
      await assert.rejects(importAsset(home, 'a', await file('bad.' + ext, storedZip([...entries, [name, 'bad']]))));
    }
    zip[40] ^= 1;
    await assert.rejects(importAsset(home, 'a', await file('corrupt.' + ext, zip)));
  }
});
