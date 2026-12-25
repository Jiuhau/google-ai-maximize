// gemini.video over the direct worker. Rendering finishes after the reply, see media.js.
import { inspectMedia } from '../features/media-bytes.js';
import { chosen, maxVideoImageBytes, maxVideoImages, videoSeconds } from '../media-options.js';
import { renderFields } from './render.js';

export default {
  name: 'gemini.video',
  action: 'video',
  operations: ['generate'],
  reads: ['get'],
  deferred: 'videoId',
  // Reference pictures, attached like the files of any other message.
  refs: input => input.imageRefs ?? [],
  maxRefs: maxVideoImages,
  maxRefBytes: maxVideoImageBytes,
  fields(input) {
    const aspectRatio = input.aspectRatio ?? '16:9';
    const seconds = chosen(input, { durationSeconds: videoSeconds });
    if (!['16:9', '9:16'].includes(aspectRatio) || !seconds) return null;
    const rest = renderFields(input, ['aspectRatio', 'imageRefs', 'durationSeconds']);
    return rest && { aspectRatio, ...seconds };
  },
  result({ files, write, invalid }) {
    const [file] = files;
    const { extension, mimeType, ...details } = inspectMedia(file.bytes, 'video');
    if (!file.name.endsWith('.' + extension)) throw invalid();
    return { ...details, artifacts: [write(file.name, file.bytes, mimeType)] };
  },
};
