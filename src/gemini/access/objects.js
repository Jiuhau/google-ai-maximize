import { randomUUID } from 'node:crypto';
import { failure } from './conversations.js';
import { nativeResult, validateEnvelope } from './native.js';

export const keys = {
  'gemini.research': 'researchId', 'gemini.canvas': 'canvasId', 'gemini.slides': 'presentationId',
  'gemini.learning': 'learningId', 'gemini.agent': 'agentId', 'gemini.schedule': 'scheduleId',
  'gemini.music': 'musicId', 'gemini.video': 'videoId',
  'gemini.podcast': 'podcastId', 'gemini.image': 'imageId',
};
// Only direct accounts give images, music and video a remote identity that can be read back.
// Elsewhere an image is an object only while it is being fetched again with `get`.
const anonymous = (account, name, row, input) => ['gemini.image', 'gemini.music', 'gemini.video'].includes(name)
  && (row.externalId === undefined
    || (name === 'gemini.image' && account.transport !== 'gemini-webapi' && input.operation !== 'get'));
const valid = value => typeof value === 'string' && value.trim() && !/[\p{Cc}]/u.test(value);
const missing = () => failure(404, 'Gemini object unavailable');
const conflict = () => failure(409, 'Gemini object version or state changed');

export function objects(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS objects (
      id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES owners(accountId),
      tool TEXT NOT NULL, externalId TEXT NOT NULL, metadata TEXT NOT NULL, UNIQUE(accountId,tool,externalId)
    );
    CREATE TABLE IF NOT EXISTS revisions (
      objectId TEXT REFERENCES objects(id), version TEXT, parent TEXT, state TEXT, PRIMARY KEY(objectId,version)
    );
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES owners(accountId),
      digest TEXT NOT NULL, version TEXT NOT NULL, parent TEXT REFERENCES files(id), externalId TEXT
    );
    CREATE INDEX IF NOT EXISTS file_owner ON files(accountId,digest);
    CREATE TABLE IF NOT EXISTS cursors (
      id TEXT PRIMARY KEY, accountId TEXT NOT NULL REFERENCES owners(accountId), scope TEXT NOT NULL, token TEXT NOT NULL
    );
  `);

  function scope(name, input) {
    return JSON.stringify([name, input.operation, input[keys[name]], input.kind, input.state, input.from, input.to]);
  }

  function lookup(name, input, accountId) {
    const id = input[keys[name]];
    const row = id && db.prepare('SELECT * FROM objects WHERE id=? AND tool=?').get(id, name);
    if (id && (!row || (accountId !== undefined && row.accountId !== accountId))) throw missing();
    const prior = row && { ...row, ...JSON.parse(row.metadata) };
    if (input.cursor) {
      const cursor = db.prepare('SELECT * FROM cursors WHERE id=? AND accountId=? AND scope=?')
        .get(input.cursor, prior?.accountId ?? accountId, scope(name, input));
      if (!cursor) throw missing();
      return { ...prior, accountId: cursor.accountId, cursor: cursor.token };
    }
    if (!prior) return;
    if (input.expectedVersionId && input.expectedVersionId !== prior.versionId) throw conflict();
    if (input.versionId) {
      const revision = db.prepare('SELECT * FROM revisions WHERE objectId=? AND version=?').get(id, input.versionId);
      if (!revision || (name === 'gemini.research' && input.operation === 'export' && revision.state !== 'completed')) throw missing();
      prior.requested = revision;
    }
    if (input.planId && (input.planId !== prior.planId || prior.state !== 'awaitingConfirmation')) throw conflict();
    if (input.actionId && (input.actionId !== prior.actionId || prior.state !== 'waitingForConfirmation')) throw conflict();
    if (input.inputRequestId && (input.inputRequestId !== prior.inputRequestId || prior.state !== 'waitingForInput')) throw conflict();
    if (input.slideIds?.some(slide => !prior.slideIds?.includes(slide))) throw missing();
    if (name === 'gemini.schedule') {
      if (prior.detailPath && !['get', 'history'].includes(input.operation)) throw conflict();
      if (prior.state === 'deleted' && !['get', 'history'].includes(input.operation)) throw conflict();
      if ((input.operation === 'pause' && prior.state !== 'active')
          || (input.operation === 'resume' && prior.state !== 'paused')) throw conflict();
      if (prior.kind === 'chat' && (input.changes?.allowedDomains || input.changes?.constraints)) {
        throw failure(400, 'Unsupported schedule change');
      }
    }
    return prior;
  }

  function source(accountId, input, digests) {
    const ref = input.operation === 'edit' ? input.imageRef ?? input.videoRef
      : input.mode === 'edit' ? input.sourceRef : undefined;
    if (!ref) return;
    const matches = db.prepare('SELECT * FROM files WHERE accountId=? AND digest=?').all(accountId, digests.get(ref));
    if (!matches.length && !input.expectedVersionId) return;
    const rows = matches.filter(row => row.version === input.expectedVersionId);
    if (rows.length !== 1 || db.prepare('SELECT 1 FROM files WHERE accountId=? AND parent=?').get(accountId, rows[0].id)) {
      throw conflict();
    }
    return rows[0];
  }

  function record(account, name, input, previous, result, data, taskId) {
    const key = keys[name];
    const { operation } = input;
    const { externalId, externalConversationId } = result;
    if (!valid(externalId) || (previous && previous.externalId !== externalId)
        || (externalConversationId != null && !valid(externalConversationId))
        || (previous?.externalConversationId && externalConversationId && previous.externalConversationId !== externalConversationId)
        || (data.kind && (previous?.kind ?? input.kind) && (previous?.kind ?? input.kind) !== data.kind)
        || (result[key] && result[key] !== previous?.id)) throw conflict();
    const id = previous?.id ?? randomUUID();
    const linked = { [key]: id, externalId, externalConversationId: externalConversationId ?? previous?.externalConversationId ?? null };
    if (operation === 'history') return linked;
    if (operation === 'versions') {
      for (const row of result.versions) {
        if (!valid(row.versionId) || (row.parentVersionId != null && !valid(row.parentVersionId))
            || (row.accountId !== undefined && row.accountId !== account.id)
            || (row.externalId !== undefined && row.externalId !== externalId)) throw conflict();
        db.prepare('INSERT OR IGNORE INTO revisions VALUES (?,?,?,NULL)').run(id, row.versionId, row.parentVersionId ?? null);
      }
      return linked;
    }
    const versionId = data.pendingAction?.versionId ?? result.versionId;
    if (input.versionId && versionId !== input.versionId) throw conflict();
    if (['export', 'get'].includes(operation) && input.versionId) {
      return { ...linked, versionId, parentVersionId: previous.requested.parent };
    }
    const revisionRequired = (['gemini.canvas', 'gemini.slides', 'gemini.schedule'].includes(name) && !data.detailPath)
      || (name === 'gemini.research' && ['plan', 'revisePlan'].includes(operation));
    if ((revisionRequired || versionId != null) && !valid(versionId)) throw conflict();
    const changed = versionId && previous?.versionId !== versionId;
    if (!changed && ['update', 'revisePlan', 'pause', 'resume', 'delete'].includes(operation)) throw conflict();
    const parentVersionId = (changed ? previous?.versionId : previous?.parentVersionId) ?? null;
    if (result.parentVersionId !== undefined && result.parentVersionId !== parentVersionId) throw conflict();
    const meta = {
      externalConversationId: linked.externalConversationId,
      detailPath: data.detailPath, kind: data.kind ?? previous?.kind,
      versionId: data.detailPath ? null : versionId ?? previous?.versionId,
      parentVersionId, state: data.researchState ?? data.agentState ?? data.state,
      slideIds: data.slides?.map(slide => slide.slideId),
      actionId: data.pendingAction?.actionId, inputRequestId: data.inputRequest?.inputRequestId,
      refs: [...new Set([...previous?.refs ?? [], ...input.inputRefs ?? []])],
      taskId: taskId ?? previous?.taskId,
    };
    if (name === 'gemini.research') {
      meta.externalPlanId = result.externalPlanId ?? result.planId ?? previous?.externalPlanId;
      if (meta.externalPlanId) {
        if (!valid(meta.externalPlanId)) throw conflict();
        meta.planId = meta.externalPlanId === previous?.externalPlanId ? previous.planId : randomUUID();
        linked.planId = meta.planId;
      }
    }
    if (previous) {
      const updated = db.prepare('UPDATE objects SET metadata=? WHERE id=? AND accountId=? AND metadata=?')
        .run(JSON.stringify(meta), id, account.id, previous.metadata);
      if (updated.changes !== 1) throw conflict();
    } else {
      db.prepare('INSERT INTO objects VALUES (?,?,?,?,?)').run(id, account.id, name, externalId, JSON.stringify(meta));
    }
    // Resuming a scheduled task returns it to an earlier content version; every other object only moves on.
    const revision = name === 'gemini.schedule' ? 'INSERT OR IGNORE' : 'INSERT';
    if (changed) db.prepare(revision + ' INTO revisions VALUES (?,?,?,?)').run(id, versionId, parentVersionId, meta.state ?? null);
    if (versionId) Object.assign(linked, { versionId, parentVersionId });
    return linked;
  }

  function finish({ account, name, input, previous, result, outputs, refs, origin, taskId }) {
    if (result.artifacts?.some(item => item.accountId !== undefined && item.accountId !== account.id)) throw conflict();
    const artifacts = outputs.collect(result.artifacts, origin?.version ?? null, (file, digest) => {
      if (['gemini.image', 'gemini.video'].includes(name) && result.artifacts.length === 1) {
        file.externalId ??= result.externalId ?? null;
        if (result.versionId !== undefined) file.versionId = result.versionId;
      }
      if (!valid(file.versionId) || (file.externalId !== null && !valid(file.externalId))) throw conflict();
      db.prepare('INSERT INTO files VALUES (?,?,?,?,?,?)')
        .run(file.artifactId, account.id, digest, file.versionId, origin?.id ?? null, file.externalId);
    });
    function one(row, prior) {
      validateEnvelope(account, input, undefined, row);
      const data = nativeResult(name, input, row, artifacts, refs);
      // Only research-based (direct) podcasts are objects that can be read back.
      if (keys[name] && !anonymous(account, name, row, input) && (name !== 'gemini.podcast' || row.sourceResearch === true)) {
        Object.assign(data, record(account, name, input, prior, row, data, taskId));
      }
      return data;
    }
    let output;
    if (input.operation === 'list') {
      const rows = result.schedules;
      if (!Array.isArray(rows) || (input.limit && rows.length > input.limit)
          || new Set(rows.map(row => row.externalId)).size !== rows.length) throw conflict();
      output = { schedules: rows.map(row => {
        if ((input.state && input.state !== row.state) || (input.kind && input.kind !== row.kind)) throw conflict();
        const prior = db.prepare('SELECT id FROM objects WHERE accountId=? AND tool=? AND externalId=?')
          .get(account.id, name, row.externalId);
        return one(row, prior && lookup(name, { scheduleId: prior.id, operation: 'get' }, account.id));
      }) };
      if (result.complete === false) {
        output.complete = false;
        output.coverage = result.coverage === 'visibleSections' ? 'visibleSections' : 'unknown';
      }
    } else output = one(result, previous);
    if (result.nextCursor != null) {
      if (!valid(result.nextCursor)) throw conflict();
      output.nextCursor = randomUUID();
      db.prepare('INSERT INTO cursors VALUES (?,?,?,?)').run(output.nextCursor, account.id, scope(name, input), result.nextCursor);
    }
    if (artifacts.length || result.artifacts) output.artifacts = artifacts;
    return output;
  }

  // A finished generation whose files never arrived: keep just enough for `get` to fetch them.
  function reserve(account, name, conversation, refs, taskId) {
    const row = db.prepare('SELECT id FROM objects WHERE accountId=? AND tool=? AND externalId=?')
      .get(account.id, name, conversation);
    if (row) return row.id;
    const id = randomUUID();
    db.prepare('INSERT INTO objects VALUES (?,?,?,?,?)').run(id, account.id, name, conversation,
      JSON.stringify({ externalConversationId: conversation, refs, taskId, undelivered: true }));
    return id;
  }

  // The research an unresolved submission belongs to, if its conversation is known.
  function submitted(accountId, name, taskId) {
    const row = db.prepare("SELECT id FROM objects WHERE accountId=? AND tool=? AND json_extract(metadata,'$.taskId')=?")
      .get(accountId, name, taskId);
    return row && lookup(name, { [keys[name]]: row.id }, accountId);
  }

  return { lookup, source, finish, submitted, reserve };
}
