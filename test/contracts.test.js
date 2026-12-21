import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { definitions } from '../src/gemini/contracts.js';

const def = id => definitions.find(item => item.name === 'gemini.' + id);
const valid = (id, input) => {
  const result = def(id).schemaFor(def(id).operations).safeParse(input);
  assert.equal(result.success, true, JSON.stringify(result.error?.issues));
};
const invalid = (id, input) => assert.equal(def(id).schemaFor(def(id).operations).safeParse(input).success, false);
const req = { requestId: 'r' };
const sourceRefs = [{ connectorId: 'c', sourceId: 's' }];
const daily = { mode: 'daily', timeZone: 'Asia/Shanghai', localTime: '08:00', startDate: '2026-12-21' };
const schedule = { ...req, operation: 'create', accountId: 'a', kind: 'chat', prompt: 'p' };

test('all 13 definitions serialize for all and each selected operation', () => {
  assert.equal(definitions.length, 13);
  assert.equal(new Set(definitions.map(item => item.name)).size, 13);
  for (const item of definitions) {
    for (const selected of [item.operations, ...item.operations.map(name => [name])]) {
      const schema = item.schemaFor(selected);
      assert.ok(schema instanceof z.ZodObject);
      const json = JSON.parse(JSON.stringify(z.toJSONSchema(schema, { io: 'input' })));
      assert.deepEqual(json.properties.operation.enum, selected);
      assert.equal(json.additionalProperties, false);
      const description = json.properties.operation.description;
      assert.match(description, /requestId 全局唯一，仅同请求重试复用/);
      for (const name of item.operations) {
        assert.equal(description.includes('\n' + name + '：'), selected.includes(name));
        if (!selected.includes(name)) assert.equal(schema.safeParse({ operation: name }).success, false);
      }
    }
    assert.throws(() => item.schemaFor([]));
    assert.throws(() => item.schemaFor(['unknown']));
  }
});

test('chat requires prompt and continuation identifiers, rejects external identifiers', () => {
  valid('chat', { operation: 'new', prompt: 'p', ...req });
  valid('chat', { operation: 'continue', prompt: 'p', conversationId: 'c', expectedTurnId: 't', ...req });
  invalid('chat', { operation: 'new', prompt: 'p' });
  invalid('chat', { operation: 'new', prompt: 'p', conversationId: 'c', ...req });
  invalid('chat', { operation: 'new', prompt: 'p', externalConversationId: 'c', ...req });
  invalid('chat', { operation: 'continue', prompt: 'p', conversationId: 'c', ...req });
  invalid('chat', { operation: 'new', prompt: ' ', ...req });
  invalid('chat', { operation: 'new', prompt: 'p', requestId: 'a'.repeat(129) });
  const schema = def('chat').schemaFor(['continue']);
  const json = z.toJSONSchema(schema, { io: 'input' });
  assert.match(json.properties.operation.description, /conversationId.*expectedTurnId/);
  assert.ok(!('title' in json.properties));
  assert.ok(json.required.includes('expectedTurnId'));
});

test('search and research enforce ordered dates, unique domains and plan approval', () => {
  valid('search', { operation: 'search', query: 'q', domains: ['example.com'], dateFrom: '2026-01-01', ...req });
  invalid('search', { operation: 'search', query: 'q', domains: ['example.com', 'EXAMPLE.com'], ...req });
  invalid('search', { operation: 'search', query: 'q', dateFrom: '2026-02-01', dateTo: '2026-01-01', ...req });
  valid('research', { operation: 'plan', topic: 'p', ...req });
  valid('research', { operation: 'plan', topic: 'p', startMode: 'auto', authorizationId: 'a', ...req });
  invalid('research', { operation: 'plan', topic: 'p', startMode: 'auto', ...req });
  invalid('research', { operation: 'plan', topic: 'p', startMode: 'auto', authorizationId: 'a', sourceRefs, ...req });
  invalid('research', { operation: 'confirmPlan', researchId: 'r', planId: 'p', expectedVersionId: 'v', ...req });
  valid('research', { operation: 'confirmPlan', researchId: 'r', planId: 'p', expectedVersionId: 'v', confirmationId: 'c', ...req });
  valid('research', { operation: 'status', researchId: 'r' });
  invalid('research', { operation: 'cancel', researchId: 'r' });
  invalid('research', { operation: 'export', researchId: 'r', versionId: 'v', format: 'pdf' });
});

test('analysis and audio overview require materials', () => {
  valid('analyze', { operation: 'analyze', prompt: 'p', sourceRefs, ...req });
  invalid('analyze', { operation: 'analyze', prompt: 'p', inputRefs: [], ...req });
  invalid('analyze', { operation: 'analyze', prompt: 'p', inputRefs: ['a', 'a'], ...req });
  valid('analyze', { operation: 'followUp', conversationId: 'c', expectedTurnId: 't', prompt: 'p', ...req });
  valid('podcast', { operation: 'generate', inputRefs: ['i'], ...req });
  invalid('podcast', { operation: 'generate', ...req });
});

test('media, creative and learning operations enforce disjoint fields', () => {
  valid('image', { operation: 'blend', imageRefs: ['a', 'b'], prompt: 'p', ...req });
  invalid('image', { operation: 'blend', imageRefs: ['a'], prompt: 'p', ...req });
  valid('video', { operation: 'gif', mode: 'edit', sourceRef: 's', prompt: 'p', timeRange: { startMs: 0, endMs: 100 }, ...req });
  invalid('video', { operation: 'gif', mode: 'edit', sourceRef: 's', prompt: 'p', durationSeconds: 2, ...req });
  invalid('video', { operation: 'gif', mode: 'generate', sourceRef: 's', prompt: 'p', ...req });
  invalid('video', { operation: 'edit', videoRef: 's', prompt: 'p', timeRange: { startMs: 100, endMs: 100 }, ...req });
  invalid('music', { operation: 'instrumental', prompt: 'p', lyrics: 'l', ...req });
  valid('canvas', { operation: 'update', canvasId: 'c', expectedVersionId: 'v', instructions: 'i', ...req });
  invalid('canvas', { operation: 'update', canvasId: 'c', expectedVersionId: 'v', instructions: 'i', kind: 'code', ...req });
  valid('slides', { operation: 'export', presentationId: 'p', versionId: 'v', format: 'pptx', ...req });
  invalid('slides', { operation: 'create', prompt: 'p', slideCount: 0, ...req });
  invalid('learning', { operation: 'storybook', prompt: 'p', ageRange: '10-8', ...req });
  invalid('learning', { operation: 'flashcards', prompt: 'p', questionCount: 1, ...req });
  valid('learning', { operation: 'quiz', prompt: 'p', questionTypes: ['trueFalse'], ...req });
  valid('agent', { operation: 'provideInput', agentId: 'a', inputRequestId: 'i', value: { choices: [1, true] }, ...req });
  invalid('agent', { operation: 'provideInput', agentId: 'a', inputRequestId: 'i', ...req });
});

test('schedule timing, kind and updates are validated', () => {
  valid('schedule', { ...schedule, timing: daily });
  valid('schedule', { ...schedule, timing: { mode: 'once', timeZone: 'Asia/Shanghai', runAt: '2026-12-21T08:00:00+08:00' } });
  invalid('schedule', { ...schedule, timing: { mode: 'once', timeZone: 'Asia/Shanghai', runAt: '2026-12-21T08:00:00Z' } });
  invalid('schedule', { ...schedule, timing: { ...daily, mode: 'weekly' } });
  invalid('schedule', { ...schedule, timing: { ...daily, weekdays: [1] } });
  invalid('schedule', { ...schedule, timing: { ...daily, mode: 'weekly', weekdays: [1, 1] } });
  invalid('schedule', { ...schedule, timing: { ...daily, endDate: '2026-12-20' } });
  invalid('schedule', { ...schedule, timing: daily, allowedDomains: ['example.com'] });
  invalid('schedule', { ...schedule, accountId: undefined, timing: daily });
  invalid('schedule', { operation: 'update', scheduleId: 's', expectedVersionId: 'v', changes: {}, ...req });
  invalid('schedule', { operation: 'update', scheduleId: 's', expectedVersionId: 'v', changes: { kind: 'tasks' }, ...req });
  valid('schedule', { operation: 'update', scheduleId: 's', expectedVersionId: 'v', changes: { timing: daily }, ...req });
  invalid('schedule', { operation: 'history', scheduleId: 's', from: '2026-12-21T00:00:00Z', to: '2026-12-21T01:00:00+08:00' });
});

test('operation descriptions expose conditional requirements to MCP callers', () => {
  const description = (id, operations) => z.toJSONSchema(
    def(id).schemaFor(operations), { io: 'input' },
  ).properties.operation.description;
  assert.match(description('analyze', ['analyze']), /inputRefs\/sourceRefs 至少一项非空/);
  assert.match(description('research', ['plan']), /auto 须 authorizationId/);
  assert.match(description('research', ['confirmPlan']), /researchId\/planId\/expectedVersionId\/confirmationId/);
  assert.match(description('schedule', ['create']), /kind=chat 禁 allowedDomains\/constraints/);
  assert.match(description('schedule', ['create']), /weekly 须 weekdays/);
  assert.match(description('video', ['gif']), /edit 须 sourceRef/);
  assert.doesNotMatch(description('research', ['status']), /authorizationId|confirmPlan/);
});
