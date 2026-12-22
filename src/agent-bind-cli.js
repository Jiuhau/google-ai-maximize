import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { accountReader } from './gemini/access/accounts.js';
import { conversations } from './gemini/access/conversations.js';
import { outputs } from './gemini/access/materials.js';
import { chatId, openSession, route } from './gemini/browser/session.js';
import { definitions } from './gemini/contracts.js';
import { inspectTaskBinding } from './gemini/features/agent.js';

const name = 'gemini.agent';

async function readThread(stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 512) throw new Error();
    chunks.push(bytes);
  }
  const id = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!chatId(id)) throw new Error();
  return id;
}

function regularFile(filename) {
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function bind(home, accountId, nativeThreadId, open) {
  const config = path.join(home, 'accounts.json');
  const lockFile = path.join(home, 'instance-lock.sqlite');
  const dataFile = path.join(home, 'gemini.sqlite');
  for (const file of [config, lockFile, dataFile]) regularFile(file);
  const lock = new DatabaseSync(lockFile);
  let history;
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const original = fs.readFileSync(config, 'utf8');
    const account = accountReader(home, definitions)().accounts.find(a => a.id === accountId);
    if (account?.transport !== 'browser' || account.enabled !== true || !account.verified[name]?.includes('status')
        || !/^[a-f0-9]{64}$/.test(account.identity)) throw new Error();
    history = conversations(home);
    if (history.blocked(account)) throw new Error();
    const input = { accountId, operation: 'status' };
    const deadline = Date.now() + 20_000;
    const signal = AbortSignal.timeout(20_000);
    const session = await open(account, signal);
    let result;
    try {
      const page = await session.page(route(account, 'app'), signal);
      result = await inspectTaskBinding({ account, input, name, page, signal, deadline }, nativeThreadId);
    } finally {
      await session.close();
    }
    signal.throwIfAborted();
    if (Date.now() >= deadline || fs.readFileSync(config, 'utf8') !== original || history.blocked(account)) throw new Error();

    // Rebinding the same verified native object reuses its opaque local ID.
    const db = new DatabaseSync(dataFile, { readOnly: true });
    let existing;
    try {
      existing = db.prepare('SELECT id FROM objects WHERE accountId=? AND tool=? AND externalId=?')
        .get(accountId, name, nativeThreadId);
    } finally {
      db.close();
    }
    const previous = existing && history.lookup(name, { ...input, agentId: existing.id });
    history.bind(account);
    const saved = history.finish({ account, name, input, previous, result, readOnly: true, refs: [], outputs: outputs() });
    return { agentId: saved.agentId, agentState: saved.agentState, nativeStatus: saved.nativeStatus };
  } finally {
    history?.close();
    lock.close();
  }
}

export async function runAgentBindCli(args, {
  home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google AI Maximize')),
  stdin = process.stdin, stdout = console.log, stderr = console.error, open = openSession,
} = {}) {
  if (args.length !== 1 || !args[0]?.trim() || args[0].startsWith('-')) {
    stderr('Usage: agent-bind-cli.js <account-alias> (native task thread ID on stdin)');
    return 1;
  }
  try {
    const nativeThreadId = await readThread(stdin);
    stdout(JSON.stringify(await bind(home, args[0], nativeThreadId, open)));
    return 0;
  } catch {
    stderr('Task binding failed. Check service lock, account verification, and the selected task.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runAgentBindCli(process.argv.slice(2));
}
