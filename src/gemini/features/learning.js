import { BrowserError } from '../browser/session.js';
import { artifact, createStudio, validateStudio } from './studio-native.js';

export const operations = ['storybook', 'quiz', 'flashcards'];
const modes = { storybook: 'Storybook', quiz: 'Quiz', flashcards: 'Flashcards' };
const objectSelector = 'learning-panel[data-object-id][data-version-id][data-kind]';

function imageBytes(uri) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(uri ?? '');
  if (!match || match[1].length > 700000) throw new BrowserError('Native story illustration unavailable.');
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
    || bytes.subarray(12, 16).toString() !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)
    || bytes.subarray(-8, -4).toString() !== 'IEND') throw new BrowserError('Invalid native story illustration.');
  return bytes;
}

export async function execute(ctx) {
  const { input } = ctx;
  if (ctx.name !== 'gemini.learning') throw new BrowserError('Wrong Studio tool.', 400);
  validateStudio(ctx, operations, ['prompt']);
  const kind = input.operation;
  const value = await createStudio(ctx, { mode: modes[kind], kind, objectSelector });
  const { rows, externalId, externalConversationId } = value;
  if (!rows?.length || rows.some(row => !row.id || !row.text?.trim())
    || new Set(rows.map(row => row.id)).size !== rows.length)
    throw new BrowserError('Native learning items incomplete.');
  const artifacts = [];
  const result = { externalId, externalConversationId, kind, artifacts };
  if (kind === 'storybook') {
    const images = rows.map(row => imageBytes(row.image));
    result.pages = rows.map((row, i) => {
      const image = artifact(ctx, 'page-' + (i + 1) + '.png', 'image/png', images[i]);
      artifacts.push(image);
      return { index: i + 1, text: row.text, imageRef: image.filename };
    });
  } else if (kind === 'quiz') {
    result.questions = rows.map(row => {
      if (!row.answer?.trim() || !['singleChoice', 'trueFalse'].includes(row.type)
        || row.options.length < 2 || !row.options.includes(row.answer))
        throw new BrowserError('Native quiz answer or supported question type unavailable.');
      return { questionId: row.id, stem: row.text, type: row.type, options: row.options, answer: row.answer };
    });
  } else {
    result.cards = rows.map(row => {
      if (!row.answer?.trim()) throw new BrowserError('Native flashcard back unavailable.');
      return { cardId: row.id, front: row.text, back: row.answer };
    });
  }
  const { artifacts: ignored, ...data } = result;
  artifacts.push(artifact(ctx, kind + '.json', 'application/json', Buffer.from(JSON.stringify(data))));
  return result;
}
