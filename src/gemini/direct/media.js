// Shared Node side of direct features: guards, one send, free read-back, files.
// The worker writes artifacts into a per-call staging directory; only their names,
// sizes and digests come back over the reply line.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chatId } from '../browser/session.js';
import { createReceipt } from '../browser/receipt.js';
import { directIdentity } from '../access/accounts.js';
import { maxMediaBytes } from '../features/media-bytes.js';
import { failureCode, quoted } from './limits.js';

const maxFile = 20 * 1024 * 1024;
const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const inputTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
// How a finished reply without a usable file is reported.
const missing = reply => reply.state === 'incomplete' ? 'INCOMPLETE_DELIVERABLE'
  : failureCode(reply.notice);
const renderStates = ['generating', 'completed', 'failed', 'unknown', 'downloadFailed'];

// The per-call directory a worker writes into, removed once the files are collected.
export async function withStage(home, work) {
  // Resolved on use: probe-only providers are created without a data directory.
  const stage = join(resolve(home), 'direct', 'staging', randomUUID());
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  try { return await work(stage); }
  finally { rmSync(stage, { recursive: true, force: true }); }
}

// A file the worker named, or undefined when it does not match the reported size and digest.
export function stagedBytes(stage, { name, sizeBytes, sha256 }, limit) {
  let bytes;
  try {
    if (!fileName.test(name) || statSync(join(stage, name)).size > limit) return;
    bytes = readFileSync(join(stage, name));
  } catch { return; }
  if (bytes.length === sizeBytes && createHash('sha256').update(bytes).digest('hex') === sha256) return bytes;
}

export function createMedia(home, { run, probe, authorize, begin, DirectError, running, uncertain,
  settleDelayMs = 10000, settleAttempts = 6 }) {
  const text = value => typeof value === 'string' && value.trim().length > 0;

  // A finished turn without a usable file: the reason, with what Gemini said.
  function undelivered(reply, state) {
    const error = new DirectError(missing(reply), state);
    const said = quoted(reply.notice);
    if (said) error.reply = said;
    return error;
  }

  // Generated, but the files did not reach this machine. Carries what a later read needs.
  function undownloaded(reply, state) {
    const error = new DirectError('DOWNLOAD_FAILED', state);
    error.conversation = reply.externalConversationId;
    error.detail = quoted(reply.notice);
    return error;
  }

  function collect(reply, stage, state, limit) {
    if (!Array.isArray(reply.files) || !reply.files.length || reply.files.length > 24) {
      throw new DirectError('INVALID_RESPONSE', state);
    }
    return reply.files.map(file => {
      const bytes = stagedBytes(stage, file, limit);
      if (!bytes) throw new DirectError('INVALID_RESPONSE', state);
      return { name: file.name, bytes };
    });
  }

  // `state` is what an unusable reply means for the account: 'completed' once the
  // generation is over, 'notStarted' for a free read.
  function build(feature, input, reply, stage, writeArtifact, state) {
    const invalid = (code = 'INVALID_RESPONSE') => new DirectError(code, state);
    if (!chatId(reply.externalConversationId) || !chatId(reply.turnId)) throw invalid();
    // Rendered audio and video outgrow the ordinary file limit.
    const files = collect(reply, stage, state, feature.deferred ? maxMediaBytes : maxFile);
    function write(filename, bytes, mimeType) {
      const path = writeArtifact(filename, bytes);
      return { path, filename, mimeType, sizeBytes: bytes.length };
    }
    return feature.result({ input, reply, files, write, invalid });
  }

  // A deferred feature reports how far rendering got, with a file only once it is done.
  function rendered(feature, input, reply, stage, writeArtifact, state, mediaState = reply.state) {
    const id = reply.externalConversationId;
    if (!chatId(id) || !renderStates.includes(mediaState) || (reply.turnId !== undefined && !chatId(reply.turnId))) {
      throw new DirectError('INVALID_RESPONSE', state);
    }
    return { externalId: id, externalConversationId: id, mediaState,
      ...(reply.turnId && { turnId: reply.turnId }),
      ...(typeof reply.notice === 'string' && reply.notice.trim() && { notice: reply.notice.slice(0, 600) }),
      ...(mediaState === 'completed' && build(feature, input, reply, stage, writeArtifact, state)) };
  }

  // The files of a turn known to be over.
  function finished(feature, input, reply, stage, writeArtifact) {
    try {
      return build(feature, input, reply, stage, writeArtifact, 'completed');
    } catch (error) {
      // What Gemini answered stays as judged; a file that could not be checked or saved can be fetched again.
      if (error instanceof DirectError && error.code !== 'INVALID_RESPONSE') throw error;
      throw undownloaded(reply, 'completed');
    }
  }

  // The same request again, only to recognise it and to read its reply. `parse` turns the worker's
  // reply into this feature's result.
  function recall(feature, input, writeArtifact) {
    const fields = feature.fields(input);
    if (!fields || !text(input.prompt)) return;
    const request = { operation: input.operation, requestId: input.requestId, prompt: input.prompt,
      model: input.model ?? 'Auto', ...fields };
    return { action: feature.action, request, parse(reply, stage) {
      if (feature.deferred) return rendered(feature, input, reply, stage, writeArtifact, 'completed');
      if (reply.state === 'downloadFailed') throw undownloaded(reply, 'completed');
      if (reply.state !== 'done') throw undelivered(reply, 'completed');
      return finished(feature, input, reply, stage, writeArtifact);
    } };
  }

  async function execute(account, feature, input,
    { signal, taskId, beforeSend, writeArtifact, readAsset, opened, exclusive, shared } = {}) {
    const id = account.id;
    const op = input?.operation;
    const reading = feature.reads.includes(op);
    if (!directIdentity.safeParse(account.identity).success || account.enabled !== true
        || !(reading || feature.operations.includes(op)) || !account.verified?.[feature.name]?.includes(op)
        || (input.accountId !== undefined && input.accountId !== id) || Object.hasOwn(input, 'confirmed')
        || typeof writeArtifact !== 'function') {
      throw new DirectError('INVALID_REQUEST');
    }
    const envelope = { action: feature.action, accountId: id, expectedIdentity: account.identity };
    const read = (stage, externalConversationId, versionId) => run({ ...envelope, stagingDir: stage,
      ...(reading && shared && { shared }),
      input: { operation: 'read', externalConversationId, ...(versionId && { versionId }) } }, signal);

    if (reading) {
      if (!chatId(input.externalConversationId)) throw new DirectError('INVALID_REQUEST');
      if (running.has(id) && !shared) throw new DirectError('ACCOUNT_BUSY');
      return withStage(home, async stage => {
        const reply = await read(stage, input.externalConversationId, input.versionId);
        // Reading a rendered result settles nothing, so a lost submission stays blocked.
        if (feature.deferred) return rendered(feature, input, reply, stage, writeArtifact, 'notStarted');
        if (reply.state === 'pending') throw new DirectError('WORKER_TIMEOUT');
        if (reply.state === 'downloadFailed') throw undownloaded(reply, 'notStarted');
        if (reply.state !== 'done') throw undelivered(reply, 'notStarted');
        if (!shared) uncertain.delete(id);
        return build(feature, input, reply, stage, writeArtifact, 'notStarted');
      });
    }

    const model = input.model ?? 'Auto';
    const refs = feature.refs?.(input) ?? [];
    const extra = feature.fields(input);
    if (!extra || !text(input.prompt) || !text(input.requestId) || !text(taskId) || !text(model)
        || input.externalConversationId !== undefined || refs.length > (feature.maxRefs ?? 4) || !refs.every(text)
        || (refs.length && typeof readAsset !== 'function') || typeof beforeSend !== 'function') {
      throw new DirectError('INVALID_REQUEST');
    }
    const turn = begin(id, { opened, exclusive });
    try {
      const report = await probe(account, { signal });
      authorize(report, model, op, feature.name);
      return await withStage(home, async stage => {
        const names = [];
        let total = 0;
        for (const [index, ref] of refs.entries()) {
          const asset = await readAsset(ref);
          const extension = inputTypes[asset?.mimeType];
          if (!extension || !Buffer.isBuffer(asset.bytes) || !asset.bytes.length || asset.bytes.length > maxFile) {
            throw new DirectError('INVALID_REQUEST');
          }
          total += asset.bytes.length;
          if (total > (feature.maxRefBytes ?? Infinity)) throw new DirectError('INVALID_REQUEST');
          names.push(`input-${index + 1}.${extension}`);
          writeFileSync(join(stage, names.at(-1)), asset.bytes, { flag: 'wx', mode: 0o600 });
        }
        const receipt = createReceipt(home, taskId);
        let reply = await run({ ...envelope, taskId, stagingDir: stage, input: { operation: op,
          requestId: input.requestId, prompt: input.prompt, model, ...extra,
          ...(names.length && { files: names }) } }, signal, () => {
          authorize(report, model, op, feature.name);
          const allowed = beforeSend();
          if (allowed?.then) Promise.resolve(allowed).catch(() => {});
          if (allowed === false || allowed?.then) throw new DirectError('NOT_AUTHORIZED');
          try { receipt.begin(undefined, model); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
        }, turn.opens(conversation => receipt.bind(conversation)));
        const conversation = reply.externalConversationId;
        if (!chatId(conversation)) throw new DirectError('INVALID_RESPONSE', 'unknown');
        try { receipt.bind(conversation); } catch { throw new DirectError('DUPLICATE_SUBMISSION', 'unknown'); }
        if (feature.deferred) {
          if (reply.state !== 'submitted') throw new DirectError('INVALID_RESPONSE', 'unknown');
          return rendered(feature, input, reply, stage, writeArtifact, 'unknown', 'generating');
        }
        // An interrupted reply is settled by reading the conversation, never by resending.
        // A finished reply without a whole file gets one more free look (a download may have
        // failed, or the stream may have carried less than the stored conversation).
        // A usage-limit refusal is final, so it needs no second look. A failed download gets two.
        const attempts = reply.state === 'pending' ? settleAttempts
          : reply.state === 'downloadFailed' ? 2 : ['failed', 'incomplete'].includes(reply.state) && missing(reply) !== 'TOOL_LIMIT' ? 1 : 0;
        for (let attempt = 0; attempt < attempts; attempt++) {
          let latest;
          try {
            await delay(attempt ? settleDelayMs : Math.min(settleDelayMs, 3000), null, { signal });
            latest = await turn.step(() => read(stage, conversation));
          } catch (error) {
            // Stopped while looking. Only an unfinished reply leaves the outcome open.
            if (!signal?.aborted) continue;
            if (reply.state === 'pending') throw new DirectError('WORKER_TIMEOUT', 'unknown');
            break;
          }
          const waiting = reply.state === 'pending';
          // Once a file is known to exist, a look that does not see it takes nothing back.
          const lost = reply.state === 'downloadFailed';
          if (lost ? latest.state === 'done' : latest.state !== 'pending') {
            // A second look that carries no words must not erase the ones already heard.
            reply = latest.state !== 'done' && !latest.notice ? { ...latest, notice: reply.notice } : latest;
          }
          if (lost ? reply.state === 'done' : !waiting || latest.state !== 'pending') break;
        }
        if (reply.state === 'pending') throw new DirectError('WORKER_TIMEOUT', 'unknown');
        if (reply.state === 'downloadFailed') throw undownloaded(reply, 'completed');
        if (reply.state !== 'done') throw undelivered(reply, 'completed');
        return finished(feature, input, reply, stage, writeArtifact);
      });
    } catch (error) {
      turn.failed(error);
      throw error;
    } finally {
      turn.end();
    }
  }

  return { execute, recall };
}
