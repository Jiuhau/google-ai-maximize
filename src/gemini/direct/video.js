// gemini.video over the direct worker. Rendering finishes after the reply, see media.js.
import { inspectMedia } from '../features/media-bytes.js';
import { renderFields } from './render.js';

export default {
  name: 'gemini.video',
  action: 'video',
  operations: ['generate'],
  reads: ['get'],
  deferred: 'videoId',
  fields(input) {
    const aspectRatio = input.aspectRatio ?? '16:9';
    if (!['16:9', '9:16'].includes(aspectRatio) || input.imageRefs?.length) return null;
    const rest = renderFields(input, ['aspectRatio', 'imageRefs']);
    return rest && { aspectRatio };
  },
  result({ files, write, invalid }) {
    const [file] = files;
    const { extension, mimeType, ...details } = inspectMedia(file.bytes, 'video');
    if (!file.name.endsWith('.' + extension)) throw invalid();
    return { ...details, artifacts: [write(file.name, file.bytes, mimeType)] };
  },
};
