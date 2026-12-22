// gemini.music over the direct worker. Rendering finishes after the reply, see media.js.
import { inspectMp3 } from '../features/media-bytes.js';
import { renderFields } from './render.js';

const kinds = ['song', 'instrumental'];

export default {
  name: 'gemini.music',
  action: 'music',
  operations: kinds,
  reads: ['get'],
  deferred: 'musicId',
  fields: input => renderFields(input),
  result({ reply, files, write, invalid }) {
    const [file] = files;
    const { mimeType, durationMs } = inspectMp3(file.bytes);
    if (!kinds.includes(reply.kind)) throw invalid();
    return { durationMs, musicType: reply.kind, artifacts: [write(file.name, file.bytes, mimeType)] };
  },
};
