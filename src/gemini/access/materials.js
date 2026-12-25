import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { readAsset } from '../assets.js';
import { readAttachment } from '../attachments.js';
import { failure } from './conversations.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function references(input) {
  const refs = [
    ...input.inputRefs ?? [], ...input.imageRefs ?? [],
    input.imageRef, input.maskRef, input.videoRef, input.sourceRef,
  ];
  return [...new Set(refs.filter(Boolean))];
}

function accepts(input, ref, mime) {
  if ([...input.imageRefs ?? [], input.imageRef, input.maskRef].includes(ref) && !mime.startsWith('image/')) return false;
  if (input.videoRef === ref && !mime.startsWith('video/')) return false;
  if (input.sourceRef === ref && mime !== 'image/gif' && !mime.startsWith('video/')) return false;
  return true;
}

// Preflight without retaining file contents. Recheck ownership and bytes on every
// provider read. Inherited attachments are not an authority to upload them again.
export async function materials(home, account, input, inherited = [], tool) {
  const declared = references(input);
  const digests = new Map();
  const used = new Set();
  const denied = () => failure(403, 'Gemini input material unavailable');
  // Direct file analysis also takes the caller's own local path instead of an imported ref.
  const local = tool === 'gemini.analyze' && account.transport === 'gemini-webapi';
  async function load(ref) {
    try {
      const value = local && !/^[a-f0-9]{112}$/.test(ref)
        ? await readAttachment(home, ref) : await readAsset(home, account.id, ref);
      const { filename, mimeType, bytes } = value;
      if (!Buffer.isBuffer(bytes) || !bytes.length || !filename || !mimeType || !accepts(input, ref, mimeType)) throw denied();
      const digest = hash(bytes);
      if (digests.has(ref) && digests.get(ref) !== digest) throw denied();
      digests.set(ref, digest);
      return value;
    } catch (error) {
      // Say why a sensitive file was refused; every other cause stays unnamed.
      throw error?.sensitive ? failure(403, error.message) : denied();
    }
  }
  for (const ref of new Set([...inherited, ...declared])) await load(ref);
  return {
    digests,
    async read(ref) {
      if (!declared.includes(ref)) throw denied();
      const asset = await load(ref);
      used.add(ref);
      return asset;
    },
    verify() {
      if (used.size !== declared.length) throw denied();
    },
  };
}

// Only accept paths returned by this task's own exclusive writer. Never open a
// provider-supplied path. Local file revisions remain distinct from remote IDs.
export function outputs(writeArtifact) {
  const files = new Map();
  function write(filename, data) {
    const bytes = Buffer.from(data);
    if (!bytes.length) throw failure(503, 'Empty Gemini artifact', 'unknown');
    const target = writeArtifact(filename, bytes);
    files.set(target, {
      filename, sizeBytes: bytes.length, digest: hash(bytes),
      header: Buffer.from(bytes.subarray(0, 32)), tail: bytes.subarray(-1024).toString('latin1'),
    });
    return target;
  }

  function collect(items, parentVersionId, save) {
    if (items === undefined) return [];
    const seen = new Set();
    return items.map(item => {
      const file = files.get(item.path);
      if (!file || seen.has(item.path) || !path.isAbsolute(item.path) || path.basename(item.path) !== file.filename
          || file.filename !== item.filename || file.sizeBytes !== item.sizeBytes || !signature(item.mimeType, file)) {
        throw new Error('Invalid artifact');
      }
      seen.add(item.path);
      const artifactId = randomUUID();
      const versionId = item.versionId ?? artifactId;
      const result = {
        artifactId, filename: file.filename, path: item.path, mimeType: item.mimeType,
        sizeBytes: file.sizeBytes, kind: item.mimeType.split('/')[0], versionId,
        parentVersionId, externalId: item.externalId ?? null,
      };
      save(result, file.digest);
      return result;
    });
  }
  return { write, collect };
}

// A cheap independent check in addition to the adapter's format/decoder checks.
function signature(mime, { header, tail, sizeBytes }) {
  if (mime === 'image/png' && (sizeBytes < 33 || header.toString('ascii', 12, 16) !== 'IHDR'
      || tail.slice(-8, -4) !== 'IEND')) return false;
  if (mime === 'audio/wav' && (sizeBytes <= 44 || header.readUInt32LE(4) !== sizeBytes - 8)) return false;
  if (mime === 'application/pdf' && !/%%EOF\s*$/.test(tail)) return false;
  if (['video/mp4', 'audio/mp4'].includes(mime)
      && (sizeBytes < 32 || header.readUInt32BE(0) < 16 || header.readUInt32BE(0) >= sizeBytes)) return false;
  const expected = {
    'image/png': /^89504e470d0a1a0a/,
    'image/jpeg': /^ffd8ff/,
    'image/gif': /^474946383[79]61/,
    'image/webp': /^52494646.{8}57454250/,
    'audio/wav': /^52494646.{8}57415645/,
    'audio/mpeg': /^(494433|ff[e-f])/,
    'audio/ogg': /^4f676753/,
    'audio/flac': /^664c6143/,
    'audio/mp4': /^.{8}66747970/,
    'video/mp4': /^.{8}66747970/,
    'audio/webm': /^1a45dfa3/,
    'video/webm': /^1a45dfa3/,
    'application/pdf': /^255044462d/,
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': /^504b0304/,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': /^504b0304/,
    'text/markdown': /./,
    'text/plain': /./,
    'text/html': /./,
    'application/json': /./,
  };
  return Object.hasOwn(expected, mime) && expected[mime].test(header.toString('hex'));
}
