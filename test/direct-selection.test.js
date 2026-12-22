import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, rank } from '../src/gemini/access/selection.js';
import { toolLimitReached } from '../src/gemini/direct/limits.js';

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
