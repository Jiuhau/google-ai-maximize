import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, rank } from '../src/gemini/access/selection.js';
import { failureCode, quoted, toolLimitReached } from '../src/gemini/direct/limits.js';

const now = Date.parse('2027-01-01T00:00:00Z');
const at = minutes => new Date(now + minutes * 60_000).toISOString();
const account = (short, week, shortReset, weekReset) => ({ waiting: 0, ...rank({ windows: [
  { kind: '5h', remainingPercent: short, ...(shortReset !== undefined && { resetAt: at(shortReset) }) },
  { kind: 'week', remainingPercent: week, ...(weekReset !== undefined && { resetAt: at(weekReset) }) },
] }, now) });

test('a window counts as expiring only when it resets soon with enough left', () => {
  assert.equal(account(20, 90, 60).expiresAt, now + 60 * 60_000);
  assert.equal(account(20, 90, 61).expiresAt, Infinity);
  assert.equal(account(19, 90, 30).expiresAt, Infinity);
  assert.equal(account(90, 10, undefined, 24 * 60).expiresAt, now + 24 * 60 * 60_000);
  assert.equal(account(90, 10, undefined, 24 * 60 + 1).expiresAt, Infinity);
  assert.equal(account(90, 9, undefined, 60).expiresAt, Infinity);
  // Without a reset time nothing is guessed.
  assert.equal(account(90, 90).expiresAt, Infinity);
  assert.equal(account(90, 90, -1).expiresAt, Infinity);
});

test('order: enough left, then free, then expiring first, then most left', () => {
  const best = (...list) => [...list].sort(compare)[0];
  const rich = account(90, 90);
  const poor = account(40, 90);
  const expiring = account(30, 50, 45);
  const sooner = account(25, 50, 10);
  assert.equal(best(poor, rich), rich);
  assert.equal(best(rich, expiring), expiring);
  assert.equal(best(expiring, sooner), sooner);
  const empty = account(90, 4.9, undefined, 60);
  assert.equal(empty.low, true);
  assert.equal(account(90, 5).low, false);
  assert.equal(best(empty, poor), poor);
  assert.equal(best({ ...rich, waiting: 1 }, poor), poor);
  assert.equal(best({ ...expiring, waiting: 1 }, poor), poor);
  assert.equal(best({ ...rich, waiting: 2 }, { ...poor, waiting: 1 }).waiting, 1);
  assert.equal(best(empty, { ...poor, waiting: 3 }).low, false);
  // Work that only awaits Google weighs little: it decides between similar accounts, no more.
  const similar = account(87, 90);
  assert.equal(best({ ...rich, background: 1 }, similar), similar);
  assert.equal(best({ ...rich, background: 1 }, poor).headroom, 90);
  assert.equal(best({ ...expiring, background: 1 }, rich).headroom, 30);
});

test('only explicit usage-limit wording counts as a daily tool limit', () => {
  for (const text of ['已达到工具调用次数上限，请稍后再试。', '工具调用次数已达上限', '你今天的图片生成次数已用完', '今天的搜索次数已用尽。',
    '今日生成已达上限，明天再来。', "You've reached your daily limit.", 'Your limit will reset at 5 PM.',
    '抱歉，你的图片生成已达到上限。']) assert.equal(toolLimitReached(text), true, text);
  for (const text of ['这是一份关于速率上限的说明。', '页数超过了上限，请减少页数。', '出了点问题。请重试。', '当前工具调用次数已用尽',
    '抱歉，当前视频生成需求激增，系统已达到容量上限，请稍后再试。', '视频生成已达到容量上限，请稍后再试。',
    'I can’t create that image.', undefined, '']) assert.equal(toolLimitReached(text), false, String(text));
});

test('the words of an empty-handed reply only pick its message', () => {
  for (const [code, texts] of Object.entries({
    REFUSED: ['我只是一个文本 AI，在这方面没法帮到你。', '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
      '我是一个语言模型，这超出了我的设计用途。', '我是一个文本 AI，这超出了我的能力范围。',
      '身为一个语言模型，我没办法提供这方面的帮助。', '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
      '作为一个大语言模型，我画不了图。', "I'm a language model, so that's beyond me.",
      '抱歉，我无法为你生成这张图片。', 'I’m just a language model and can’t help with that.'],
    TOOL_LIMIT: ['当前回合的工具调用次数已达上限，暂时无法直接调用图片生成功能为你生成图片。'],
    CAPACITY_BUSY: ['抱歉，当前视频生成需求激增，系统已达到容量上限，请稍后再试。', '这次没能完成（后端处理超时/繁忙），请稍后再试。'],
    NO_DELIVERABLE: ['这张图片超出了画布范围，请重试。', '这是一份关于语言模型的介绍。', '通常我可以提供这类帮助，但我似乎无权访问该内容。您可以重试或提出其他需求。', '出了点问题。请重试。',
      '已创建。', '```json\n{"note":"系统繁忙"}\n```', '这是一份介绍。' + '内容'.repeat(400) + '系统已达到容量上限',
      '', undefined],
  })) for (const text of texts) assert.equal(failureCode(text), code, String(text));
});

test('quoted words are one short line without links, addresses, paths or IDs', () => {
  assert.equal(quoted('看 https://example.com/a?sig=fake，\n或写信给 someone@example.com\t。'), '看 [链接]， 或写信给 [邮箱] 。');
  assert.equal(quoted('对话 c_0000000000000000 存在 C:\\Users\\someone\\a.png'), '对话 [编号] 存在 [路径]');
  assert.equal(quoted('A'.repeat(40)), '[长串]');
  assert.equal(quoted('长'.repeat(500)).length, 200);
  assert.equal(quoted(undefined), '');
});
