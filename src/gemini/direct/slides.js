// gemini.slides over the direct worker, generated through Canvas. There is no known
// PPTX or PDF export request, so the presentation source is the artifact and export
// is not registered.
import { sourceType } from './canvas.js';

export default {
  name: 'gemini.slides',
  action: 'slides',
  operations: ['create'],
  reads: ['get'],
  fields(input) {
    if (input.inputRefs?.length || input.sourceRefs?.length || input.language !== undefined) return null;
    const { slideCount, theme, title } = input;
    return {
      ...(slideCount !== undefined && { slideCount }),
      ...(theme !== undefined && { theme }),
      ...(title !== undefined && { title }),
    };
  },
  result({ reply, files, write, invalid }) {
    const [file] = files;
    const { slides } = reply;
    if (!Array.isArray(slides) || !slides.length) throw invalid();
    return {
      externalId: reply.externalConversationId, externalConversationId: reply.externalConversationId,
      versionId: reply.turnId, canvasSource: true,
      slides: slides.map(({ slideId, index, title }) => ({ slideId, index, title })),
      artifacts: [write(file.name, file.bytes, sourceType(file.name))],
    };
  },
};
