import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { imageInfo } from './gemini/direct/image.js';

const maxRecords = 8192;
const limit = 4 * 1024 * 1024;
const sources = new Set(['gemini.image', 'flow.image', 'aistudio.image']);
const formats = { png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

// Walk container boundaries only. Never inflate or allocate from dimensions.
// Every loop advances within the already bounded preview buffer.
function intactPng(bytes) {
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return false;
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!depths[bytes[25]]?.includes(bytes[24]) || bytes[26] || bytes[27] || bytes[28] > 1) return false;
  let data = 0, palette = false, ended = false, header = 0;
  for (let offset = 8, count = 0; offset + 12 <= bytes.length && count++ < maxRecords;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 8;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'IHDR' && offset !== 8) return false;
    if (type === 'PLTE') {
      if (data || palette || !length || length > 768 || length % 3) return false;
      palette = true;
    }
    if (type === 'IDAT') {
      if (ended || (bytes[25] === 3 && !palette)) return false;
      for (let i = 0; i < length && data + i < 2; i++) header = header * 256 + bytes[offset + 8 + i];
      data += length;
    } else if (data) ended = true;
    if (type === 'IEND') return data >= 8 && (header & 0x0f20) === 0x0800 && header % 31 === 0
      && !length && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
}

function intactGif(b, width, height) {
  if (!/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return false;
  const table = flags => (flags & 128) ? 6 << (flags & 7) : 0;
  let at = 13 + table(b[10]), frames = 0, count = 0;
  while (at < b.length && count++ < maxRecords) {
    const kind = b[at++];
    if (kind === 0x3b) return frames > 0 && at === b.length;
    if (kind === 0x21) {
      if (!b[at++]) return false;
    } else if (kind === 0x2c) {
      if (at + 9 > b.length) return false;
      const w = b.readUInt16LE(at + 4), h = b.readUInt16LE(at + 6);
      if (!w || !h || b.readUInt16LE(at) + w > width || b.readUInt16LE(at + 2) + h > height) return false;
      const local = table(b[at + 8]);
      if (!local && !table(b[10])) return false;
      at += 9 + local;
      const bits = b[at++];
      if (!(bits >= 2 && bits <= 8) || !b[at]) return false;
      const second = b[at] === 1 ? b[at + 3] : b[at + 2];
      const first = b[at + 1] | (second << 8);
      if ((first & ((2 << bits) - 1)) !== (1 << bits)) return false;
      frames++;
    } else return false;
    // Image data and extensions are chains of length-prefixed sub-blocks.
    while (at < b.length && b[at]) at += 1 + b[at];
    if (b[at++] !== 0) return false;
  }
  return false;
}

function intactJpeg(b) {
  let frame = false, quantization = false, huffman = false, scans = 0;
  for (let at = 2, count = 0; at < b.length;) {
    if (++count > maxRecords) return false;
    if (b[at++] !== 255) return false;
    while (b[at] === 255) at++;
    const marker = b[at++];
    if (marker === 0xd9) return scans > 0 && at === b.length;
    if (at + 2 > b.length || !marker || marker === 0xd8) return false;
    const length = b.readUInt16BE(at);
    const end = at + length;
    if (length < 2 || end > b.length) return false;
    if (marker === 0xdb) {
      if (length < 67 || !b[at + 3]) return false;
      quantization = true;
    }
    if (marker === 0xc4) {
      if (length < 20) return false;
      huffman = true;
    }
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (frame || !b[at + 7] || length !== 8 + 3 * b[at + 7]) return false;
      frame = true;
    }
    if (marker !== 0xda) { at = end; continue; }
    if (!frame || !quantization || !huffman || !b[at + 2] || length !== 6 + 2 * b[at + 2]) return false;
    scans++;
    at = end;
    while (at < b.length) {
      if (b[at] !== 255) { at++; continue; }
      const next = b[at + 1];
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
      at += 2;
    }
    if (at === end) return false;
  }
  return false;
}

function intactWebp(b) {
  if (b.readUInt32LE(4) !== b.length - 8) return false;
  let pixels = false;
  for (let at = 12, count = 0; at < b.length;) {
    if (++count > maxRecords) return false;
    if (at + 8 > b.length) return false;
    const kind = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const start = at + 8, end = start + size;
    if (end + (size & 1) > b.length) return false;
    if (kind === 'VP8X' && (at !== 12 || size !== 10 || (b[start] & 2))) return false;
    if (kind === 'VP8 ' || kind === 'VP8L') {
      if (pixels) return false;
      if (kind === 'VP8 ') {
        if (size <= 10 || (b[start] & 17) !== 16 || b.readUIntBE(start + 3, 3) !== 0x9d012a
            || !(b.readUInt16LE(start + 6) & 16383) || !(b.readUInt16LE(start + 8) & 16383)) return false;
        const partition = b.readUIntLE(start, 3) >>> 5;
        if (!partition || 10 + partition >= size) return false;
      } else if (size <= 5 || b[start] !== 47 || b[start + 4] & 0xe0) return false;
      const payload = b.subarray(start + (kind === 'VP8 ' ? 10 : 5), end);
      if (!payload.some(byte => byte !== 0)) return false;
      pixels = true;
    }
    at = end + (size & 1);
  }
  return pixels;
}

function picture(home, id, file, budget) {
  const { filename, path, sizeBytes, mimeType } = file;
  if (typeof filename !== 'string' || !/^[\w.-]+\.(png|jpe?g|gif|webp)$/i.test(filename)
      || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(filename)
      || formats[filename.split('.').at(-1).toLowerCase()] !== mimeType
      || !Number.isSafeInteger(sizeBytes) || sizeBytes < 13 || Math.ceil(sizeBytes / 3) * 4 > budget) return;
  const root = resolve(home, 'artifacts', id);
  if (path !== join(root, filename)) return;
  for (const dir of [resolve(home), dirname(root), root]) {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
  }
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(sizeBytes) || realpathSync.native(path) !== path) return;
  const fd = openSync(path, 'r');
  const bytes = Buffer.alloc(sizeBytes);
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== 1n
        || actual.size !== stat.size || readSync(fd, bytes, 0, sizeBytes, 0) !== sizeBytes) return;
  } finally { closeSync(fd); }
  if (!verifiedImage(bytes, mimeType)) return;
  return { type: 'image', mimeType, data: bytes.toString('base64') };
}

export function verifiedImage(bytes, mimeType) {
  const info = imageInfo(bytes);
  if (info?.mimeType !== mimeType) return;
  if (mimeType === 'image/png' && !intactPng(bytes)) return;
  if (mimeType === 'image/jpeg' && !intactJpeg(bytes)) return;
  if (mimeType === 'image/webp' && !intactWebp(bytes)) return;
  if (mimeType === 'image/gif' && !intactGif(bytes, info.width, info.height)) return;
  return info;
}

export function taskContent(home, task, requestId) {
  const result = { content: [{ type: 'text', text: JSON.stringify(task) }] };
  // Include JSON escaping of the inner JSON, the caller's own id and the stdio newline.
  const size = () => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: requestId, result })) + 1;
  if (size() > limit) {
    const text = '任务文本超过传输上限，请在本机用 gmax get <任务号> 取完整结果。';
    result.content[0].text = JSON.stringify({ id: task.id, status: task.status, note: text });
    return result;
  }
  if (!home || task.status !== 'succeeded' || !sources.has(task.tool)
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.id)
      || !Array.isArray(task.result?.artifacts)) return result;
  for (const file of task.result.artifacts) {
    try {
      const image = picture(home, task.id, file, limit - size());
      if (image) {
        result.content.push(image);
        if (size() > limit) result.content.pop();
      }
    } catch { /* Preview is optional. Keep the complete text and normal artifact paths. */ }
  }
  return result;
}
