import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptanceBinding } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { learningPrompt, storyPages, validLearningInput } from '../src/gemini/direct/learning.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const name = 'gemini.learning';
const identity = 'a'.repeat(64);
const operations = ['storybook', 'quiz', 'flashcards'];
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const fence = value => '```json\n' + JSON.stringify(value) + '\n```';
const quiz = { questions: [{ type: 'singleChoice', stem: '光合作用产生什么气体？', options: ['氧气', '氮气'], answer: '氧气' }] };
const cards = { cards: [{ front: '光合作用', back: '植物用光能制造有机物' }] };
const story = [1, 2].map(n => '## 第 ' + n + ' 页：标题\n\n<Image alt="图" src="image_generation_content/' + n + '"/>\n\n第' + n + '段正文。')
  .join('\n\n---\n\n');
const images = [1, 2].map(n => ({ id: String(n), mime: 'image/jpeg', bytes: jpeg }));

const script = `
  const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.learning': ${JSON.stringify([...operations, 'get'])} },
        windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: remote.billing ?? true, checkedAt: now, expiresAt: now + 10000 });
    }
    fs.appendFileSync(path.join(home, 'log.jsonl'), JSON.stringify(request.input) + '\\n');
    if (remote.crash) process.exit(1);
    const cid = remote.cid ?? 'c_learning';
    if (remote.undownloadable) return emit({ state: 'downloadFailed', externalConversationId: cid, turnId: 'rc_1' });
    const write = (name, bytes) => {
      fs.writeFileSync(path.join(request.stagingDir, name), bytes);
      return { name, sizeBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    };
    const images = remote.images ?? [];
    emit({ state: 'done', kind: remote.kind, images: images.map(image => image.id),
      files: [write('reply.txt', Buffer.from(remote.text)),
        ...images.map((image, i) => write('page-' + (i + 1) + '.jpg', Buffer.from(image.bytes.data)))],
      externalConversationId: remote.cid ?? 'c_learning', turnId: 'rc_1' });
  });
`;

function fixture(t, remote) {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-learning-'));
  const update = fields => writeFileSync(join(home, 'remote.json'), JSON.stringify(Object.assign(remote, fields)));
  update({});
  const sends = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true,
    verified: { [name]: operations }, acceptance: {} };
  for (const op of operations) account.acceptance[name + '.' + op] = {
    binding: acceptanceBinding(account, name, op), record: 'offline', confirmedAt: new Date().toISOString() };
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const direct = createDirectProvider(home, { settleDelayMs: 5,
    spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
    { loadDirect: async () => direct });
  const store = createStore(join(home, 'tasks.sqlite'), access.tools);
  const tasks = createTasks(store, home, access);
  t.after(async () => {
    tasks.close();
    await access.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function run(input) {
    const { id } = await tasks.submit(name, input);
    for (let i = 0; i < 500; i++) {
      const task = store.get(id);
      if (!['queued', 'running'].includes(task.status)) return task;
      await delay(10);
    }
    throw new Error('task did not finish');
  }
  return { home, run, sends, update };
}

describe('direct learning', () => {
  test('quiz returns the adapter structure and a JSON artifact', async t => {
    const f = fixture(t, { text: fence(quiz) });
    const task = await f.run({ operation: 'quiz', prompt: '光合作用', questionCount: 1, requestId: 'q-1' });
    assert.equal(task.status, 'succeeded', JSON.stringify(task.error));
    const { learningId, kind, questions, artifacts } = task.result;
    assert.ok(learningId);
    assert.equal(kind, 'quiz');
    assert.deepEqual(questions, [{ questionId: 'q1', ...quiz.questions[0] }]);
    assert.equal(JSON.parse(readFileSync(artifacts[0].path, 'utf8')).questions.length, 1);
    assert.match(f.sends()[0].prompt, /1 道测验题[\s\S]*光合作用/);
    assert.equal(f.sends().length, 1);
  });

  test('flashcards and storybook', async t => {
    const f = fixture(t, { text: fence(cards) });
    const made = await f.run({ operation: 'flashcards', prompt: '光合作用', cardCount: 1, requestId: 'f-1' });
    assert.deepEqual(made.result.cards, [{ cardId: 'c1', ...cards.cards[0] }]);
    f.update({ text: '# 书名\n\n' + story, images, cid: 'c_story' });
    const book = await f.run({ operation: 'storybook', prompt: '光合作用', pageCount: 2, requestId: 's-1' });
    assert.equal(book.status, 'succeeded', JSON.stringify(book.error));
    assert.deepEqual(book.result.pages.map(page => page.imageRef), ['page-1.jpg', 'page-2.jpg']);
    assert.match(book.result.pages[0].text, /第1段正文/);
    assert.doesNotMatch(book.result.pages[0].text, /书名|<Image|##/);
    assert.deepEqual(book.result.artifacts.map(a => a.mimeType), ['image/jpeg', 'image/jpeg', 'application/json']);
  });

  test('a result that could not be fetched is read back by learningId without resending', async t => {
    const f = fixture(t, { undownloadable: true, text: fence(cards), kind: 'flashcards' });
    const task = await f.run({ operation: 'flashcards', prompt: '光合作用', requestId: 'one' });
    assert.equal(task.remoteState, 'completed');
    assert.doesNotMatch(task.error, /did not start/);
    const { learningId } = task.progress;
    f.update({ undownloadable: false });
    const got = await f.run({ operation: 'get', learningId });
    assert.equal(got.status, 'succeeded', got.error);
    assert.deepEqual([got.result.learningId, got.result.kind, got.result.cards.length], [learningId, 'flashcards', 1]);
    assert.equal(f.sends().filter(row => row.operation !== 'read').length, 1);
  });

  test('an unusable reply fails the task without blocking the account', async t => {
    const f = fixture(t, { text: '抱歉，我换个说法。' });
    const bad = await f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-1' });
    assert.equal(bad.status, 'failed');
    assert.match(bad.error, /^UNUSABLE_REPLY: .*（Gemini 回复：抱歉，我换个说法。）/);
    f.update({ text: fence(cards) });
    const next = await f.run({ operation: 'flashcards', prompt: '光合作用', requestId: 'f-1' });
    assert.equal(next.status, 'succeeded', JSON.stringify(next.error));
    assert.equal(f.sends().length, 2);
  });

  test('a declined or capped reply says which, in Gemini words', async t => {
    const f = fixture(t, { text: '我只是一个语言模型，无法提供这方面的帮助。' });
    const declined = await f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-1' });
    assert.match(declined.error, /^REFUSED: .*（Gemini 回复：我只是一个语言模型，无法提供这方面的帮助。）/);
    f.update({ text: '当前对话已达到工具调用上限。' });
    const capped = await f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-2' });
    assert.match(capped.error, /^TOOL_LIMIT: .*（Gemini 回复：当前对话已达到工具调用上限。）/);
    await assert.rejects(f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-3' }), /TOOL_LIMIT/);
    assert.equal(f.sends().length, 2);
  });

  test('a lost worker blocks further submissions', async t => {
    const f = fixture(t, { crash: true });
    assert.notEqual((await f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-1' })).status, 'succeeded');
    f.update({ crash: false, text: fence(quiz) });
    await assert.rejects(f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-2' }));
    assert.equal(f.sends().length, 1);
  });

  test('paid fallback stops before sending', async t => {
    const f = fixture(t, { billing: false, text: fence(quiz) });
    await assert.rejects(f.run({ operation: 'quiz', prompt: '光合作用', requestId: 'q-1' }));
    assert.equal(f.sends().length, 0);
  });

  test('input limits, prompts and story structure', () => {
    const base = { operation: 'quiz', prompt: '主题', requestId: 'r' };
    assert.ok(validLearningInput(base));
    for (const extra of [{ inputRefs: ['a'] }, { questionCount: 51 }, { cardCount: 2 }, { difficulty: 'x' }]) {
      assert.equal(validLearningInput({ ...base, ...extra }), false, JSON.stringify(extra));
    }
    assert.match(learningPrompt({ ...base, questionTypes: ['trueFalse'], difficulty: 'hard' }), /trueFalse[\s\S]*困难/);
    assert.equal(storyPages({ pageCount: 2 }, story, images).length, 2);
    assert.throws(() => storyPages({ pageCount: 3 }, story, images));
    assert.throws(() => storyPages({}, story, images.slice(1)));
    assert.throws(() => storyPages({}, '只有文字', []));
  });
});
