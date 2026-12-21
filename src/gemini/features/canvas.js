import { BrowserError } from '../browser/session.js';
import { artifact, createStudio, readStudio, validateStudio } from './studio-native.js';

export const operations = ['create', 'get'];
const selector = 'canvas-panel[data-object-id][data-version-id][data-kind]';
const kinds = ['document', 'code', 'app'];

export async function execute(ctx) {
  const { name, input } = ctx;
  if (name !== 'gemini.canvas') throw new BrowserError('Wrong Studio tool.', 400);
  const create = input.operation === 'create';
  validateStudio(ctx, operations, create ? ['kind', 'prompt', 'model'] :
    ['canvasId', 'externalId', 'externalConversationId', 'versionId']);
  const spec = { mode: 'Canvas', objectSelector: selector, kinds, kind: input.kind };
  const value = create ? await createStudio(ctx, spec) : await readStudio(ctx, spec);
  if (!kinds.includes(value.kind) || !value.content?.trim() || !value.versionId || !value.externalId)
    throw new BrowserError('Canvas native source is unavailable.');
  const document = value.kind === 'document';
  const filename = document ? 'canvas.txt' : 'canvas-source.txt';
  return {
    externalId: value.externalId, externalConversationId: value.externalConversationId,
    kind: value.kind, versionId: value.versionId, content: value.content,
    artifacts: [artifact(ctx, filename, 'text/plain', Buffer.from(value.content))],
  };
}
