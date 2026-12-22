// gemini.learning over the direct worker: build one prompt, send it once, and turn the
// reply into the same structure the browser adapter returns.

import { failureCode, quoted } from './limits.js';
export const learning = 'gemini.learning';
export const learningOperations = Object.freeze(['storybook', 'quiz', 'flashcards']);

const fields = {
  storybook: ['prompt', 'ageRange', 'pageCount', 'language'],
  quiz: ['prompt', 'questionCount', 'questionTypes', 'difficulty', 'language'],
  flashcards: ['prompt', 'cardCount', 'language'],
};
const counts = { pageCount: 10, questionCount: 50, cardCount: 100 };
const questionTypes = ['singleChoice', 'multipleChoice', 'trueFalse', 'shortAnswer'];
const difficulties = { easy: '简单', medium: '中等', hard: '困难' };
const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const text = value => typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
const check = condition => { if (!condition) throw new Error('Unusable learning reply'); };

export function validLearningInput(input) {
  const allowed = fields[input?.operation];
  return Boolean(allowed)
    && Object.keys(input).every(key => ['operation', 'accountId', 'requestId', 'model', ...allowed].includes(key))
    && text(input.requestId) && text(input.prompt) && Buffer.byteLength(input.prompt) <= 16000
    && Object.entries(counts).every(([key, max]) => input[key] === undefined
      || (Number.isSafeInteger(input[key]) && input[key] > 0 && input[key] <= max))
    && ['language', 'ageRange'].every(key => input[key] === undefined || text(input[key]))
    && (input.difficulty === undefined || Object.hasOwn(difficulties, input.difficulty))
    && (input.questionTypes === undefined || (Array.isArray(input.questionTypes)
      && input.questionTypes.every(type => questionTypes.includes(type))));
}

export function learningPrompt(input) {
  const language = input.language ? '使用语言：' + input.language + '。' : '使用与主题相同的语言。';
  if (input.operation === 'storybook') {
    return ['请创作一本' + (input.pageCount ? '正好 ' + input.pageCount + ' 页的' : '') + '绘本，每页一幅插图和一段文字，不要单独的封面页。',
      input.ageRange && '读者年龄：' + input.ageRange + ' 岁。', language, '主题：' + input.prompt]
      .filter(Boolean).join('\n');
  }
  const json = '只输出一个 ```json 代码块，代码块外不要任何文字。';
  if (input.operation === 'flashcards') {
    return ['请为下面的主题制作' + (input.cardCount ?? 10) + ' 张学习卡片。' + json,
      '结构：{"cards":[{"front":"正面的问题或术语","back":"背面的答案"}]}', language, '主题：' + input.prompt].join('\n');
  }
  const types = input.questionTypes?.length ? input.questionTypes : ['singleChoice'];
  return ['请为下面的主题出' + (input.questionCount ?? 5) + ' 道测验题。' + json,
    '结构：{"questions":[{"type":"题型","stem":"题干","options":["选项"],"answer":"答案"}]}',
    '题型只能取：' + types.join('、') + '。singleChoice 给 4 个选项，answer 是其中一项的原文；'
      + 'multipleChoice 给至少 3 个选项，answer 是正确选项原文组成的数组；'
      + 'trueFalse 给“对、错”两个选项（随所用语言），answer 是其中一项；shortAnswer 的 options 为空数组。',
    input.difficulty && '难度：' + difficulties[input.difficulty] + '。', language, '主题：' + input.prompt]
    .filter(Boolean).join('\n');
}

function json(reply) {
  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(reply);
  return JSON.parse(fenced ? fenced[1] : reply.trim());
}

function quiz(input, reply) {
  const rows = json(reply)?.questions;
  check(Array.isArray(rows) && rows.length && (!input.questionCount || rows.length === input.questionCount));
  const types = input.questionTypes?.length ? input.questionTypes : ['singleChoice'];
  return rows.map((row, i) => {
    const { type, stem, answer } = row ?? {};
    const options = row?.options ?? [];
    check(types.includes(type) && text(stem) && Array.isArray(options) && options.every(text)
      && new Set(options).size === options.length);
    if (type === 'shortAnswer') check(!options.length && text(answer));
    else if (type === 'multipleChoice') {
      check(options.length >= 2 && Array.isArray(answer) && answer.length
        && new Set(answer).size === answer.length && answer.every(value => options.includes(value)));
    } else check((type === 'trueFalse' ? options.length === 2 : options.length >= 2) && options.includes(answer));
    return { questionId: 'q' + (i + 1), stem, type, options, answer };
  });
}

function flashcards(input, reply) {
  const rows = json(reply)?.cards;
  check(Array.isArray(rows) && rows.length && (!input.cardCount || rows.length === input.cardCount));
  return rows.map((row, i) => {
    check(text(row?.front) && text(row?.back));
    return { cardId: 'c' + (i + 1), front: row.front, back: row.back };
  });
}

// The Storybook Gem marks each illustration as <Image ... src="image_generation_content/ID"/>.
export function storyPages(input, reply, images) {
  const tag = /<Image\b[^>]*?\bsrc="(?:[^"]*\/)?image_generation_content\/(\d+)"[^>]*>/g;
  const byId = new Map((Array.isArray(images) ? images : []).map(image => [image?.id, image]));
  const pages = [];
  for (const section of reply.split(/^[ \t]*---+[ \t]*$|^(?=##[ \t])/m)) {
    const tags = [...section.matchAll(tag)];
    if (!tags.length) continue;
    check(tags.length === 1);
    const image = byId.get(tags[0][1]);
    check(image && Object.hasOwn(extensions, image.mime) && Buffer.isBuffer(image.bytes));
    const body = section.replace(tag, '').replace(/^#[ \t].*$/m, '').replace(/^#+[ \t]*/gm, '')
      .replace(/\*\*/g, '').replace(/\n{3,}/g, '\n\n').trim();
    check(text(body));
    pages.push({ text: body, mime: image.mime, bytes: image.bytes });
  }
  check(pages.length && pages.length === [...reply.matchAll(tag)].length
    && (!input.pageCount || pages.length === input.pageCount));
  return pages;
}

// Throws when the reply cannot be turned into the requested structure.
export function learningResult(input, value, write) {
  const { externalConversationId: id, turnId } = value;
  const kind = input.operation;
  const artifacts = [];
  const file = (filename, mimeType, bytes) => {
    check(bytes.length);
    const artifact = write(filename, bytes, mimeType);
    artifacts.push(artifact);
    return artifact;
  };
  const data = { kind };
  if (kind === 'storybook') {
    data.pages = storyPages(input, value.text, value.images).map(({ text: body, mime, bytes }, i) => {
      const { filename } = file('page-' + (i + 1) + '.' + extensions[mime], mime, bytes);
      return { index: i + 1, text: body, imageRef: filename };
    });
  } else if (kind === 'quiz') data.questions = quiz(input, value.text);
  else data.cards = flashcards(input, value.text);
  const result = { externalId: id, externalConversationId: id, turnId, ...data };
  file(kind + '.json', 'application/json', Buffer.from(JSON.stringify(result)));
  return { ...result, artifacts };
}

const types = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

export default {
  name: learning,
  action: 'learning',
  operations: learningOperations,
  reads: ['get'],
  impliedRead: true,
  // The worker gets the finished prompt.
  fields: input => validLearningInput(input) ? { prompt: learningPrompt(input) } : null,
  result({ input, reply, files, write, invalid }) {
    const [answer, ...pictures] = files;
    const images = pictures.map((picture, i) => ({
      id: reply.images?.[i], mime: types[picture.name.split('.').at(-1)], bytes: picture.bytes,
    }));
    try {
      const asked = input.operation === 'get' ? { operation: reply.kind } : input;
      check(learningOperations.includes(asked.operation));
      return learningResult(asked, { externalConversationId: reply.externalConversationId, turnId: reply.turnId,
        text: answer.bytes.toString('utf8'), images }, write);
    } catch {
      const said = answer.bytes.toString('utf8');
      const code = failureCode(said);
      const error = invalid(code === 'NO_DELIVERABLE' ? 'UNUSABLE_REPLY' : code);
      error.reply = quoted(said);
      throw error;
    }
  },
};
