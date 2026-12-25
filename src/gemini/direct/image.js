// gemini.image over the direct worker. Edits and blends upload imported assets.
import { chosen, imageAspects, imageSizes } from '../media-options.js';

// Dimensions read from the delivered bytes, never from the reply.
export function imageInfo(bytes) {
  let mimeType, width, height;
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    [mimeType, width, height] = ['image/png', bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker === 0xff) { at++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        [mimeType, height, width] = ['image/jpeg', bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 7)];
        break;
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  } else if (bytes.length >= 10 && bytes.toString('ascii', 0, 4) === 'GIF8') {
    [mimeType, width, height] = ['image/gif', bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  } else if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('ascii', 12, 16);
    mimeType = 'image/webp';
    if (chunk === 'VP8X') [width, height] = [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
    else if (chunk === 'VP8 ') [width, height] = [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    else if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const packed = bytes.readUInt32LE(21);
      [width, height] = [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
    }
  }
  return mimeType && width > 0 && height > 0 ? { mimeType, width, height } : undefined;
}

export default {
  name: 'gemini.image',
  action: 'image',
  operations: ['generate', 'edit', 'blend'],
  reads: ['get'],
  // Reading back adds no authority beyond creating, so an accepted account needs no new record.
  impliedRead: true,
  refs: input => input.operation === 'edit' ? [input.imageRef]
    : input.operation === 'blend' ? input.imageRefs : [],
  // null: the request asks for something this path cannot guarantee.
  fields(input) {
    if (input.maskRef !== undefined || (input.count ?? 1) !== 1) return null;
    return chosen(input, { aspectRatio: imageAspects, size: imageSizes }) ?? null;
  },
  result({ input, reply, files, write, invalid }) {
    const pictures = input.count ? files.slice(0, input.count) : files;
    const details = pictures.map(file => imageInfo(file.bytes));
    if (details.some(info => !info)) throw invalid();
    return {
      externalId: reply.externalConversationId,
      externalConversationId: reply.externalConversationId,
      width: details[0].width, height: details[0].height, count: pictures.length,
      artifacts: pictures.map((file, index) => write(file.name, file.bytes, details[index].mimeType)),
    };
  },
};
