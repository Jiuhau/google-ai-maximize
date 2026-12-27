import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { createDirectProvider, directDiagnostic } from '../src/gemini/direct.js';
import { createProvider } from '../src/gemini/provider.js';
import { createReceipt } from '../src/gemini/browser/receipt.js';

const account = { id: 'test-account', transport: 'gemini-webapi', identity: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  enabled: true, verified: { 'gemini.chat': ['new', 'continue'] } };
const input = { operation: 'new', prompt: '你好', requestId: 'request-1' };

async function fixture(t, mode = 'ok', timeoutMs = 5000, { clock, onSpawn } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'gam-direct-test-'));
  let launches = 0;
  const direct = createDirectProvider(home, {
    timeoutMs,
    spawnProcess(python, args, options) {
      launches++;
      onSpawn?.(launches);
      assert.ok(isAbsolute(python));
      assert.equal(args[0], '-I');
      assert.match(args[1], /direct[\\/]worker\.py$/);
      assert.equal(args.length, 2);
      assert.equal(options.env.GAM_HOME, home);
      assert.equal(options.env.GAM_PROXY, process.env.GAM_PROXY);
      assert.equal(options.shell, false);
      assert.equal(options.stdio[2], 'ignore');
      return spawn(process.execPath, ['-e', `
        let raw = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', data => raw += data);
        process.stdin.on('end', () => {
          const request = JSON.parse(raw);
          const mode = ${JSON.stringify(mode)};
          const launch = ${launches};
          const emit = data => process.stdout.write(JSON.stringify(data) + '\\n');
          if (mode === 'hang') return setInterval(() => {}, 1000);
          if (mode === 'bad-json') return process.stdout.write('private-sensitive-marker\\n');
          if (mode === 'login') return emit({ok:false,error:{code:'LOGIN_REQUIRED',
            message:'private-sensitive-marker',remoteState:'notStarted',retryable:false}});
          if (request.action === 'probe') {
            const now = ${clock ? clock() : 'Date.now()'};
            if (mode === 'verification-post-fail' && launch === 4) return emit({ok:false,error:{
              code:'QUOTA_UNKNOWN',remoteState:'notStarted',retryable:false}});
            const remaining = mode === 'verification-empty' && launch >= 4 ? 0
              : mode === 'verification-decrease' && launch >= 4 ? 40 : 50;
            const resetAt = mode === 'verification-reset' && launch >= 4
              ? '2099-02-01T00:00:00Z' : '2099-01-01T00:00:00Z';
            return emit({ok:true,result:{identity:(mode === 'mismatch' || mode === 'verification-post-binding' && launch === 4) ? 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              authenticated:true, model:'Auto', models:['gemini-自动','gemini-氦','gemini-neon'], capabilities:{'gemini.chat':['new','continue']},
              windows: mode === 'no-quota' ? [] : [{kind:'5h',remainingPercent:remaining,resetAt},{kind:'week',remainingPercent:80}],
              paidFallbackDisabled:(mode === 'billing' || mode === 'verification-post-billing' && launch === 4) ? null : true, checkedAt:mode === 'verification-stale' && launch === 2 ? now-1000 : now, expiresAt:now+10000}});
          }
          if (mode === 'verification-chat-fail') return emit({ok:false,error:{
            code:'WORKER_ERROR',remoteState:'unknown',retryable:false}});
          if (mode.startsWith('verification')) {
            const fs = require('node:fs');
            const filename = require('node:path').join(process.env.GAM_HOME, 'verification-number');
            let number;
            if (request.input.operation === 'new') {
              number = /[0-9]{8}$/.exec(request.input.prompt)?.[0];
              if (!number) process.exit(3);
              fs.writeFileSync(filename, number, { flag: 'wx' });
            } else {
              if (request.input.expectedTurnId !== 'first' || request.input.externalConversationId !== 'conversation-1') process.exit(3);
              number = fs.readFileSync(filename, 'utf8');
            }
            return emit({ok:true,result:{text:number,externalConversationId:'conversation-1',
              turnId:request.input.operation === 'new' ? 'first' : 'second',model:'Auto'}});
          }
          if (Object.keys(request.input).some(k => !['operation','prompt','requestId','model','externalConversationId','expectedTurnId'].includes(k))
            || request.accountId !== 'test-account' || request.expectedIdentity !== 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' || request.taskId !== 'task-1' || request.input.prompt !== '你好') process.exit(3);
          if (mode === 'binding-change') return emit({ok:false,error:{code:'BINDING_CHANGED', message:'private-sensitive-marker',
            remoteState:'notStarted',retryable:false}});
          if (mode === 'unknown') return emit({ok:false,error:{code:'RATE_LIMITED', message:'private-sensitive-marker',
            remoteState:'unknown',retryable:false}});
          emit({timing:{sent:12,done:34,note:'private-sensitive-marker'},ok:true,result:{text:'回复',externalConversationId:'conversation-1',turnId:'turn-2',
            model:request.input.model, extra:'private-sensitive-marker'}});
        });
      `], options);
    },
  });
  t.after(async () => { await direct.close(); await rm(home, { recursive: true, force: true }); });
  return { direct, home, launches: () => launches };
}

test('routes direct probe and dispatch through real JSON subprocesses, saves receipt, strips extra fields', async t => {
  const { direct, home, launches } = await fixture(t);
  const provider = createProvider(home, { direct, browser: { probe() { assert.fail('browser'); } } });
  t.after(() => provider.close());
  const initial = await provider.probe(account);
  assert.equal(initial.model, 'Auto');
  assert.equal((await provider.probe(account)).checkedAt, initial.checkedAt);
  assert.equal(launches(), 1);
  let sends = 0;
  const result = await provider.execute(account, 'gemini.chat', { ...input, unrelated: 'private-sensitive-marker' },
    { taskId: 'task-1', beforeSend() { sends++; } });
  assert.deepEqual(result, { text: '回复', externalConversationId: 'conversation-1', turnId: 'turn-2', model: 'Auto' });
  assert.equal(sends, 1);
  assert.equal(launches(), 2);
  const log = (await readFile(join(home, 'logs', 'timing.jsonl'), 'utf8')).trim();
  const [checked, sent] = log.split('\n').map(line => JSON.parse(line));
  assert.deepEqual([checked.action, checked.stages], ['probe', {}]);
  assert.deepEqual([sent.accountId, sent.action, sent.operation, sent.stages], [account.id, 'chat', 'new', { sent: 12, done: 34 }]);
  assert.ok(Number.isInteger(sent.totalMs));
  assert.doesNotMatch(log, /private-sensitive-marker|你好|回复|conversation-1/);
  assert.equal(createReceipt(home, 'task-1').read().externalConversationId, 'conversation-1');
  await assert.rejects(provider.execute(account, 'gemini.chat', input, { taskId: 'task-1', beforeSend() {} }),
    { code: 'DUPLICATE_SUBMISSION', remoteState: 'unknown' });
});

for (const [mode, code] of [['login','LOGIN_REQUIRED'], ['mismatch','IDENTITY_MISMATCH'],
  ['no-quota','QUOTA_UNKNOWN'], ['billing','PAID_FALLBACK_UNKNOWN'], ['bad-json','INVALID_RESPONSE']]) {
  test('direct preflight blocks ' + mode, async t => {
    const { direct, launches } = await fixture(t, mode);
    await assert.rejects(direct.execute(account, 'gemini.chat', input, { taskId: 'task-1', beforeSend() { assert.fail(); } }),
      error => error.code === code && error.remoteState === 'notStarted' && !error.message.includes('private-sensitive-marker'));
    assert.equal(launches(), 1);
  });
}

test('unknown remote state survives routing without leaking worker error messages', async t => {
  const { direct, home } = await fixture(t, 'unknown');
  const provider = createProvider(home, { direct });
  t.after(() => provider.close());
  await assert.rejects(provider.execute(account, 'gemini.chat', input, { taskId: 'task-1', beforeSend() {} }),
    error => error.code === 'RATE_LIMITED' && error.remoteState === 'unknown' && error.retryable === false
      && !error.message.includes('private-sensitive-marker'));
});

test('timeouts terminate subprocesses, and closed provider refuses new work', async t => {
  const { direct } = await fixture(t, 'hang', 250);
  await assert.rejects(direct.probe(account), { code:'WORKER_TIMEOUT' });
  await direct.close();
  await assert.rejects(direct.probe(account), { code:'WORKER_TIMEOUT' });
});

test('model and synchronous dispatch authorization checked before prompt transmission', async t => {
  const { direct } = await fixture(t);
  await assert.rejects(direct.execute(account, 'gemini.chat', { ...input, model: 'unsupported' },
    { taskId:'task-1', beforeSend() { assert.fail(); } }), { code:'MODEL_UNAVAILABLE' });
  await assert.rejects(direct.execute(account, 'gemini.chat', input,
    { taskId:'task-1', beforeSend() { return false; } }), { code:'NOT_AUTHORIZED', remoteState:'notStarted' });
});

test('onboarding can probe an unbound account without enabling execution', async t => {
  const { direct } = await fixture(t);
  const unbound = { id: account.id, transport: account.transport };
  assert.equal((await direct.probe(unbound)).identity, account.identity);
  await assert.rejects(direct.execute(unbound, 'gemini.chat', input, { taskId: 'task-1', beforeSend() {} }),
    { code: 'INVALID_REQUEST' });
});

test('continuation passes only conversation identifiers and validates the next turn', async t => {
  const { direct } = await fixture(t);
  const result = await direct.execute(account, 'gemini.chat', {
    ...input, operation: 'continue', conversationId: 'local-conversation',
    externalConversationId: 'conversation-1', expectedTurnId: 'turn-1',
  }, { taskId: 'task-1', beforeSend() {} });
  assert.equal(result.turnId, 'turn-2');
  assert.equal(result.externalConversationId, 'conversation-1');
});

// The snapshots below live for 10 s on a clock that only the test moves.
function fixedClock(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return { now: () => now, advance: ms => { now += ms; } };
}

test('cached evidence is cloned, scoped to the binding, and reused only while enough life remains', async t => {
  const time = fixedClock(t);
  const { direct, launches } = await fixture(t, 'ok', 5000, { clock: time.now });
  const first = await direct.probe(account);
  first.windows[0].remainingPercent = 0;
  time.advance(5000);
  const repeated = await direct.probe(account);
  assert.equal(repeated.windows[0].remainingPercent, 50);
  assert.equal(repeated.expiresAt, first.expiresAt);
  assert.equal(launches(), 1);
  time.advance(1);
  const refreshed = await direct.probe(account);
  assert.equal(refreshed.checkedAt, first.checkedAt + 5001);
  assert.equal(launches(), 2);
  await assert.rejects(direct.probe({ ...account, identity: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }), { code: 'IDENTITY_MISMATCH' });
  assert.equal(launches(), 3);
});

test('a nearly expired snapshot is probed again, so the slow start still sends', async t => {
  const time = fixedClock(t);
  // Every worker after the first takes 1 s to start.
  const { direct, launches } = await fixture(t, 'ok', 5000,
    { clock: time.now, onSpawn: launch => { if (launch > 1) time.advance(1000); } });
  await direct.probe(account);
  time.advance(9500);
  let sends = 0;
  const result = await direct.execute(account, 'gemini.chat', input,
    { taskId: 'task-1', beforeSend() { sends++; } });
  assert.equal(result.turnId, 'turn-2');
  assert.equal(sends, 1);
  assert.equal(launches(), 3);
});

test('a snapshot that expires before the pre-send recheck is still refused', async t => {
  const time = fixedClock(t);
  const { direct, launches } = await fixture(t, 'ok', 5000,
    { clock: time.now, onSpawn: launch => { if (launch === 2) time.advance(10000); } });
  await direct.probe(account);
  await assert.rejects(direct.execute(account, 'gemini.chat', input,
    { taskId: 'task-1', beforeSend() { assert.fail(); } }), { code: 'QUOTA_UNKNOWN', remoteState: 'notStarted' });
  assert.equal(launches(), 2);
});

test('worker rechecks chat binding and reports a changed identity without remote submission', async t => {
  const { direct, launches } = await fixture(t, 'binding-change');
  await direct.probe(account);
  await assert.rejects(direct.execute(account, 'gemini.chat', input, { taskId: 'task-1', beforeSend() {} }),
    { code:'IDENTITY_MISMATCH', remoteState:'notStarted' });
  assert.equal(launches(), 2);
  await direct.probe(account);
  assert.equal(launches(), 3);
});

test('missing interpreter and dedicated login have distinct safe diagnostics', async t => {
  const { direct, home } = await fixture(t, 'login');
  await assert.rejects(direct.probe(account), error =>
    error.code === 'LOGIN_REQUIRED' && directDiagnostic(error) === '账号 test-account 的 Google 登录失效了，请在本机终端运行 .\\login.cmd test-account 重新登录（会打开一个专用 Chrome 窗口）。');
  const original = process.env.GAM_DIRECT_PYTHON;
  process.env.GAM_DIRECT_PYTHON = join(home, 'missing-python.exe');
  const absent = createDirectProvider(home);
  try {
    await assert.rejects(absent.probe(account), error =>
      error.code === 'NOT_INSTALLED' && directDiagnostic(error) === 'Direct Gemini worker or Python dependency not installed.');
  } finally {
    await absent.close();
    if (original === undefined) delete process.env.GAM_DIRECT_PYTHON;
    else process.env.GAM_DIRECT_PYTHON = original;
  }
});

test('local two-turn verification uses fixed synthetic prompts and cannot repeat or enable an account', async t => {
  const { direct, home } = await fixture(t, 'verification');
  const candidate = { id: account.id, transport: account.transport };
  await assert.rejects(direct.verifyTwoTurns(candidate, async () => false), { code: 'NOT_AUTHORIZED' });
  let confirmations = 0;
  const record = await direct.verifyTwoTurns(candidate, async report => {
    confirmations++;
    assert.equal(report.paidFallbackDisabled, true);
    assert.equal(report.windows.length, 2);
    return true;
  });
  assert.match(record, /^direct-/);
  assert.equal(confirmations, 1);
  await assert.rejects(direct.verifyTwoTurns(candidate, async () => assert.fail()), { code: 'DUPLICATE_SUBMISSION' });
  const { existsSync, readFileSync } = await import('node:fs');
  assert.equal(existsSync(join(home, 'accounts.json')), false);
  const receipt = JSON.parse(readFileSync(join(home, 'direct', 'private', record + '.json'), 'utf8'));
  assert.equal(receipt.bothResponsesMatched, true);
  assert.equal(Object.hasOwn(receipt, 'identity'), false);
  await assert.rejects(direct.execute(candidate, 'gemini.chat', input, { taskId: 'unaccepted', beforeSend() {} }),
    { code: 'INVALID_REQUEST' });
});
for (const [mode, code] of [['login', 'LOGIN_REQUIRED'], ['no-quota', 'QUOTA_UNKNOWN'], ['billing', 'PAID_FALLBACK_UNKNOWN']]) {
  test('local verification blocks ' + mode + ' before confirmation', async t => {
    const { direct, launches } = await fixture(t, mode);
    await assert.rejects(direct.verifyTwoTurns({ id: account.id, transport: account.transport },
      async () => assert.fail()), { code });
    assert.equal(launches(), 1);
  });
}
for (const [mode, code, expectedLaunches, change] of [
  ['verification', null, 7, 'unchanged'],
  ['verification-decrease', null, 7, 'decreaseObserved'],
  ['verification-reset', null, 7, 'resetOrIncrease'],
  ['verification-empty', 'QUOTA_EXHAUSTED', 4, 'decreaseObserved'],
  ['verification-chat-fail', 'WORKER_ERROR', 4, 'unknown'],
  ['verification-post-fail', 'QUOTA_UNKNOWN', 4, undefined],
  ['verification-post-binding', 'IDENTITY_MISMATCH', 4, undefined],
  ['verification-post-billing', 'PAID_FALLBACK_UNKNOWN', 4, 'unknown'],
  ['verification-stale', 'QUOTA_UNKNOWN', 2, undefined],
]) {
  test('verification fresh evidence: ' + mode, async t => {
    const { direct, home, launches } = await fixture(t, mode);
    const initial = await direct.probe(account);
    let final;
    const attempt = direct.verifyTwoTurns(account, async () => {
      assert.equal(launches(), 1);
      return true; // offline synthetic subprocess fixture only
    }, evidence => { if (evidence.rounds) final = evidence; });
    if (code) await assert.rejects(attempt, { code });
    else await attempt;
    assert.equal(launches(), expectedLaunches);
    assert.equal(final.status, code ? 'failed' : 'completed');
    assert.equal(final.independentDebitProven, false);
    const first = final.rounds[0];
    if (first.before) assert.ok(Date.parse(first.before.checkedAt) > initial.checkedAt);
    if (first.after) {
      assert.ok(Date.parse(first.after.checkedAt) > Date.parse(first.before.checkedAt));
      assert.equal(first.changes[0].change, change);
      assert.equal(first.responseMatched, mode === 'verification-chat-fail' ? null : true);
      assert.ok(first.before.windows[0].resetAt);
    }
    if (!code) {
      assert.equal(final.bothResponsesMatched, true);
      assert.ok(Date.parse(final.rounds[1].before.checkedAt) > Date.parse(first.after.checkedAt));
    } else assert.equal(final.rounds.length, 1);
    const { readFileSync } = await import('node:fs');
    const persisted = readFileSync(join(home, 'direct', 'private', final.record + '.json'), 'utf8');
    assert.deepEqual(JSON.parse(persisted), final);
    assert.doesNotMatch(persisted, /conversation-1|private-sensitive-marker|aaaaaaaaaaaaaaaa/);
    await assert.rejects(direct.verifyTwoTurns(account, async () => assert.fail()));
  });
}

test('GAM_PROXY is forwarded to the worker environment', async t => {
  const old = process.env.GAM_PROXY;
  process.env.GAM_PROXY = 'http://127.0.0.1:7897';
  t.after(() => { if (old === undefined) delete process.env.GAM_PROXY; else process.env.GAM_PROXY = old; });
  const { direct } = await fixture(t, 'login');
  await assert.rejects(direct.execute(account, 'gemini.chat', input, { taskId: 'task-1', beforeSend() { assert.fail(); } }),
    { code: 'LOGIN_REQUIRED' });
});
