import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAccountsCli } from '../src/accounts-cli.js';
import { acceptanceBinding, directProbeReason } from '../src/gemini/access/accounts.js';
import { createAccess } from '../src/gemini/access/gateway.js';
import { importAsset, readLocalFile } from '../src/gemini/assets.js';
import { definitions } from '../src/gemini/contracts.js';
import { analysisResult, searchFailure, searchPrompt, searchResult } from '../src/gemini/direct-find.js';
import { createDirectProvider, DirectError } from '../src/gemini/direct.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const identity = 'a'.repeat(64);
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, 40, 0, 0, 0, 20, 8, 2, 0, 0, 0]), Buffer.from('00000000', 'hex'),
  Buffer.from('0000000049454e44ae426082', 'hex')]);
const reply = JSON.stringify({ answer: '42', evidence: [{ region: [0, 0, 10, 10], quote: '数字 42' }] });

// A worker with real pipes. The test owns `remote.json`; the worker only appends to its log.
const script = `
  const fs = require('node:fs'), path = require('node:path');
  const home = process.env.GAM_HOME;
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const remote = JSON.parse(fs.readFileSync(path.join(home, 'remote.json'), 'utf8'));
    fs.appendFileSync(path.join(home, 'log.jsonl'), JSON.stringify(request) + '\\n');
    const emit = result => process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
    const input = request.input;
    if (request.action === 'probe') {
      const now = Date.now();
      return emit({ identity: '${identity}', authenticated: true, model: 'Auto',
        capabilities: { 'gemini.chat': ['new', 'continue'], 'gemini.search': ['search'],
          'gemini.analyze': ['analyze', 'followUp'] },
        windows: [{ kind: '5h', remainingPercent: remote.quota ?? 50 }, { kind: 'week', remainingPercent: 80 }],
        paidFallbackDisabled: 'billing' in remote ? remote.billing : true, checkedAt: now, expiresAt: now + 10000 });
    }
    if (remote.error) {
      return process.stdout.write(JSON.stringify({ ok: false, error: { ...remote.error, retryable: false } }) + '\\n');
    }
    const turnId = input.operation === 'followUp' ? 'rc_2' : 'rc_1';
    emit({ text: remote.text, externalConversationId: 'c_find', turnId, model: input.model,
      ...(request.action === 'search' && { sources: remote.sources ?? [], citations: remote.citations ?? [] }) });
  });
`;

const cited = {
  text: '版本是 26H1。 [cite: 1]',
  sources: [{ sourceId: '1', title: '来源', url: 'https://a.example/1' }],
  citations: [{ sourceId: '1', answerSpan: '版本是 26H1。' }],
};

function fixture(t, remote = {}, { accept = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gam-direct-find-'));
  const home = join(root, 'home'), files = join(root, 'files');
  mkdirSync(home);
  mkdirSync(files);
  const update = value => writeFileSync(join(home, 'remote.json'), JSON.stringify(value));
  update(remote);
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: {}, acceptance: {} };
  if (accept) {
    for (const [tool, operations] of [['gemini.search', ['search']], ['gemini.analyze', ['analyze', 'followUp']]]) {
      account.verified[tool] = operations;
      for (const op of operations) account.acceptance[tool + '.' + op] = {
        binding: acceptanceBinding(account, tool, op), record: 'offline', confirmedAt: new Date().toISOString() };
    }
  }
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const shot = join(files, 'shot.png');
  writeFileSync(shot, png);
  const spawnProcess = (python, args, options) => spawn(process.execPath, ['-e', script], options);
  let service;
  function boot() {
    const direct = createDirectProvider(home, { spawnProcess });
    const access = createAccess(home, { probe() { throw new Error('browser'); } }, definitions,
      { loadDirect: async () => direct });
    const store = createStore(join(home, 'tasks.sqlite'), access.tools);
    store.interrupt();
    const tasks = createTasks(store, home, access);
    service = { access, tasks, direct, async close() { tasks.close(); await access.close(); store.close(); } };
    return service;
  }
  t.after(async () => {
    await service?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const log = () => existsSync(join(home, 'log.jsonl'))
    ? readFileSync(join(home, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const sends = () => log().filter(row => row.action !== 'probe');
  async function run(tool, input) {
    const { tasks } = service ?? boot();
    const { id } = await tasks.submit(tool, input);
    const deadline = Date.now() + 60000;
    for (;;) {
      const task = tasks.getTask(id);
      if (!['queued', 'running'].includes(task.status)) return task;
      assert.ok(Date.now() < deadline, 'Task did not finish');
      await delay(10);
    }
  }
  // Bad input is refused at admission or fails the task. Either way it did not succeed.
  const refused = (tool, input) => run(tool, input).then(task => assert.equal(task.status, 'failed', JSON.stringify(input)),
    error => assert.ok(error.statusCode < 500 || error.remoteState === 'notStarted', error.message));
  return { root, home, files, shot, account, update, log, sends, boot, run, refused, spawnProcess };
}

describe('direct search and analysis', { concurrency: 3 }, () => {
test('search returns web-shaped sources and repeats of one request send nothing', async t => {
  const f = fixture(t, cited);
  const input = { operation: 'search', query: '最新版本\r\n是多少', requestId: 'search-1' };
  const task = await f.run('gemini.search', input);
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.deepEqual(task.result.sources, cited.sources);
  assert.deepEqual(task.result.citations, cited.citations);
  assert.equal(task.result.text, cited.text);
  assert.equal(task.result.externalConversationId, 'c_find');
  assert.equal(task.result.model, 'Auto');
  assert.equal(task.result.groundingUnavailable, undefined);
  assert.equal((await f.run('gemini.search', input)).id, task.id);
  assert.equal(f.sends().length, 1);
  assert.equal(f.sends()[0].action, 'search');
  assert.match(f.sends()[0].input.prompt, /联网[\s\S]*最新版本\n是多少$/);
});

test('an answer without verifiable sources is delivered and marked', async t => {
  const f = fixture(t, { text: '只有浏览列表的回答', sources: cited.sources });
  const task = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'search-2' });
  assert.deepEqual([task.status, task.result.sources, task.result.citations, task.result.groundingUnavailable],
    ['succeeded', cited.sources, [], true]);
});

// The real reply of 2026-12-22: pages were visited, then the reply ran out of tool calls.
const exhausted = '目前我无法使用搜索工具联网查询 `nobelprize.org` 上的最新信息（当前工具调用次数已用尽），因此无法核实并回答 **2026 年诺贝尔物理学奖得主**。';

test('a reply that could not search fails the task and leaves the account usable', async t => {
  const f = fixture(t, { text: exhausted, sources: cited.sources });
  const input = { operation: 'search', query: 'q', requestId: 'unanswered-1', domains: ['a.example'], maxSources: 2 };
  const task = await f.run('gemini.search', input);
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed'], JSON.stringify(task));
  assert.match(task.error, /SEARCH_UNANSWERED[\s\S]*额度可能已经用掉[\s\S]*工具调用次数已用尽/);
  assert.equal((await f.run('gemini.search', input)).id, task.id);
  assert.equal(f.sends().length, 1);
  f.update(cited);
  const next = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'unanswered-2' });
  assert.equal(next.status, 'succeeded', JSON.stringify(next));
});

test('a daily limit without any page makes later searches avoid the account', async t => {
  const f = fixture(t, { text: '抱歉，已达到工具调用次数上限，请明天再试。' });
  const task = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'daily-1' });
  assert.deepEqual([task.status, task.remoteState], ['failed', 'completed'], JSON.stringify(task));
  assert.match(task.error, /TOOL_LIMIT/);
  f.update(cited);
  await assert.rejects(f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'daily-2' }), /TOOL_LIMIT/);
  assert.equal(f.sends().length, 1);
});

test('only replies that did not search are refused', () => {
  const pages = cited.sources;
  const check = (text, sources = [], citations = []) => searchFailure({ text }, { sources, citations });
  assert.equal(check(exhausted, pages), 'SEARCH_UNANSWERED');
  assert.equal(check(exhausted), 'SEARCH_UNANSWERED');
  assert.equal(check('没有来源的回答'), 'SEARCH_UNANSWERED');
  assert.equal(check("I'm currently unable to browse the web.", pages), 'SEARCH_UNANSWERED');
  assert.equal(check('今天的搜索次数已用尽。'), 'TOOL_LIMIT');
  assert.equal(check("You've reached your daily limit."), 'TOOL_LIMIT');
  // A question about limits, answered from memory, says nothing about this account.
  assert.equal(check('Gemini has a daily limit of 100 prompts.'), 'SEARCH_UNANSWERED');
  for (const text of ['免费版的每日上限是 5 次，次日重置。', '这款手机无法联网时可以重启。', 'The daily limit is 100 prompts.']) {
    assert.equal(check(text, pages), undefined, text);
  }
  assert.equal(check(exhausted, pages, cited.citations), undefined);
});

test('filters come with a rule to stop searching, plain questions do not', () => {
  for (const filter of [{ domains: ['a.example'] }, { maxSources: 2 }, { dateFrom: '2026-01-01' }]) {
    assert.match(searchPrompt('q', filter), /搜索一两次就够[\s\S]*\n\nq$/);
  }
  assert.doesNotMatch(searchPrompt('q', { language: 'zh-CN' }), /一两次/);
});

const many = {
  text: 'A 说甲。B 说乙。C 说丙。',
  sources: ['https://other.test/1', 'https://a.example/2', 'https://docs.a.example/3']
    .map((url, index) => ({ sourceId: String(index + 1), title: 't' + index, url })),
  citations: [{ sourceId: '1', answerSpan: 'A 说甲。' }, { sourceId: '3', answerSpan: 'C 说丙。' }],
};

test('search filters are asked for in the message and applied to the source list', async t => {
  const f = fixture(t, many);
  const task = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'filter-1',
    domains: ['A.example'], maxSources: 1 });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  const { sources, citations, unverifiedSources, groundingUnavailable } = task.result;
  // The cited in-domain link wins the single place.
  assert.deepEqual(sources.map(row => row.url), ['https://docs.a.example/3']);
  assert.deepEqual(citations, [{ sourceId: '3', answerSpan: 'C 说丙。' }]);
  assert.equal(unverifiedSources, undefined);
  assert.equal(groundingUnavailable, true);
  assert.match(f.sends()[0].input.prompt, /A\.example[\s\S]*最多引用 1 个来源/);
});

test('a date range cannot be checked, so those links are never listed as sources', async t => {
  const f = fixture(t, many);
  const task = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'filter-2',
    dateFrom: '2026-01-01', dateTo: '2026-02-01' });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.deepEqual([task.result.sources, task.result.citations, task.result.groundingUnavailable], [[], [], true]);
  assert.equal(task.result.unverifiedSources.length, 3);
  assert.match(f.sends()[0].input.prompt, /不早于 2026-01-01、不晚于 2026-02-01/);
});

test('a table is asked for inside the analysis answer', async t => {
  const f = fixture(t, { text: reply });
  const task = await f.run('gemini.analyze', { operation: 'analyze', prompt: 'p', requestId: 'table-1',
    inputRefs: [f.shot], outputFormat: 'table' });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.deepEqual(task.result.data, { answer: '42' });
  assert.match(f.sends()[0].input.prompt, /Markdown table/);
});

test('search and analysis pass the advertised language on as part of the message', async t => {
  const f = fixture(t, cited);
  const found = await f.run('gemini.search', { operation: 'search', query: '谁获奖了', requestId: 'lang-1', language: 'zh-CN' });
  assert.equal(found.status, 'succeeded', JSON.stringify(found));
  f.update({ text: reply });
  const base = { prompt: '图里的数字', inputRefs: [f.shot], language: 'zh-CN' };
  const first = await f.run('gemini.analyze', { ...base, operation: 'analyze', requestId: 'lang-2' });
  assert.equal(first.status, 'succeeded', JSON.stringify(first));
  const next = await f.run('gemini.analyze', { ...base, operation: 'followUp', requestId: 'lang-3',
    conversationId: first.result.conversationId, expectedTurnId: first.result.turnId });
  assert.equal(next.status, 'succeeded', JSON.stringify(next));
  assert.equal(f.sends().length, 3);
  for (const { input } of f.sends()) {
    assert.match(input.prompt, /zh-CN/);
    assert.equal(input.language, undefined);
  }
});

test('an unlisted worker error is reported by its code', async t => {
  const f = fixture(t, { error: { code: 'SDK_UNAVAILABLE', remoteState: 'notStarted' } });
  const task = await f.run('gemini.search', { operation: 'search', query: 'q', requestId: 'code-1' });
  assert.equal(task.remoteState, 'notStarted');
  assert.match(task.error, /did not start\. SDK_UNAVAILABLE:/);
});

test('error codes are named, and anything not shaped like a code is withheld', () => {
  assert.match(directProbeReason(new DirectError('SOMETHING_NEW')), /^SOMETHING_NEW:/);
  assert.match(directProbeReason(new DirectError('UNCERTAIN', 'unknown')), /^UNCERTAIN:/);
  assert.match(directProbeReason(new DirectError('RATE_LIMITED')), /^RATE_LIMITED:/);
  assert.match(directProbeReason(new DirectError('BINDING_CHANGED')), /identity mismatch/);
  assert.match(directProbeReason({ code: 'EPERM' }), /^EPERM:/);
  for (const code of [undefined, 'a@example.com', 'g.a000-secret', 'X'.repeat(65), 7]) {
    assert.match(directProbeReason({ code, message: 'secret text' }), /^UNKNOWN_ERROR:(?!.*(secret|example|XX))/);
    assert.match(directProbeReason(new DirectError(code)), /^WORKER_ERROR:(?!.*(secret|example|XX))/);
  }
});

test('analyze reads only the named local file and follows up with the same one', async t => {
  const f = fixture(t, { text: '```json\n' + reply + '\n```' });
  const first = await f.run('gemini.analyze', { operation: 'analyze', prompt: '图里的数字', requestId: 'an-1', inputRefs: [f.shot] });
  assert.equal(first.status, 'succeeded', JSON.stringify(first));
  const { result } = first;
  assert.deepEqual(result.data, { answer: '42' });
  assert.equal(result.text, reply);
  assert.equal(result.turnId, 'rc_1');
  assert.equal(result.parentTurnId, null);
  assert.deepEqual(result.evidence, [{ inputRef: f.shot, region: { x: 0, y: 0, width: 10, height: 10 }, quote: '数字 42', status: 'modelReported' }]);
  assert.deepEqual(result.processedInputs, [{ inputRef: f.shot, status: 'processed', evidenceStatus: 'modelReported' }]);
  const sent = f.sends()[0];
  assert.equal(sent.action, 'analyze');
  assert.equal(sent.input.file.name, 'shot.png');
  assert.deepEqual(Buffer.from(sent.input.file.data, 'base64'), png);
  assert.ok(!JSON.stringify(sent).includes(JSON.stringify(f.files).slice(1, -1)), 'local directory stays local');
  const next = await f.run('gemini.analyze', { operation: 'followUp', prompt: '再确认', requestId: 'an-2',
    conversationId: result.conversationId, expectedTurnId: result.turnId, inputRefs: [f.shot] });
  assert.equal(next.status, 'succeeded', JSON.stringify(next));
  assert.equal(next.result.parentTurnId, 'rc_1');
  assert.equal(f.sends()[1].input.externalConversationId, 'c_find');
});

test('imported asset refs still work and unlocated evidence is never presented as checked', async t => {
  const f = fixture(t, { text: '我看到数字 42' });
  const { ref } = await importAsset(f.home, 'alpha', f.shot);
  const task = await f.run('gemini.analyze', { operation: 'analyze', prompt: 'p', requestId: 'an-3',
    inputRefs: [ref], outputFormat: 'json' });
  assert.equal(task.status, 'succeeded', JSON.stringify(task));
  assert.deepEqual([task.result.evidence, task.result.evidenceUnavailable, task.result.data],
    [[], true, { answer: '我看到数字 42' }]);
});

test('unsupported, oversized or protected files are refused without a submission', async t => {
  const f = fixture(t, { text: reply });
  const write = (name, bytes, directory = f.files) => {
    const file = join(directory, name);
    writeFileSync(file, bytes);
    return file;
  };
  const refs = [
    write('a.jpg', Buffer.from([255, 216, 255, 0, 255, 217])),
    write('fake.png', 'not a png'),
    write('big.txt', 'x'.repeat(1024 * 1024 + 1)),
    write('huge.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(20 * 1024 * 1024), Buffer.from('%%EOF')])),
    write('table.csv', 'a,b'),
    write('note.txt', 'service data', f.home),
    join(f.files, 'missing.png'),
    'shot.png',
    'https://a.example/shot.png',
  ];
  for (const [index, ref] of refs.entries()) {
    await f.refused('gemini.analyze', { operation: 'analyze', prompt: 'p', requestId: 'bad-' + index, inputRefs: [ref] });
  }
  const eleven = Array.from({ length: 11 }, (_, i) => write('n' + i + '.png', png));
  for (const extra of [{ inputRefs: eleven }]) {
    await f.refused('gemini.analyze', { operation: 'analyze', prompt: 'p', requestId: JSON.stringify(extra),
      inputRefs: [f.shot], ...extra });
  }
  assert.equal(f.sends().length, 0);
  await assert.rejects(readLocalFile(f.home, f.files + '\\..\\files\\shot.png'));
  await assert.rejects(readLocalFile(f.home, f.shot + ':stream.png'));
});

test('a failed upload frees the account while a lost reply keeps it blocked', async t => {
  const f = fixture(t, { error: { code: 'UPLOAD_FAILED', remoteState: 'notStarted' } });
  const analyze = requestId => f.run('gemini.analyze', { operation: 'analyze', prompt: 'p', requestId, inputRefs: [f.shot] });
  assert.match((await analyze('u-1')).error, /did not start\. UPLOAD_FAILED/);
  f.update({ error: { code: 'REPLY_LOST', remoteState: 'unknown' } });
  const lost = await analyze('u-2');
  assert.deepEqual([lost.status, lost.remoteState], ['interrupted', 'unknown']);
  assert.match(lost.error, /提交结果不明，没有重发。REPLY_LOST/);
  f.update({ text: reply });
  await assert.rejects(analyze('u-3'));
  assert.equal(f.sends().length, 2);
});

test('empty quota or unverified billing stops both before a send', async t => {
  for (const remote of [{ quota: 0 }, { billing: false }, { billing: null }]) {
    const f = fixture(t, { ...cited, ...remote });
    const { access } = f.boot();
    await assert.rejects(access.prepare('gemini.search', { operation: 'search', query: 'q', requestId: 's' }));
    assert.equal(f.sends().length, 0);
    await access.close();
  }
});

test('each new operation is accepted separately through account registration', async t => {
  const f = fixture(t, cited, { accept: false });
  const directProvider = createDirectProvider(f.home, { spawnProcess: f.spawnProcess });
  const cli = async (...args) => {
    let output, error;
    const code = await runAccountsCli(args, { home: f.home, directProvider, open: () => { throw new Error('browser'); },
      confirm: async () => true, stdout: value => { output = value; }, stderr: value => { error = value; } });
    assert.equal(code, 0, error);
    return JSON.parse(output);
  };
  for (const [tool, op] of [['gemini.search', 'search'], ['gemini.analyze', 'analyze'], ['gemini.analyze', 'followUp']]) {
    assert.equal((await cli('accept', 'alpha', tool, op, '--record', 'fixture')).acceptance, 'user-registered');
  }
  const rows = (await cli('check', 'alpha')).operations.filter(row => row.callable).map(row => row.name + ' ' + row.operation);
  assert.deepEqual(rows.sort(), ['gemini.analyze analyze', 'gemini.analyze followUp', 'gemini.search search']);
  await directProvider.close();
});

test('result shaping drops unsafe links and spans absent from the answer', () => {
  const answer = { text: 'abc', model: 'Auto', externalConversationId: 'c', turnId: 't' };
  const shaped = searchResult(answer, {
    sources: [{ sourceId: '1', title: 'x', url: 'javascript:alert(1)' }, { sourceId: '2', title: 'y', url: 'https://u:p@a.example' },
      { sourceId: '3', title: 'z', url: 'https://a.example/3' }],
    citations: [{ sourceId: '1', answerSpan: 'abc' }, { sourceId: '3', answerSpan: 'zzz' }],
  });
  assert.deepEqual(shaped.sources, [{ sourceId: '3', title: 'z', url: 'https://a.example/3' }]);
  assert.deepEqual([shaped.citations, shaped.groundingUnavailable], [[], true]);
  const text = { kind: 'text', lines: ['first', 'second'] };
  const good = analysisResult({ ...answer, text: JSON.stringify({ answer: 'ok', evidence: [{ line: 2, quote: 'second' }] }) }, text, 'r');
  assert.equal(good.processedInputs[0].evidenceStatus, 'verified');
  const invented = analysisResult({ ...answer, text: JSON.stringify({ answer: 'ok', evidence: [{ line: 2, quote: 'third' }] }) }, text, 'r');
  assert.deepEqual([invented.evidence, invented.evidenceUnavailable, invented.data.answer], [[], true, 'ok']);
});

test('a region outside the image drops only that piece of evidence', () => {
  const png = { kind: 'png', width: 100, height: 50 };
  const shape = regions => analysisResult({ text: JSON.stringify({ answer: 'ok',
    evidence: regions.map((region, index) => ({ region, quote: 'q' + index })) }), model: 'Auto',
  externalConversationId: 'c', turnId: 't' }, png, 'r');
  const seen = result => [result.evidence.map(item => item.quote), result.evidenceUnavailable,
    result.data.answer, result.processedInputs[0].evidenceStatus];
  assert.deepEqual(seen(shape([[0, 0, 100, 50], [10, 10, 5, 5]])), [['q0', 'q1'], undefined, 'ok', 'modelReported']);
  assert.deepEqual(seen(shape([[90, 0, 11, 5], [10, 10, 5, 5], [0, 0, 100, 51], null])), [['q1'], undefined, 'ok', 'modelReported']);
  assert.deepEqual(seen(shape([[90, 0, 11, 5], [0, 0, 100, 51]])), [[], true, 'ok', 'none']);
});

test('code tool output in a real reply does not leak into the answer', () => {
  // Shape of a live 2026-12-22 analysis reply: the model tried its code tool first.
  const reply = '\n\n```python?code_reference&code_event_index=1\nopen("number.png")\n\n```\n\n'
    + '```text?code_stdout&code_event_index=1\nFileNotFoundError\n\n```\n\n```json\n{\n  "answer": "42",\n  "evidence": []\n}\n```';
  const answer = { text: reply, model: 'Auto', externalConversationId: 'c', turnId: 't' };
  const shaped = analysisResult(answer, { kind: 'png', width: 240, height: 176 }, 'r');
  assert.deepEqual([shaped.data.answer, shaped.evidence, shaped.evidenceUnavailable], ['42', [], true]);
  assert.deepEqual(JSON.parse(shaped.text), { answer: '42', evidence: [] });
  const prose = analysisResult({ ...answer, text: '说明\n```python\nx\n```\n结果\n```json\n{"answer":"7","evidence":[{"region":[0,0,1,1],"quote":"7"}]}\n```' },
    { kind: 'png', width: 2, height: 2 }, 'r');
  assert.deepEqual([prose.data.answer, prose.evidence.length], ['7', 1]);
  assert.equal(searchResult(answer, {}).text.includes('code_'), false);
});
});
