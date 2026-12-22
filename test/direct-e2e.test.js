import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Runs the offline CLI → Node → Python chain, so that it cannot break unnoticed.
const script = fileURLToPath(new URL('../direct/e2e.mjs', import.meta.url));
const python = process.env.GAM_DIRECT_PYTHON
  || fileURLToPath(new URL('../direct/.venv/Scripts/python.exe', import.meta.url));
const skip = !existsSync(python) && 'no direct/.venv; set GAM_DIRECT_PYTHON to run it';

test('direct offline end-to-end script passes', { skip, timeout: 300_000 }, async () => {
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script], { windowsHide: true, timeout: 280_000 },
      (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
  });
  assert.match(output, /^PASS /m);
});
