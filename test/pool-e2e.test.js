import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createGemini } from '../src/gemini/index.js';
import { browserProvider, createProvider, inspectAccount } from '../src/gemini/provider.js';
import { createStore } from '../src/store.js';
import { createTasks } from '../src/tasks.js';

const testDir = fileURLToPath(new URL('.', import.meta.url));
const identity = createHash('sha256').update('synthetic offline account').digest('hex');
const model = 'Pro';
const search = 'gemini.search';
const research = 'gemini.research';
const canvas = 'gemini.canvas';
const verified = { [search]: ['search'], [research]: ['plan', 'confirmPlan', 'status', 'get', 'export'],
  [canvas]: ['create', 'get'] };
const source = { url: 'https://example.org/report', title: 'Fixture source' };
const plan = { externalId: 'research-native', planId: 'plan-native', planText: 'Review the fixture source', state: 'awaitingConfirmation' };
const document = { externalId: 'canvas-native', versionId: 'canvas-v1', kind: 'document', content: 'Fixture document' };

// Only the BrowserSkill page/session boundary is simulated. The response is a
// synthetic observation, with explicit actions and route/identity checks. No
// browser, HTTP transport, credentials, or provider execute stub is used.
function browserFixture({ wrongIdentity = false } = {}) {
  const dispatches = [];
  const visits = [];
  let researchState = plan.state;
  async function open() {
    return {
      async close() {},
      async page(target) {
        visits.push(target);
        let current = target;
        let selected = false;
        let composed = false;
          let searchSelected = false;
          let researchOpened = false;
          let researchSelected = false;
          let researchPrepared = false;
        return {
          path: target,
          async evaluate(expression, signal, beforeDispatch) {
            signal.throwIfAborted();
            if (expression.startsWith('location.origin')) return current;
            const match = /\n\}\)\(("[^"\n]*"),("[^"\n]*"|null),(\{.*\}),(?:async )?function (\w+)\(/.exec(expression);
            assert.ok(match, 'Unrecognized BrowserSkill page evaluation');
            const [, route, expected, options, action] = match;
            const o = JSON.parse(options);
            assert.equal(JSON.parse(route), current);
            const observed = wrongIdentity ? '0'.repeat(64) : identity;
            if (JSON.parse(expected) && JSON.parse(expected) !== observed) return { error: 'identity' };
            const reply = value => ({ identity: observed, ...value });
            const dispatch = (kind, next) => {
              assert.equal(typeof beforeDispatch, 'function');
              beforeDispatch();
              dispatches.push(kind);
              current = next;
              return reply({ submitted: true });
            };
            if (action === 'usagePanel') return reply({ rows: ['Current usage\n20% used', 'Weekly limit\n20% used'],
              extra: ['false'], recharge: [], now: Date.now() });
            if (action === 'usageExplanation') return reply({ fiveHours: true });
            if (action === 'chatPage' && o.phase === 'probe') return reply({ model });
            if (action === 'visibleCommands') {
              assert.equal(beforeDispatch, undefined);
              return reply({ visible: ['google search', 'deep research', 'canvas'] });
            }
            if (action === 'findPage') {
              assert.equal(o.search, true);
              assert.equal(o.prompt, 'Find fixture evidence');
              if (o.phase === 'preflight') return reply({ count: 0 });
              if (o.phase === 'select-search') {
                assert.equal(typeof beforeDispatch, 'function');
                beforeDispatch();
                searchSelected = true;
                return reply({ selected: true });
              }
              if (o.phase === 'compose') {
                assert.ok(searchSelected);
                return reply({ count: 0 });
              }
              if (o.phase === 'submit') return dispatch('search', '/app/search-native');
              if (o.phase === 'reply') return reply({ turnId: 'search-turn', text: 'Fixture evidence', model,
                sources: [source], citations: [{ url: source.url, answerSpan: 'Fixture evidence' }] });
            }
            if (action === 'researchPage') {
              if (o.action === 'open') {
                assert.equal(researchOpened, false);
                beforeDispatch?.();
                researchOpened = true;
                return reply({ opened: true });
              }
              if (o.action === 'select') {
                assert.ok(researchOpened && !researchSelected);
                beforeDispatch?.();
                researchSelected = true;
                return reply({ selected: true });
              }
              if (o.action === 'prepare') {
                assert.ok(researchSelected && !researchPrepared);
                assert.equal(o.prompt, 'Fixture topic');
                researchPrepared = true;
                return reply({ prepared: true });
              }
              if (o.action === 'plan') {
                assert.ok(researchPrepared);
                assert.equal(o.prompt, 'Fixture topic');
                return dispatch('plan', '/app/research-thread');
              }
              if (o.action === 'read') return reply({ ...plan, state: researchState });
              if (o.action === 'confirmPlan') {
                assert.equal(o.snapshot.planId, plan.planId);
                const result = dispatch('confirmPlan', '/app/research-thread');
                researchState = 'researching';
                return result;
              }
            }
            if (action === 'studioPage') {
              assert.equal(o.mode, 'Canvas');
              if (o.phase === 'probe') { beforeDispatch?.(); return reply({ opened: true }); }
              if (o.phase === 'compose' && !selected) { beforeDispatch?.(); selected = true; return reply({ selected }); }
              if (o.phase === 'compose') { composed = true; return reply({ composed }); }
              if (o.phase === 'submit') {
                assert.ok(selected && composed);
                return dispatch('canvas', '/app/canvas-thread');
              }
              if (o.phase === 'read') {
                assert.equal(o.externalId, document.externalId);
                assert.equal(o.versionId, document.versionId);
              }
              if (['reply', 'read'].includes(o.phase)) return reply(document);
            }
            assert.fail(`Unexpected browser observation ${action}/${o.phase ?? o.action}`);
          },
        };
      },
    };
  }
  return { open, dispatches, visits };
}

async function fixture(t, options) {
  const home = await mkdtemp(path.join(testDir, '.pool-fixture-'));
  const browser = browserFixture(options);
  const account = { id: 'fixture', browser: 'offline-fixture', identity, enabled: true, verified };
  await writeFile(path.join(home, 'accounts.json'), JSON.stringify({ accounts: [account] }));
  const provider = createProvider(home, { browser: browserProvider(browser.open, inspectAccount, home) });
  const gemini = createGemini(home, provider);
  const store = createStore(path.join(home, 'tasks.sqlite'), gemini.tools);
  const tasks = createTasks(store, home, gemini);
  t.after(async () => {
    try { await tasks.close(); await gemini.close(); }
    finally { store.close(); await rm(home, { recursive: true, force: true }); }
  });
  async function run(name, input) {
    const queued = await tasks.submit(name, input);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const task = tasks.getTask(queued.id);
      if (!['queued', 'running'].includes(task.status)) return task;
      await delay(20);
    }
    assert.fail(`Task timed out: ${name}/${input.operation}`);
  }
  async function success(name, input) {
    const task = await run(name, input);
    assert.equal(task.status, 'succeeded', JSON.stringify(task));
    assert.equal(task.accountId, account.id);
    return task.result;
  }
  return { home, browser, tasks, run, success };
}

test('native search produces grounded citations via the task scheduler', async t => {
  const f = await fixture(t);
  const input = { operation: 'search', requestId: 'search-1', query: 'Find fixture evidence' };
  const result = await f.success(search, input);
  assert.equal(result.text, 'Fixture evidence');
  assert.equal(result.sources[0].url, source.url);
  assert.equal(result.citations[0].sourceId, result.sources[0].sourceId);
  assert.equal(result.externalConversationId, 'search-native');
  assert.deepEqual(f.browser.dispatches, ['search']);
  await f.success(search, input);
  assert.deepEqual(f.browser.dispatches, ['search']);
});

test('canvas artifact is written by tasks and get reuses native object without dispatch', async t => {
  const f = await fixture(t);
  const created = await f.success(canvas, { operation: 'create', requestId: 'canvas-1', kind: 'document', prompt: 'Create fixture document' });
  assert.equal(created.externalId, document.externalId);
  assert.equal(created.versionId, document.versionId);
  assert.ok(created.canvasId);
  const retrieved = await f.success(canvas, { operation: 'get', canvasId: created.canvasId, versionId: created.versionId });
  assert.equal(retrieved.canvasId, created.canvasId);
  assert.equal(retrieved.externalId, created.externalId);
  for (const result of [created, retrieved]) {
    const [artifact] = result.artifacts;
    assert.equal(artifact.mimeType, 'text/plain');
    assert.equal(artifact.sizeBytes, Buffer.byteLength(document.content));
    assert.equal(await readFile(artifact.path, 'utf8'), document.content);
  }
  await assert.rejects(f.tasks.submit(canvas, { operation: 'get', canvasId: created.canvasId, accountId: 'other-fixture' }));
  await assert.rejects(f.tasks.submit(canvas, { operation: 'get', canvasId: created.canvasId, versionId: 'stale-version' }));
  assert.ok(f.browser.visits.includes('/app/canvas-thread'));
  assert.deepEqual(f.browser.dispatches, ['canvas']);
});

test('research plan is bound to its native object and missing consent blocks confirmation', async t => {
  const f = await fixture(t);
  const result = await f.success(research, { operation: 'plan', requestId: 'plan-1', topic: 'Fixture topic', startMode: 'review' });
  assert.equal(result.researchState, 'awaitingConfirmation');
  assert.equal(result.externalId, plan.externalId);
  assert.ok(result.researchId && result.planId && result.versionId);
  assert.notEqual(result.planId, plan.planId);
  const status = await f.success(research, { operation: 'status', researchId: result.researchId });
  assert.equal(status.researchState, 'awaitingConfirmation');
  assert.equal(status.researchId, result.researchId);
  const input = { operation: 'confirmPlan', requestId: 'confirm-1', researchId: result.researchId,
    planId: result.planId, expectedVersionId: result.versionId, confirmationId: 'invalid-fixture' };
  const denied = await f.run(research, input);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.remoteState, 'notStarted');
  assert.match(denied.error, /consent/i);
  assert.deepEqual(f.browser.dispatches, ['plan']);
  // A synthetic persisted consent record exercises the real one-use consumer;
  // its database lives only in this newly created, isolated fixture home.
  const { confirmationId: ignored, ...ordinary } = { ...input, requestId: 'confirm-2' };
  const canonicalInput = Object.fromEntries(Object.entries(ordinary).sort(([a], [b]) => a.localeCompare(b)));
  const digest = createHash('sha256').update(JSON.stringify({ accountId: 'fixture', input: canonicalInput, name: research })).digest('hex');
  const alias = 'synthetic-consent';
  const db = new DatabaseSync(path.join(f.home, 'consent.sqlite'));
  try { db.prepare('INSERT INTO consents (requestId,digest,alias,issuedAt,expiresAt) VALUES (?,?,?,?,?)')
    .run(ordinary.requestId, digest, alias, Date.now() - 1, Date.now() + 60000); }
  finally { db.close(); }
  const confirmed = await f.success(research, { ...ordinary, confirmationId: alias });
  assert.equal(confirmed.researchState, 'researching');
  assert.equal(confirmed.researchId, result.researchId);
  assert.deepEqual(f.browser.dispatches, ['plan', 'confirmPlan']);
});

test('wrong browser identity is refused before any feature submission', async t => {
  const f = await fixture(t, { wrongIdentity: true });
  await assert.rejects(f.tasks.submit(search, { operation: 'search', requestId: 'wrong-id', query: 'Find fixture evidence' }));
  assert.ok(f.browser.visits.includes('/usage'));
  assert.deepEqual(f.browser.dispatches, []);
});
