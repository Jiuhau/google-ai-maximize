// gemini.canvas over the direct worker. One conversation holds one canvas object;
// its versions are the conversation turns.
export const sourceTypes = { html: 'text/html', md: 'text/markdown', json: 'application/json' };

export const sourceType = name => sourceTypes[name.split('.').at(-1)] ?? 'text/plain';

const kinds = ['document', 'code', 'app'];

// Canvas has no language switch, so the request says it. Null when it cannot be said.
export function languageField({ prompt, language }) {
  if (language === undefined) return {};
  if (typeof language !== 'string' || !language.trim()) return null;
  return { prompt: prompt + '\n使用语言：' + language + '。' };
}

export default {
  name: 'gemini.canvas',
  action: 'canvas',
  operations: ['create'],
  reads: ['get'],
  fields(input) {
    const language = languageField(input);
    if (!kinds.includes(input.kind) || input.inputRefs?.length || input.sourceRefs?.length || !language) return null;
    return { kind: input.kind, ...(input.title !== undefined && { title: input.title }), ...language };
  },
  result({ reply, files, write, invalid }) {
    const [file] = files;
    // Gemini has no separate "app" canvas, so report the kind the object was created with.
    const kind = kinds.includes(reply.requestedKind) ? reply.requestedKind : reply.kind;
    const content = file.bytes.toString('utf8');
    if (!kinds.includes(kind) || !content.trim()) throw invalid();
    return {
      externalId: reply.externalConversationId, externalConversationId: reply.externalConversationId,
      versionId: reply.turnId, kind, content,
      artifacts: [write(file.name, file.bytes, sourceType(file.name))],
    };
  },
};
