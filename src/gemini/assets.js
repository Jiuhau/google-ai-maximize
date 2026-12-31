import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { accountReader } from './access/accounts.js';
import { definitions } from './contracts.js';
import { secretContent, sensitiveFile, sensitivePath } from './sensitive.js';
import { systemPath } from '../platform.js';

export const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_METADATA_BYTES = 4096;
const hash = value => createHash('sha256').update(value).digest('hex');
const invalid = () => new Error('Invalid or unsupported asset');
const unavailable = () => new Error('Asset unavailable or ownership mismatch');

function filenameValid(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 240
    && !/[<>:"/\\|?*\p{Cc}]/u.test(name) && !/[. ]$/u.test(name)
    && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\s*\.|$)/iu.test(name);
}

export async function directory(dir, create = false) {
  const parent = path.dirname(dir);
  if (parent !== dir) await directory(parent, create);
  if (create && parent !== dir) {
    try { await lstat(dir); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { await mkdir(dir, { mode: 0o700 }); }
      catch (race) { if (race.code !== 'EEXIST') throw race; }
    }
  }
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()
      || path.relative(dir, await realpath(dir)) !== '') throw unavailable();
}

async function checkedFile(file) {
  await directory(path.dirname(file));
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
      || path.relative(file, await realpath(file)) !== '') throw unavailable();
  return stat;
}

export async function boundedRead(file, limit) {
  const initial = await checkedFile(file);
  if (!initial.size || initial.size > limit) throw invalid();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== initial.dev || stat.ino !== initial.ino
        || stat.size !== initial.size) throw unavailable();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    const current = await checkedFile(file);
    const final = await handle.stat();
    if (current.ino !== stat.ino || current.dev !== stat.dev || final.size !== stat.size
        || final.mtimeMs !== stat.mtimeMs || final.ctimeMs !== stat.ctimeMs) throw unavailable();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function owner(home, accountId) {
  if (typeof accountId !== 'string' || !accountId) throw unavailable();
  await checkedFile(path.join(home, 'accounts.json'));
  const account = accountReader(home, definitions)().accounts.find(a => a.id === accountId);
  if (!account) throw unavailable();
  // Re-registration of the same local ID with a different identity must not transfer assets.
  return { key: hash(JSON.stringify([account.id, account.identity])), fingerprint: hash(account.identity) };
}

const office = {
  '.docx': ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xlsx': ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.pptx': ['ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
};

// A bounded ZIP directory check for ordinary OOXML archives. No extraction to disk.
function officeMime(bytes, ext) {
  const [main, type] = office[ext];
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) throw invalid();
  const end = bytes.length - 22;
  if (bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt32LE(end + 4) !== 0
      || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10)
      || bytes.readUInt16LE(end + 20) !== 0) throw invalid();
  const count = bytes.readUInt16LE(end + 10);
  let pos = bytes.readUInt32LE(end + 16);
  if (!count || count > 4096 || pos + bytes.readUInt32LE(end + 12) !== end) throw invalid();
  const start = pos;
  const names = new Set();
  // Printer settings are ordinary page setup data that Office adds to many files. It is the one
  // binary part let through; its bytes are still checked for an executable header below.
  const printer = new RegExp('^' + main.split('/')[0] + '/printerSettings/printerSettings\\d{1,4}\\.bin$');
  let total = 0;
  let contentTypes;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || bytes.readUInt32LE(pos) !== 0x02014b50) throw invalid();
    const flags = bytes.readUInt16LE(pos + 8);
    const method = bytes.readUInt16LE(pos + 10);
    const compressed = bytes.readUInt32LE(pos + 20);
    const size = bytes.readUInt32LE(pos + 24);
    const length = bytes.readUInt16LE(pos + 28);
    const next = pos + 46 + length + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
    const local = bytes.readUInt32LE(pos + 42);
    if (next > end || flags & 1 || ![0, 8].includes(method) || local + 30 > start
        || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 8) !== method
        || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 26) !== length) throw invalid();
    const name = bytes.subarray(pos + 46, pos + 46 + length).toString('utf8');
    if (!name || name.startsWith('/') || /[\\:\p{Cc}]/u.test(name)
        || name.split('/').some(part => part === '..' || part === '.')
        || names.has(name.toLowerCase())
        || !printer.test(name) && /(?:vbaProject|activex|embeddings|\.exe$|\.dll$|\.bin$|\.js$|\.vbs$|\.ps1$)/i.test(name)) throw invalid();
    names.add(name.toLowerCase());
    const data = local + 30 + length + bytes.readUInt16LE(local + 28);
    if (data + compressed > start || !bytes.subarray(local + 30, local + 30 + length)
      .equals(bytes.subarray(pos + 46, pos + 46 + length))) throw invalid();
    total += size;
    if (total > 100 * 1024 * 1024) throw invalid();
    const part = bytes.subarray(data, data + compressed);
    const decoded = method === 0 ? part : inflateRawSync(part, { maxOutputLength: Math.max(1, size) });
    if (decoded.length !== size || crc32(decoded) !== bytes.readUInt32LE(pos + 16)
        || decoded.subarray(0, 2).toString() === 'MZ' || decoded.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))) throw invalid();
    if (name === '[Content_Types].xml' || name === main) {
      if (!size || size > 10 * 1024 * 1024) throw invalid();
      if (name === '[Content_Types].xml') contentTypes = decoded.toString('utf8');
      else if (!decoded.toString('utf8').trimStart().startsWith('<')) throw invalid();
    }
    pos = next;
  }
  if (pos !== end || !names.has(main) || !contentTypes
      || !contentTypes.includes(type + '.main+xml') || /macroEnabled|vbaProject|activex/i.test(contentTypes)) throw invalid();
  return type;
}

function mp4Mime(bytes, ext) {
  // Validate bounded ISO BMFF boxes and track handler types.
  const handlers = new Set();
  const top = new Set();
  function boxes(start, end, depth) {
    for (let pos = start; pos < end;) {
      if (end - pos < 8) throw invalid();
      let size = bytes.readUInt32BE(pos);
      const type = bytes.toString('ascii', pos + 4, pos + 8);
      let header = 8;
      if (size === 1) {
        if (end - pos < 16) throw invalid();
        const wide = bytes.readBigUInt64BE(pos + 8);
        if (wide > BigInt(end - pos)) throw invalid();
        size = Number(wide);
        header = 16;
      } else if (size === 0) size = end - pos;
      if (size < header || size > end - pos) throw invalid();
      if (depth === 0) top.add(type);
      if (type === 'hdlr' && depth === 3 && size >= header + 12) {
        handlers.add(bytes.toString('ascii', pos + header + 8, pos + header + 12));
      }
      if ((depth === 0 && type === 'moov') || (depth === 1 && type === 'trak')
          || (depth === 2 && type === 'mdia')) boxes(pos + header, pos + size, depth + 1);
      pos += size;
    }
  }
  boxes(0, bytes.length, 0);
  if (!top.has('ftyp') || !top.has('moov') || !top.has('mdat')) throw invalid();
  if (ext === '.m4a' && handlers.has('soun') && !handlers.has('vide')) return 'audio/mp4';
  if (handlers.has('vide') && ext === '.mp4') return 'video/mp4';
  if (handlers.has('vide') && ext === '.mov') return 'video/quicktime';
  throw invalid();
}

export function identify(filename, bytes, limit = MAX_ASSET_BYTES) {
  if (!filenameValid(filename) || !bytes.length || bytes.length > limit) throw invalid();
  const ext = path.extname(filename).toLowerCase();
  const starts = value => bytes.subarray(0, value.length).equals(Buffer.from(value, 'latin1'));
  const at = (offset, value) => bytes.subarray(offset, offset + value.length).toString('latin1') === value;
  // Reject common executable signatures, including renamed text executables.
  if (starts('MZ') || starts('\x7fELF') || starts('#!') || starts('\xca\xfe\xba\xbe')
      || starts('\xcf\xfa\xed\xfe') || starts('\xfe\xed\xfa\xcf')) throw invalid();
  if (Object.hasOwn(office, ext)) return officeMime(bytes, ext);
  if (ext === '.png' && starts('\x89PNG\r\n\x1a\n') && at(12, 'IHDR') && at(bytes.length - 8, 'IEND')) return 'image/png';
  if (['.jpg', '.jpeg'].includes(ext) && starts('\xff\xd8\xff') && at(bytes.length - 2, '\xff\xd9')) return 'image/jpeg';
  if (ext === '.gif' && (starts('GIF87a') || starts('GIF89a')) && bytes.length >= 14 && bytes.at(-1) === 0x3b) return 'image/gif';
  if (ext === '.webp' && starts('RIFF') && at(8, 'WEBP') && bytes.length >= 20 && bytes.readUInt32LE(4) === bytes.length - 8) return 'image/webp';
  if (ext === '.pdf' && starts('%PDF-') && /%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1'))) return 'application/pdf';
  if (ext === '.wav' && starts('RIFF') && at(8, 'WAVE') && bytes.length >= 44 && bytes.readUInt32LE(4) === bytes.length - 8) return 'audio/wav';
  if (ext === '.mp3' && bytes.length >= 10 && (starts('ID3') || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  if (['.mp4', '.m4a', '.mov'].includes(ext) && bytes.length >= 16 && at(4, 'ftyp')
      && bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length) {
    return mp4Mime(bytes, ext);
  }
  const textTypes = { '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values' };
  if (Object.hasOwn(textTypes, ext)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || !text.trim()
        || /^\s*(?:#!|<\?php|<script\b|<!doctype\s+html|<html\b|@echo\s+off)/i.test(text)) throw invalid();
    return textTypes[ext];
  }
  throw invalid();
}

async function storeAsset(home, accountOwner, filename, bytes, declaredMime) {
  const mimeType = identify(filename, bytes);
  if (declaredMime !== undefined && declaredMime !== mimeType) throw invalid();
  const nonce = randomBytes(24).toString('hex');
  const metadata = Buffer.from(JSON.stringify({ owner: accountOwner, filename, mimeType, sizeBytes: bytes.length }));
  const envelope = Buffer.concat([metadata, Buffer.from('\n'), bytes]);
  const ref = nonce + hash(Buffer.concat([Buffer.from(nonce), envelope]));
  const dir = path.join(home, 'assets', accountOwner);
  await directory(dir, true);
  const target = path.join(dir, nonce);
  const handle = await open(target, 'wx', 0o600);
  try { await handle.writeFile(envelope); await handle.sync(); }
  finally { await handle.close(); }
  return { ref, filename, mimeType, sizeBytes: bytes.length };
}

// An explicit local file named by the caller. `home` itself is never readable this way.
function localSource(home, file) {
  const source = systemPath(path.resolve(file));
  if (process.platform === 'win32' && !/^[a-z]:\\/i.test(source)) throw invalid();
  const relative = path.relative(home, source);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw invalid();
  // Reject alternate data streams and explicit parent traversal, even on the operator CLI.
  if (file.split(/[\\/]/).includes('..') || !filenameValid(path.basename(source))
      || (process.platform === 'win32' && source.slice(2).includes(':'))) throw invalid();
  if (sensitivePath(source)) throw sensitiveFile();
  return source;
}

// An explicit local file of any name `limitFor` gives a size to, for attachments.js.
export async function readNamedFile(home, file, limitFor) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid();
  const source = localSource(path.resolve(home), file);
  const filename = path.basename(source);
  const limit = limitFor(filename);
  if (!limit) throw invalid();
  return { filename, bytes: allowed(await boundedRead(source, limit)) };
}

function allowed(bytes) {
  if (secretContent(bytes)) throw sensitiveFile();
  return bytes;
}

export async function readLocalFile(home, file, limit = 4 * 1024 * 1024) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw invalid();
  const source = localSource(path.resolve(home), file);
  const filename = path.basename(source);
  if (!/\.(txt|pdf|png)$/i.test(filename)) throw invalid();
  const bytes = allowed(await boundedRead(source, limit));
  return { filename, mimeType: identify(filename, bytes), bytes };
}

export async function importAsset(home, accountId, file) {
  home = path.resolve(home);
  const { key: accountOwner } = await owner(home, accountId);
  const source = localSource(home, file);
  return storeAsset(home, accountOwner, path.basename(source), allowed(await boundedRead(source, MAX_ASSET_BYTES)));
}

export async function readAsset(home, accountId, ref) {
  if (typeof ref !== 'string' || !/^[a-f0-9]{112}$/.test(ref)) throw unavailable();
  try {
    home = path.resolve(home);
    const { key: accountOwner } = await owner(home, accountId);
    const nonce = ref.slice(0, 48);
    const envelope = await boundedRead(path.join(home, 'assets', accountOwner, nonce), MAX_ASSET_BYTES + MAX_METADATA_BYTES);
    if (hash(Buffer.concat([Buffer.from(nonce), envelope])) !== ref.slice(48)) throw unavailable();
    const split = envelope.indexOf(10);
    if (split < 1 || split >= MAX_METADATA_BYTES) throw unavailable();
    const metadata = JSON.parse(envelope.subarray(0, split).toString('utf8'));
    const bytes = envelope.subarray(split + 1);
    if (metadata.owner !== accountOwner || metadata.sizeBytes !== bytes.length
        || identify(metadata.filename, bytes) !== metadata.mimeType) throw unavailable();
    return { filename: metadata.filename, mimeType: metadata.mimeType, bytes };
  } catch {
    throw unavailable();
  }
}

export async function importTaskAsset(home, accountId, taskId, filename) {
  home = path.resolve(home);
  const { key: accountOwner, fingerprint } = await owner(home, accountId);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(taskId) || !filenameValid(filename)) throw invalid();
  const ownership = await readDatabase(path.join(home, 'gemini.sqlite'), db =>
    db.prepare('SELECT fingerprint FROM owners WHERE accountId = ?').get(accountId));
  if (ownership?.fingerprint !== fingerprint) throw unavailable();
  const database = path.join(home, 'tasks.sqlite');
  const task = await readDatabase(database, db => {
    const row = db.prepare('SELECT data FROM tasks WHERE id = ?').get(taskId);
    return row && JSON.parse(row.data);
  });
  if (task?.id !== taskId || task.accountId !== accountId || task.status !== 'succeeded'
      || !task.tool?.startsWith('gemini.')) throw unavailable();
  const target = path.join(home, 'artifacts', taskId, filename);
  const matches = task.result?.artifacts?.filter(item => item.filename === filename);
  if (matches?.length !== 1 || matches[0].path !== target || typeof matches[0].mimeType !== 'string') throw unavailable();
  const bytes = await boundedRead(target, MAX_ASSET_BYTES);
  if (matches[0].sizeBytes !== bytes.length) throw invalid();
  return storeAsset(home, accountOwner, filename, bytes, matches[0].mimeType);
}

async function readDatabase(database, read) {
  await checkedFile(database);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await checkedFile(database + suffix); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // Loaded on use: the file rules above are imported by modules that must not load SQLite.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(database, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}
