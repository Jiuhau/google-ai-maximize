import { inflateSync } from 'node:zlib';
import { BrowserError } from '../browser/session.js';

export const maxMediaBytes = 64 * 1024 * 1024;
const invalid = () => { throw new BrowserError('Unsupported or malformed media bytes.', 422); };

function png(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) invalid();
  let offset = 8, width, height, channels, ended = false;
  const compressed = [];
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 12 + size;
    if (end > bytes.length) invalid();
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end - 4);
    let crc = 0xffffffff;
    for (const value of bytes.subarray(offset + 4, end - 4)) {
      crc ^= value;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== bytes.readUInt32BE(end - 4)) invalid();
    if (offset === 8) {
      if (type !== 'IHDR' || size !== 13) invalid();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[data[9]];
      if (!width || !height || !channels || data[8] !== 8 || data.subarray(10).some(Boolean)
          || width * height * channels + height > maxMediaBytes) invalid();
    } else if (type === 'IHDR') invalid();
    if (type === 'IDAT') compressed.push(data);
    if (type === 'IEND') {
      if (size || end !== bytes.length) invalid();
      ended = true;
      break;
    }
    if (/^[A-Z]/.test(type) && !['IHDR', 'IDAT', 'PLTE'].includes(type)) invalid();
    offset = end;
  }
  if (!ended || !compressed.length) invalid();
  const stride = width * channels + 1;
  const decoded = inflateSync(Buffer.concat(compressed), { maxOutputLength: stride * height });
  if (decoded.length !== stride * height) invalid();
  for (let row = 0; row < height; row++) if (decoded[row * stride] > 4) invalid();
  return { mimeType: 'image/png', extension: 'png', width, height };
}

export function wav(bytes) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF'
      || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 12) !== 'WAVE') invalid();
  let offset = 12, format, size;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length % 2);
    if (offset > bytes.length) invalid();
    if (id === 'fmt ') {
      if (format || length !== 16) invalid();
      format = bytes.subarray(start, start + length);
    }
    if (id === 'data') {
      if (size !== undefined) invalid();
      size = length;
    }
  }
  if (offset !== bytes.length || !format || !size || format.readUInt16LE(0) !== 1) invalid();
  const channels = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  const byteRate = format.readUInt32LE(8);
  const align = format.readUInt16LE(12);
  const bits = format.readUInt16LE(14);
  if (![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) || sampleRate < 8000
      || sampleRate > 192000 || align !== channels * bits / 8 || byteRate !== sampleRate * align || size % align) invalid();
  return { mimeType: 'audio/wav', extension: 'wav', durationMs: Math.round(size / byteRate * 1000) };
}

// Restrict to bounded, non-fragmented MP4 with actual media tracks and sample tables.
// Container validation alone cannot establish codec playability.
function mp4(bytes) {
  function boxes(start, end) {
    const result = [];
    while (start + 8 <= end) {
      const size = bytes.readUInt32BE(start);
      if (size < 8 || start + size > end) invalid();
      result.push({ type: bytes.toString('ascii', start + 4, start + 8), start: start + 8, end: start + size });
      start += size;
    }
    if (start !== end) invalid();
    return result;
  }
  function one(nodes, type) {
    const found = nodes.filter(node => node.type === type);
    if (found.length !== 1) invalid();
    return found[0];
  }
  const children = node => boxes(node.start, node.end);
  const top = boxes(0, bytes.length);
  const ftyp = one(top, 'ftyp');
  if (ftyp.start !== 8 || ftyp.end - ftyp.start < 8 || one(top, 'mdat').end - one(top, 'mdat').start < 1) invalid();
  const movie = children(one(top, 'moov'));
  let video, hasAudio = false;
  for (const track of movie.filter(box => box.type === 'trak')) {
    const nodes = children(track);
    const media = children(one(nodes, 'mdia'));
    const handler = one(media, 'hdlr');
    if (handler.end - handler.start < 12) invalid();
    const kind = bytes.toString('ascii', handler.start + 8, handler.start + 12);
    if (!['vide', 'soun'].includes(kind)) continue;
    const table = children(one(children(one(media, 'minf')), 'stbl'));
    for (const type of ['stsd', 'stts', 'stsc', 'stsz', 'stco']) {
      const box = one(table, type);
      const count = type === 'stsz' ? 8 : 4;
      if (box.end - box.start < count + 4 || !bytes.readUInt32BE(box.start + count)) invalid();
    }
    if (kind === 'soun') { hasAudio = true; continue; }
    if (video) invalid();
    const tkhd = one(nodes, 'tkhd');
    const mdhd = one(media, 'mdhd');
    if (tkhd.end - tkhd.start < 84 || mdhd.end - mdhd.start < 24 || bytes[mdhd.start] !== 0) invalid();
    const width = bytes.readUInt32BE(tkhd.end - 8) / 65536;
    const height = bytes.readUInt32BE(tkhd.end - 4) / 65536;
    const rate = bytes.readUInt32BE(mdhd.start + 12);
    const duration = bytes.readUInt32BE(mdhd.start + 16);
    if (!width || !height || !Number.isInteger(width) || !Number.isInteger(height) || !rate || !duration) invalid();
    video = { width, height, durationMs: Math.round(duration / rate * 1000) };
  }
  if (!video) invalid();
  return { mimeType: 'video/mp4', extension: 'mp4', ...video, hasAudio };
}

export function inspectMedia(bytes, kind, declaredMime) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxMediaBytes) invalid();
  try {
    const metadata = { image: png, audio: wav, video: mp4 }[kind]?.(bytes);
    if (!metadata || (declaredMime !== undefined && declaredMime !== metadata.mimeType)) invalid();
    return metadata;
  } catch {
    invalid();
  }
}

// Layer III tables, indexed by the version bits: 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5.
const sampleRates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const bitrates1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const bitrates2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function frame(bytes, offset) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return;
  const version = (bytes[offset + 1] >> 3) & 3;
  const layer = (bytes[offset + 1] >> 1) & 3;
  const bitrate = (version === 3 ? bitrates1 : bitrates2)[bytes[offset + 2] >> 4];
  const sampleRate = sampleRates[version]?.[(bytes[offset + 2] >> 2) & 3];
  if (layer !== 1 || !bitrate || !sampleRate) return;
  const samples = version === 3 ? 1152 : 576;
  const padding = (bytes[offset + 2] >> 1) & 1;
  return { length: Math.floor(samples / 8 * bitrate * 1000 / sampleRate) + padding, seconds: samples / sampleRate };
}

// Walk every frame: a truncated or non-MP3 download must not pass as a finished song.
export function inspectMp3(bytes) {
  const invalid = () => { throw new BrowserError('Unsupported or malformed media bytes.', 422); };
  if (!Buffer.isBuffer(bytes) || bytes.length < 128 || bytes.length > maxMediaBytes) invalid();
  let offset = 0;
  if (bytes.toString('latin1', 0, 3) === 'ID3') {
    const size = bytes.subarray(6, 10).reduce((total, value) => total * 128 + (value & 0x7f), 0);
    offset = 10 + size + (bytes[5] & 0x10 ? 10 : 0);
  }
  let frames = 0;
  let seconds = 0;
  for (let next = frame(bytes, offset); next; next = frame(bytes, offset)) {
    if (offset + next.length > bytes.length) invalid();
    offset += next.length;
    seconds += next.seconds;
    frames++;
  }
  // Trailing metadata (an ID3v1 tag or padding) is small.
  if (frames < 10 || bytes.length - offset > 4096) invalid();
  return { mimeType: 'audio/mpeg', extension: 'mp3', durationMs: Math.round(seconds * 1000) };
}
