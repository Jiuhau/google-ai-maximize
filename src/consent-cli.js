import os from 'node:os';
import path from 'node:path';
import { requestConsent } from './gemini/consent.js';

async function main() {
  if (process.argv.length !== 2 || process.stdin.isTTY) {
    throw new Error('Supply one pending JSON request on redirected stdin; confirm on the local terminal.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Invalid pending request');
    chunks.push(chunk);
  }
  const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  const home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google AI Maximize',
  ));
  const result = await requestConsent(home, envelope);
  console.log(JSON.stringify(result));
}

main().catch(() => {
  console.error('Local consent denied or invalid pending request.');
  process.exitCode = 1;
});
