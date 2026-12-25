import { createHash } from 'node:crypto';
import { BrowserError } from '../browser/session.js';
import { runFind, validate } from './find-flow.js';

export const operations = ['analyze', 'followUp'];

export function decodeAsset(asset) {
  if (!asset || !Buffer.isBuffer(asset.bytes) || !asset.bytes.length || asset.bytes.length > 4 * 1024 * 1024 ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,110}\.(txt|pdf|png)$/iu.test(asset.filename)) {
    throw new BrowserError('Only one TXT, PDF or PNG up to 4 MiB is supported.', 400);
  }
  const { bytes, filename, mimeType } = asset;
  if (mimeType === 'application/pdf' && /\.pdf$/i.test(filename) &&
      bytes.subarray(0, 5).toString('ascii') === '%PDF-' &&
      bytes.subarray(-1024).includes(Buffer.from('%%EOF'))) return { kind: 'pdf' };
  if (mimeType === 'image/png' && /\.png$/i.test(filename) && bytes.length >= 33 &&
      bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
      bytes.subarray(12,16).toString('ascii') === 'IHDR') {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0 && width * height <= 20_000_000) return { kind: 'png', width, height };
  }
  if (mimeType === 'text/plain' && /\.txt$/i.test(filename) && bytes.length <= 64 * 1024) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!text.includes('\0') && text.trim()) return { kind: 'text', lines: text.replace(/\r\n/g, '\n').split('\n') };
    } catch {}
  }
  throw new BrowserError('Unreadable, oversized or mismatched input file.', 400);
}

export function verifyEvidence(text, material, inputRef) {
  let value;
  try { value = JSON.parse(text); } catch { throw new BrowserError('Analysis reply is not valid JSON.'); }
  if (!value || typeof value.answer !== 'string' || !value.answer.trim() ||
      !Array.isArray(value.evidence) || !value.evidence.length) throw new BrowserError('Material evidence missing.');
  const evidence = value.evidence.flatMap(item => {
    if (!item || typeof item.quote !== 'string' || !item.quote.trim()) throw new BrowserError('Missing evidence quote.');
    const { kind, lines, width, height } = material;
    if (kind === 'text' && Number.isInteger(item.line) && item.line >= 1 && item.line <= lines.length &&
        lines[item.line - 1] === item.quote) {
      return { inputRef, lineRange: { start: item.line, end: item.line }, quote: item.quote, status: 'verified' };
    }
    if (kind === 'pdf' && Number.isSafeInteger(item.page) && item.page > 0) {
      return { inputRef, page: item.page, quote: item.quote, status: 'modelReported' };
    }
    const region = item.region;
    if (kind === 'png' && Array.isArray(region) && region.length === 4 && region.every(Number.isSafeInteger)) {
      const [x, y, w, h] = region;
      if (x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height) {
        return { inputRef, region: { x, y, width: w, height: h }, quote: item.quote, status: 'modelReported' };
      }
    }
    // Models often misjudge pixel positions: one bad region does not discredit the others.
    if (kind === 'png') return [];
    throw new BrowserError('Material evidence inconsistent with the attached original.');
  });
  if (!evidence.length) throw new BrowserError('Material evidence inconsistent with the attached original.');
  return { answer: value.answer, evidence };
}

export async function execute(ctx) {
  validate(ctx, 'gemini.analyze', operations);
  const { input } = ctx;
  if (input.inputRefs?.length !== 1 || input.outputFormat === 'table') {
    throw new BrowserError('One explicit file required per turn; table format unsupported.', 400);
  }
  const inputRef = input.inputRefs[0];
  const file = await ctx.readAsset(inputRef);
  const material = decodeAsset(file);
  const locator = {
    text: 'line (1-based integer) and quote (exact entire original line)',
    pdf: 'page (1-based integer) and quote (original words on that page)',
    png: 'region ([x,y,width,height] in original image pixels) and quote (visible content description)',
  }[material.kind];
  const assetKey = 'Material SHA-256: ' + createHash('sha256').update(file.bytes).digest('hex');
  const prompt = input.prompt.replace(/\r\n/g, '\n') +
    '\n\nUse the attached original file. Return only a JSON object with answer (string) and evidence (array of objects with ' +
    locator + '). Include evidence for each key claim; if unable to read the file, leave evidence empty.\n' + assetKey;
  const result = await runFind(ctx, prompt, {
    file, assetKey, follow: input.operation === 'followUp', verifyPrior: text => verifyEvidence(text, material, inputRef),
  });
  if (result.attachment !== file.filename) throw new BrowserError('Uploaded attachment not found in submitted turn.');
  const checked = verifyEvidence(result.text, material, inputRef);
  return { externalConversationId: result.externalConversationId, turnId: result.turnId,
    parentTurnId: input.expectedTurnId ?? null, text: result.text, model: result.model,
    data: { answer: checked.answer }, evidence: checked.evidence,
    processedInputs: [{ inputRef, status: 'attachmentVerified', evidenceStatus: material.kind === 'text' ? 'verified' : 'modelReported' }] };
}
