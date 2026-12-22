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
  // No genre or language switch exists, so both are asked for in the prompt.
  fields(input) {
    const wishes = { genre: '音乐风格', ...(input.operation === 'song' && { language: '歌词使用语言' }) };
    if (!renderFields(input, Object.keys(wishes))) return null;
    const lines = [];
    for (const [key, label] of Object.entries(wishes)) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== 'string' || !input[key].trim()) return null;
      lines.push(label + '：' + input[key] + '。');
    }
    return lines.length ? { prompt: [input.prompt, ...lines].join('\n') } : {};
  },
  result({ reply, files, write, invalid }) {
    const [file] = files;
    const { mimeType, durationMs } = inspectMp3(file.bytes);
    if (!kinds.includes(reply.kind)) throw invalid();
    return { durationMs, musicType: reply.kind, artifacts: [write(file.name, file.bytes, mimeType)] };
  },
};
