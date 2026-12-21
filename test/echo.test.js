import assert from 'node:assert/strict';
import { test } from 'node:test';
import { echoTool } from '../src/tools/echo.js';

test('echo tool exposes its registry metadata', () => {
  assert.equal(echoTool.name, 'test.echo');
  assert.equal(echoTool.pool, 'test');
  assert.equal(echoTool.group, 'examples');
  assert.ok(echoTool.description);
});

test('echo schema accepts optional fields and enforces strict limits', () => {
  const schema = echoTool.inputSchema;
  assert.deepEqual(schema.parse({ text: '' }), { text: '' });
  const maximum = {
    text: 'x'.repeat(65536),
    delayMs: 60000,
    writeFile: true,
    requestId: 'r'.repeat(128),
  };
  assert.deepEqual(schema.parse(maximum), maximum);
  assert.ok(schema.safeParse({ text: 'ok', delayMs: 0 }).success);

  for (const input of [
    {},
    { text: 123 },
    { text: 'x'.repeat(65537) },
    { text: '', delayMs: -1 },
    { text: '', delayMs: 0.5 },
    { text: '', delayMs: 60001 },
    { text: '', delayMs: '1' },
    { text: '', writeFile: 'true' },
    { text: '', requestId: '' },
    { text: '', requestId: 'r'.repeat(129) },
    { text: '', unexpected: true },
  ]) {
    assert.equal(schema.safeParse(input).success, false);
  }
});

test('echo returns input text without writing an artifact by default', async () => {
  const text = 'Hello, 世界!\n';
  const writeArtifact = () => assert.fail('unexpected artifact write');

  assert.deepEqual(
    await echoTool.execute({ text, requestId: 'r1' }, { writeArtifact }),
    { text },
  );
  assert.deepEqual(
    await echoTool.execute({ text: '', writeFile: false }, { writeArtifact }),
    { text: '' },
  );
});

test('echo writes the requested artifact and returns its path', async () => {
  const text = 'artifact contents';
  const calls = [];
  const writeArtifact = async (...args) => {
    calls.push(args);
    return 'artifacts/echo.txt';
  };

  const result = await echoTool.execute({ text, writeFile: true }, { writeArtifact });
  assert.deepEqual(calls, [['echo.txt', text]]);
  assert.deepEqual(result, { text, artifact: 'artifacts/echo.txt' });
});

test('echo waits before producing its result', async () => {
  const started = performance.now();
  const result = await echoTool.execute({ text: 'delayed', delayMs: 30 }, {});
  assert.ok(performance.now() - started >= 20);
  assert.deepEqual(result, { text: 'delayed' });
});

test('echo cancels a pending delay before writing an artifact', async () => {
  const controller = new AbortController();
  const pending = echoTool.execute(
    { text: 'cancelled', delayMs: 60000, writeFile: true },
    {
      signal: controller.signal,
      writeArtifact: () => assert.fail('unexpected artifact write'),
    },
  );
  controller.abort();

  await assert.rejects(pending, { name: 'AbortError' });
});

test('echo honours a pre-aborted signal even without a delay', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(
    echoTool.execute(
      { text: 'cancelled', writeFile: true },
      { signal, writeArtifact: () => assert.fail('unexpected artifact write') },
    ),
    { name: 'AbortError' },
  );
});

test('echo propagates artifact write failures', async () => {
  const error = new Error('write failed');
  await assert.rejects(
    echoTool.execute(
      { text: 'echo', writeFile: true },
      { writeArtifact: async () => { throw error; } },
    ),
    error,
  );
});
