// MP3 check for generated music. 集成时改用 direct-media 公共层的媒体校验。
import { BrowserError } from './browser/session.js';
import { maxMediaBytes } from './features/media-bytes.js';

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
