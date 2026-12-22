import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chatId } from './browser/session.js';
import { createReceipt } from './browser/receipt.js';
import { inspectMedia, maxMediaBytes } from './features/media-bytes.js';
import { inspectMp3 } from './direct-av-bytes.js';

export const mediaOperations = Object.freeze({
  'gemini.music': Object.freeze(['song', 'instrumental', 'get']),
  'gemini.video': Object.freeze(['generate', 'get']),
});
export const mediaKeys = Object.freeze({ 'gemini.music': 'musicId', 'gemini.video': 'videoId' });
const states = ['generating', 'completed', 'failed', 'unknown', 'downloadFailed'];
const video = 'gemini.video';

// Only what the request format can express. Everything else is refused before sending.
export function mediaRequest(name, input) {
  const fields = ['accountId', 'requestId', 'operation', 'prompt', 'model',
    ...(name === video ? ['aspectRatio', 'imageRefs'] : [])];
  const text = value => typeof value === 'string' && value.trim() && !value.includes('\0');
  const aspectRatio = name === video ? input.aspectRatio ?? '16:9' : undefined;
  if (Object.keys(input).some(key => input[key] !== undefined && !fields.includes(key))
      || !text(input.prompt) || !text(input.requestId) || Buffer.byteLength(input.prompt) > 8000
      || input.imageRefs?.length || (name === video && !['16:9', '9:16'].includes(aspectRatio))) return null;
  return { tool: name, operation: 'submit', kind: input.operation, prompt: input.prompt, requestId: input.requestId,
    ...(aspectRatio && { aspectRatio }) };
}

export function createMedia(home, { run, authorize, DirectError }) {
  const request = (account, input, extra) => ({ action: 'media', accountId: account.id,
    expectedIdentity: account.identity, ...extra, input });

  function reply(value, state, expected) {
    const id = value?.externalConversationId;
    if (!chatId(id) || (expected && id !== expected) || !states.includes(value.mediaState)
        || (value.turnId !== undefined && !chatId(value.turnId))) {
      throw new DirectError('INVALID_RESPONSE', state);
    }
    return { externalId: id, externalConversationId: id, mediaState: value.mediaState,
      ...(value.turnId && { turnId: value.turnId }),
      ...(typeof value.notice === 'string' && value.notice.trim() && { notice: value.notice.slice(0, 600) }) };
  }

  // The worker leaves the downloaded bytes under its own data directory, only a name
  // crosses the pipe. 集成时改用 direct-media 公共层的成品交接。
  function take(file) {
    if (typeof file !== 'string' || !/^[0-9a-f]{32}\.bin$/.test(file)) throw new DirectError('INVALID_RESPONSE');
    const source = join(home, 'direct', 'media', file);
    try {
      if (statSync(source).size > maxMediaBytes) throw new DirectError('INVALID_RESPONSE');
      return readFileSync(source);
    } catch (error) {
      throw error instanceof DirectError ? error : new DirectError('INVALID_RESPONSE');
    } finally {
      rmSync(source, { force: true });
    }
  }

  async function read(account, name, externalConversationId, { signal, writeArtifact }) {
    const value = await run(request(account, { tool: name, operation: 'read', externalConversationId }), signal);
    const result = reply(value, 'notStarted', externalConversationId);
    if (result.mediaState !== 'completed') return result;
    const bytes = take(value.file);
    const { extension, mimeType, ...details } = name === video ? inspectMedia(bytes, 'video') : inspectMp3(bytes);
    if (name !== video && !['song', 'instrumental'].includes(value.kind)) throw new DirectError('INVALID_RESPONSE');
    const filename = 'generated-' + randomBytes(4).toString('hex') + '.' + extension;
    const path = writeArtifact(filename, bytes);
    return { ...result, ...details, ...(name !== video && { musicType: value.kind }),
      artifacts: [{ path, filename, mimeType, sizeBytes: bytes.length }] };
  }

  // One message. Completion is only ever learned by reading the conversation it created.
  async function start(account, input, fields, report, model, { signal, taskId, beforeSend }) {
    const receipt = createReceipt(home, taskId);
    const value = await run(request(account, { ...fields, model }, { taskId }), signal, () => {
      authorize(report, model, input.operation, fields.tool);
      const allowed = beforeSend();
      if (allowed?.then) Promise.resolve(allowed).catch(() => {});
      if (allowed === false || allowed?.then) throw new DirectError('NOT_AUTHORIZED');
      try { receipt.begin(undefined, model); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
    });
    const result = reply(value, 'unknown');
    try { receipt.bind(result.externalConversationId); }
    catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
    return result;
  }

  return { read, start };
}
