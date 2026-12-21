import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeYorkCompletion, decodeYorkSearch } from '../src/gemini/local/results.js';

function search(text) {
  return { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text }] } };
}

test('York MCP text only yields candidate links, never native citations', () => {
  const footer = '\n\n---\nSources:\n';
  assert.deepEqual(decodeYorkSearch(search('answer'), 3), { text: 'answer', sourceCandidates: [] });
  const lines = ['1. One — https://example.org/a#:~:text=a', '2. Again — https://example.org/a',
    '3. Two — https://example.org/b#section'];
  assert.deepEqual(decodeYorkSearch(search('answer' + footer + lines.join('\n') + '\n'), 3), {
    text: 'answer', sourceCandidates: [
      { title: 'One', url: 'https://example.org/a' },
      { title: 'Two', url: 'https://example.org/b#section' },
    ],
  });
  for (const line of ['1. bad — file:///sample', '1. bad — https://user@example.org/', lines[1], footer]) {
    assert.throws(() => decodeYorkSearch(search('answer' + footer + line), 3));
  }
  const bad = search('failed');
  bad.result.isError = true;
  assert.throws(() => decodeYorkSearch(bad, 3));
  assert.throws(() => decodeYorkSearch(search('answer'), 2));
});

function completion(model, content) {
  return { object: 'chat.completion', id: 'chatcmpl-random', model, usage: { completion_tokens: 3 },
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] };
}

test('OpenAI id and token counts are not Apps evidence; reject incomplete or wrong model results', () => {
  const model = 'gemini-3.6-flash';
  const value = completion(model, 'answer');
  assert.deepEqual(decodeYorkCompletion(value, model), { text: 'answer', mediaCandidates: [] });
  assert.throws(() => decodeYorkCompletion(value, 'gemini-3.1-pro'));
  value.choices[0].finish_reason = 'length';
  assert.throws(() => decodeYorkCompletion(value, model));
  assert.throws(() => decodeYorkCompletion(completion(model, ' '), model));
});

test('bounded York inline payload decoding preserves order, never follows links or writes files', () => {
  const decode = (model, text) => decodeYorkCompletion(completion(model, text), model);
  const first = '![image](data:image/png;base64,AQID)';
  const second = '![image](data:image/jpeg;base64,BAU=)';
  assert.deepEqual(decode('gemini-image', ['caption', first, second].join('\n\n')), {
    text: 'caption', mediaCandidates: [
      { declaredMimeType: 'image/png', bytes: Buffer.from([1, 2, 3]) },
      { declaredMimeType: 'image/jpeg', bytes: Buffer.from([4, 5]) },
    ],
  });
  assert.equal(decode('gemini-video', '[audio](data:video/mp4;base64,AA==)').mediaCandidates.length, 1);
  assert.equal(decode('gemini-music', '[audio](data:audio/mpeg;base64,AA==)').mediaCandidates.length, 1);
  for (const text of [first.replace('AQID', 'AB=='), first.replace('png', 'svg'), first.replace('AQID', 'AA'),
    '![image](https://example.org/asset)', 'caption', Array(9).fill(first).join('\n\n'),
    first.replace('AQID', 'A'.repeat(11200000))]) {
    assert.throws(() => decode('gemini-image', text));
  }
  assert.throws(() => decode('gemini-music', first));
});
