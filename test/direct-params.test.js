// What the published schema offers for a subscription account must not be refused by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { directOperations } from '../src/gemini/access/accounts.js';
import { definitions } from '../src/gemini/contracts.js';
import { createDirectProvider } from '../src/gemini/direct.js';

const identity = 'c'.repeat(64);
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000028000000140802000000000000000000000049454e44ae426082', 'hex');

// Answers the probe; any other request is reported back as having reached the worker.
const script = `
  let raw = '';
  process.stdin.on('data', d => raw += d).on('end', () => {
    const request = JSON.parse(raw);
    const now = Date.now();
    const reply = request.action === 'probe'
      ? { ok: true, result: { identity: '${identity}', authenticated: true, model: 'Auto',
          capabilities: ${JSON.stringify(directOperations)},
          windows: [{ kind: '5h', remainingPercent: 50 }, { kind: 'week', remainingPercent: 50 }],
          paidFallbackDisabled: true, checkedAt: now, expiresAt: now + 10000 } }
      : { ok: false, error: { code: 'REACHED_WORKER', remoteState: 'notStarted', retryable: false } };
    process.stdout.write(JSON.stringify(reply) + '\\n');
  });
`;

const runAt = new Date(Date.now() + 86400000).toISOString().slice(0, 16) + ':00Z';
const timing = { mode: 'once', timeZone: 'UTC', runAt };
const samples = {
  accountId: 'alpha', requestId: 'request', model: 'Auto', prompt: 'p', query: 'q', topic: 't', requirements: 'r',
  language: 'zh-CN', domains: ['a.example'], dateFrom: '2026-01-01', dateTo: '2026-02-01', maxSources: 3,
  conversationId: 'conversation', expectedTurnId: 'rc_1', expectedVersionId: 'v1', versionId: 'v1',
  researchId: 'research', imageId: 'image', learningId: 'learning', canvasId: 'canvas', presentationId: 'deck', musicId: 'music', videoId: 'video',
  podcastId: 'podcast', agentId: 'agent', scheduleId: 'schedule', inputRefs: ['shot'], imageRef: 'shot',
  imageRefs: ['shot', 'other'], outputFormat: 'table', count: 1, aspectRatio: '9:16', title: 'T', slideCount: 3,
  theme: 'dark', genre: 'jazz', ageRange: '6-8', pageCount: 10, questionCount: 50, questionTypes: ['trueFalse'],
  difficulty: 'hard', cardCount: 100, goal: 'g', constraints: 'c', timing, state: 'active', limit: 5,
  changes: { title: 'T', prompt: 'p', timing },
};
const kinds = { 'gemini.canvas': 'app', 'gemini.schedule': 'chat' };

// The native IDs the gateway adds from its own records.
function native(name, op, input) {
  if (['continue', 'followUp'].includes(op) || ['status', 'get'].includes(op)
      || (name === 'gemini.podcast' && op === 'generate')) input.externalConversationId = 'c_native';
  if (name === 'gemini.schedule' && !['create', 'list'].includes(op)) input.externalId = 'native';
  if (name === 'gemini.podcast' && op === 'get') input.externalId = 'native';
  return input;
}

test('every published parameter of every direct operation reaches the worker', async t => {
  const home = mkdtempSync(join(tmpdir(), 'gam-direct-params-'));
  const direct = createDirectProvider(home, { spawnProcess: (python, args, options) => spawn(process.execPath, ['-e', script], options) });
  t.after(async () => {
    await direct.close();
    rmSync(home, { recursive: true, force: true });
  });
  const account = { id: 'alpha', transport: 'gemini-webapi', identity, enabled: true, verified: directOperations };
  let count = 0;
  for (const [name, operations] of Object.entries(directOperations)) {
    const definition = definitions.find(tool => tool.name === name);
    for (const operation of operations) {
      const label = name + '.' + operation;
      const schema = definition.schemaFor([operation], { direct: [operation] });
      const fields = Object.keys(z.toJSONSchema(schema, { io: 'input' }).properties).filter(key => key !== 'operation');
      const input = { operation };
      for (const field of fields) {
        const sample = field === 'kind' ? kinds[name] : samples[field];
        assert.ok(sample !== undefined, label + ' publishes ' + field + ' without a sample here');
        input[field] = sample;
      }
      const parsed = schema.safeParse(input);
      assert.ok(parsed.success, label + ' ' + parsed.error);
      await assert.rejects(direct.execute(account, name, native(name, operation, { ...input }), {
        taskId: 'task-' + ++count, beforeSend: () => true, beforeConfirm: () => true, writeArtifact: () => 'unused',
        readAsset: async () => ({ filename: 'shot.png', mimeType: 'image/png', bytes: png }),
      }), error => {
        assert.equal(error.reportedCode, 'REACHED_WORKER', label + ': ' + error.code);
        return true;
      });
    }
  }
});

const published = (tool, operations, audience) =>
  z.toJSONSchema(definitions.find(item => item.name === 'gemini.' + tool).schemaFor(operations, audience), { io: 'input' });

test('only accounts that cannot take a parameter remove it from the published schema', () => {
  const full = published('image', ['generate']);
  const alone = published('image', ['generate'], { direct: ['generate'], mixed: [] });
  const mixed = published('image', ['generate'], { direct: [], mixed: ['generate'] });
  const others = published('image', ['generate'], { direct: [], mixed: [] });
  assert.ok(full.properties.aspectRatio && mixed.properties.aspectRatio && others.properties.aspectRatio);
  assert.equal(alone.properties.aspectRatio, undefined);
  assert.equal(alone.properties.model.const, 'Auto');
  assert.doesNotMatch(alone.properties.operation.description, /aspectRatio/);
  assert.match(mixed.properties.operation.description, /直连账号不支持 aspectRatio\/size/);
  assert.equal(others.properties.operation.description, full.properties.operation.description);

  // An unrestricted operation of the same tool keeps the wider field.
  const schedule = published('schedule', ['create', 'list'], { direct: ['create', 'list'] });
  assert.deepEqual(schedule.properties.kind.enum, ['chat', 'tasks']);
  assert.deepEqual(published('schedule', ['create'], { direct: ['create'] }).properties.kind.enum, ['chat']);
  const narrowed = definitions.find(item => item.name === 'gemini.schedule')
    .schemaFor(['create', 'list'], { direct: ['create', 'list'] });
  assert.equal(narrowed.safeParse({ operation: 'create', accountId: 'a', requestId: 'r', kind: 'tasks',
    prompt: 'p', timing }).success, false);
  const update = published('schedule', ['update'], { direct: ['update'] });
  assert.ok(update.required.includes('changes'));
  assert.doesNotMatch(published('schedule', ['create'], { direct: ['create'] }).properties.operation.description, /tasks 可用|周期须/);
});

test('connected sources are not offered because the gateway refuses them on every account', () => {
  for (const [tool, operation] of [['analyze', 'analyze'], ['search', 'search'], ['research', 'plan']]) {
    const schema = published(tool, [operation], { direct: [], mixed: [] });
    assert.equal(schema.properties.sourceRefs, undefined);
    assert.doesNotMatch(schema.properties.operation.description, /sourceRefs/);
  }
  assert.equal(published('schedule', ['update'], { direct: [], mixed: [] }).properties.changes.properties.sourceRefs, undefined);
});
