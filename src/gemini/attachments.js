// What a subscription account's file analysis can accept beyond the single TXT, PDF or PNG of
// features/analyze.js. Which of it is switched on is in attachment-types.js. Twin of direct/attachments.py.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BrowserError } from './browser/session.js';
import { imageInfo } from './direct/image.js';
import { identify, readLocalFile, readNamedFile } from './assets.js';
import { published, widened } from './attachment-types.js';
import { secretContent } from './sensitive.js';

export const MAX_FILES = 10; // the web client's own limit per message
const plain = ['txt', 'pdf', 'png'];
// Far below what the web takes (100 MB a file): every byte passes through this service.
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
export const MAX_TEXT_BYTES = 1024 * 1024;

const each = (kind, extensions) => extensions.split(' ').map(extension => [extension, kind]);
export const kinds = Object.freeze(Object.fromEntries([
  ...each('text', 'txt md csv tsv json py js ts java c cpp h go rs html css xml yaml yml sql log'),
  ...each('pdf', 'pdf'),
  ...each('image', 'png jpg jpeg webp gif'),
  ...each('document', 'docx xlsx pptx'),
  ...each('audio', 'mp3 wav m4a'),
  ...each('video', 'mp4 mov'),
]));
export const extensions = Object.freeze(Object.keys(kinds));

const fileName = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._()[\]（）【】+,&=@'!#$%~-]{0,150}\.[a-z0-9]{1,5}$/iu;
const refuse = message => { throw new BrowserError(message, 400); };

// How executables start: Windows, ELF, Java classes and fat binaries, Mach-O either way round.
const programHeads = ['4d5a', '7f454c46', 'cafebabe', 'cffaedfe', 'feedfacf', 'cefaedfe', 'feedface']
  .map(head => Buffer.from(head, 'hex'));

export const extensionOf = filename => path.extname(filename).slice(1).toLowerCase();

export const sizeLimit = filename => kinds[extensionOf(filename)] === 'text' ? MAX_TEXT_BYTES : MAX_FILE_BYTES;

// Throws unless the name, the size and the bytes agree on an accepted type.
export function material(asset) {
  const { bytes, filename } = asset ?? {};
  const kind = typeof filename === 'string' && fileName.test(filename) && kinds[extensionOf(filename)];
  if (!kind || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > sizeLimit(filename)) {
    refuse('Unsupported or oversized input file.');
  }
  if (secretContent(bytes)) refuse('This file holds credentials and is never uploaded.');
  if (kind === 'text') {
    // TXT keeps every check it always had. The newer text types may start with #! or markup.
    if (extensionOf(filename) === 'txt') {
      try { identify(filename, bytes); } catch { refuse('Unreadable or mismatched input file.'); }
    }
    if (programHeads.some(head => bytes.subarray(0, head.length).equals(head))) refuse('Programs are never uploaded.');
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Refused below. */ }
    if (!text?.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) refuse('Unreadable text file.');
    return { kind, mimeType: 'text/plain', lines: text.replace(/\r\n/g, '\n').split('\n') };
  }
  let mimeType;
  try { mimeType = identify(filename, bytes); } catch { refuse('Unreadable or mismatched input file.'); }
  if (kind !== 'image') return { kind, mimeType };
  const size = imageInfo(bytes);
  if (size?.mimeType !== mimeType || size.width * size.height > 40_000_000) refuse('Unreadable or oversized image.');
  return { kind, mimeType, width: size.width, height: size.height };
}

// A caller's own local path, checked like every other local read.
export async function readAttachment(home, file) {
  if (!widened()) return readLocalFile(home, file);
  const asset = await readNamedFile(home, file, name => kinds[extensionOf(name)] ? sizeLimit(name) : 0);
  // TXT, PDF and PNG pass the check they always did. What only the wider rules allow is judged
  // by them, here or when the files are put together.
  const mimeType = plain.includes(extensionOf(asset.filename))
    ? identify(asset.filename, asset.bytes) : material(asset).mimeType;
  return { ...asset, mimeType };
}

// Several files of one message: what each is, and what the worker must find in its staging.
export function bundle(assets) {
  if (!widened() || !assets.length || assets.length > Math.min(published.maxFiles, MAX_FILES)) {
    refuse('Unsupported number of files.');
  }
  if (!assets.every(asset => [...plain, ...published.types].includes(extensionOf(asset.filename ?? '')))) {
    refuse('Unsupported input file type.');
  }
  const materials = assets.map(asset => ({ ...material(asset), filename: asset.filename }));
  if (new Set(assets.map(asset => asset.filename.toLowerCase())).size !== assets.length) {
    refuse('Attached files must have different names.');
  }
  if (assets.reduce((total, asset) => total + asset.bytes.length, 0) > MAX_TOTAL_BYTES) {
    refuse('Attached files are too large together.');
  }
  const files = assets.map(asset => ({ name: asset.filename, sizeBytes: asset.bytes.length,
    sha256: createHash('sha256').update(asset.bytes).digest('hex') }));
  return { materials, files, digest: combined(files.map(file => file.sha256)) };
}

// Ties a follow-up to the same files in any order; one file keeps its plain digest.
export const combined = digests => digests.length === 1 ? digests[0]
  : createHash('sha256').update([...digests].sort().join('\n')).digest('hex');

const locators = {
  text: 'line (1-based integer) and quote (exact entire original line)',
  pdf: 'page (1-based integer) and quote (original words on that page)',
  image: 'region ([x,y,width,height] in original image pixels) and quote (visible content description)',
  document: 'page (1-based page or slide number) or sheet (sheet name), and quote (original words there)',
  audio: 'timeRange (like "00:05-00:09") and quote (what is heard there)',
  video: 'timeRange (like "00:05-00:09") and quote (what is seen or heard there)',
};

export function bundlePrompt(prompt, materials, language, outputFormat) {
  const groups = [...new Set(materials.map(item => item.kind))]
    .map(kind => kind + ' files: ' + locators[kind]).join('; ');
  return prompt.replace(/\r\n/g, '\n')
    + '\n\nUse the attached original files: ' + materials.map(item => item.filename).join(', ')
    + '. Return only a JSON object with answer (string) and evidence (array of objects with file (the exact attached file name) and, by file type, '
    + groups + '). Include evidence for each key claim; if unable to read a file, give no evidence for it.'
    + (outputFormat === 'table' ? ' Format answer as a Markdown table inside that string.' : '')
    + (language ? ' Write answer in this language: ' + language + '. Never translate quotes copied from a file.' : '');
}

// Where one piece of evidence sits in its file, or undefined when it cannot be in there.
function located(item, { kind, lines, width, height }) {
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const words = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
  if (kind === 'text') {
    return positive(item.line) && lines[item.line - 1] === item.quote
      ? { lineRange: { start: item.line, end: item.line }, status: 'verified' } : undefined;
  }
  const at = (key, ok) => ok(item[key]) ? { [key]: item[key], status: 'modelReported' } : undefined;
  if (kind === 'pdf') return at('page', positive);
  if (kind === 'document') return at('page', positive) ?? at('sheet', words);
  if (kind === 'audio' || kind === 'video') return at('timeRange', words);
  const region = item.region;
  if (!Array.isArray(region) || region.length !== 4 || !region.every(Number.isSafeInteger)) return;
  const [x, y, w, h] = region;
  return x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height
    ? { region: { x, y, width: w, height: h }, status: 'modelReported' } : undefined;
}

// The single-file rule of features/analyze.js, with each piece naming its file.
export function verifyBundle(json, materials, inputRefs) {
  const value = JSON.parse(json);
  if (typeof value?.answer !== 'string' || !value.answer.trim()
      || !Array.isArray(value.evidence) || !value.evidence.length) throw new Error('Material evidence missing');
  const videos = materials.filter(entry => entry.kind === 'video');
  const evidence = value.evidence.flatMap(item => {
    let index = materials.findIndex(entry => entry.filename === item?.file);
    // The web app renames an attached video to video_<n>; with one video it can only be that one.
    if (index < 0 && videos.length === 1 && /^video_\d+\./.test(item?.file)
        && extensionOf(item.file) === extensionOf(videos[0].filename)) index = materials.indexOf(videos[0]);
    const place = index >= 0 && typeof item.quote === 'string' && item.quote.trim()
      && located(item, materials[index]);
    if (!place) {
      // As in features/analyze.js, a region that does not fit its image drops only that piece.
      if (materials[index]?.kind === 'image') return [];
      throw new Error('Material evidence inconsistent with the attached originals');
    }
    return { inputRef: inputRefs[index], quote: item.quote, ...place };
  });
  if (!evidence.length) throw new Error('Material evidence inconsistent with the attached originals');
  return { answer: value.answer, evidence };
}

export function processedInputs(materials, inputRefs, evidence) {
  return materials.map((item, index) => {
    const found = evidence.find(row => row.inputRef === inputRefs[index]);
    return { inputRef: inputRefs[index], filename: item.filename, status: 'processed',
      evidenceStatus: found?.status ?? 'none' };
  });
}
