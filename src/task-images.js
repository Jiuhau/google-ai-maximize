import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { imageInfo } from './gemini/direct/image.js';

const limit = 4 * 1024 * 1024;
const sources = new Set(['gemini.image', 'flow.image', 'aistudio.image']);
const formats = { png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

function intactPng(bytes) {
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return false;
  let data = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 8;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT' && length) data = true;
    if (type === 'IEND') return data && !length && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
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
  if (imageInfo(bytes)?.mimeType !== mimeType) return;
  if (mimeType === 'image/png' && !intactPng(bytes)) return;
  if (mimeType === 'image/jpeg' && bytes.readUInt16BE(sizeBytes - 2) !== 0xffd9) return;
  if (mimeType === 'image/webp' && bytes.readUInt32LE(4) !== sizeBytes - 8) return;
  if (mimeType === 'image/gif' && (!/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6)) || bytes.at(-1) !== 59)) return;
  return { type: 'image', mimeType, data: bytes.toString('base64') };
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
