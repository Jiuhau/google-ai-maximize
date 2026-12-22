import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// A child with its own hidden console and piped stdio, like consent-cli with a redirected request.
test('the controlling console opens for local consent on Windows', { skip: process.platform !== 'win32' }, async () => {
  const module = new URL('../src/gemini/consent.js', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e',
    `import { openTerminal } from ${JSON.stringify(module)};
     const terminal = openTerminal();
     process.stdout.write(String(terminal.input.isTTY && terminal.output.isTTY));
     terminal.close();`], { windowsHide: true, timeout: 30_000 });
  assert.equal(stdout, 'true');
});
