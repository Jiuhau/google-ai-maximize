import { DatabaseSync } from 'node:sqlite';

export function interruptBatch(task) {
  if (task.tool !== 'notebook.sources' || task.input?.operation !== 'batch' || !Array.isArray(task.progress?.items)) return task;
  const items = task.progress.items.map(item => item?.status === 'running' ? { ...item, status: 'unknown' } : item);
  return { ...task, progress: { ...task.progress, items } };
}

export function createStore(filename, tools) {
  const db = new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE IF NOT EXISTS preferences (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      PRIMARY KEY (kind, id)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      requestId TEXT UNIQUE,
      createdAt TEXT NOT NULL,
      data TEXT NOT NULL
    );
  `);

  const poolIds = new Set(tools.map(tool => tool.pool));
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const readPreference = db.prepare('SELECT enabled FROM preferences WHERE kind = ? AND id = ?');
  const writePreference = db.prepare(`
    INSERT INTO preferences (kind, id, enabled) VALUES (?, ?, ?)
    ON CONFLICT (kind, id) DO UPDATE SET enabled = excluded.enabled
  `);
  const saveTask = db.prepare(`
    INSERT INTO tasks (id, requestId, createdAt, data) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      requestId = excluded.requestId, createdAt = excluded.createdAt, data = excluded.data
  `);
  const readTask = db.prepare('SELECT data FROM tasks WHERE id = ?');
  const readRequest = db.prepare('SELECT data FROM tasks WHERE requestId = ?');
  const listTasks = db.prepare('SELECT data FROM tasks ORDER BY createdAt DESC, rowid DESC');
  // Only receipts explicitly recorded by this version can be resumed.
  db.exec(`CREATE INDEX IF NOT EXISTS notebook_waiting ON tasks(id)
    WHERE json_extract(data, '$.notebookFetch.version') IS NOT NULL`);
  const waiting = db.prepare(`SELECT data FROM tasks
    WHERE json_extract(data, '$.notebookFetch.version') IS NOT NULL
      AND json_extract(data, '$.status') = 'interrupted'
      AND json_extract(data, '$.tool') = 'notebook.studio'`);
  const replace = db.prepare(`UPDATE tasks SET data = ? WHERE id = ?
    AND json_extract(data, '$.notebookFetch.version') = ?
    AND json_extract(data, '$.status') = 'interrupted'`);
  // Rewrite child states in the same atomic update that interrupts their parent.
  db.function('interrupt_batch', data => JSON.stringify(interruptBatch(JSON.parse(data))));
  const interruptTasks = db.prepare(`
    UPDATE tasks
    SET data = json_set(
      CASE WHEN json_extract(data, '$.accountId') IS NOT NULL
        THEN json_set(CASE WHEN json_extract(data, '$.tool') = 'notebook.sources'
            AND json_extract(data, '$.input.operation') = 'batch' THEN interrupt_batch(data)
            ELSE data END, '$.remoteState',
          CASE WHEN json_extract(data, '$.status') = 'queued' THEN 'notStarted'
            WHEN json_extract(data, '$.tool') = 'notebook.studio'
              AND json_type(data, '$.progress.ready') = 'true'
              AND length(json_extract(data, '$.progress.notebookId')) > 0
              AND length(json_extract(data, '$.progress.artifactId')) > 0 THEN 'completed'
            ELSE 'unknown' END)
        ELSE data END,
      '$.status', 'interrupted', '$.updatedAt', ?)
    WHERE json_extract(data, '$.status') IN ('queued', 'running')
  `);

  function isEnabled(kind, id) {
    return (readPreference.get(kind, id)?.enabled ?? Number(id !== 'gemini.podcast')) !== 0;
  }

  function isToolEnabled(tool) {
    return isEnabled('pool', tool.pool) && isEnabled('tool', tool.name);
  }

  function describe() {
    return {
      pools: Array.from(poolIds, id => ({ id, enabled: isEnabled('pool', id) })),
      tools: tools.map(tool => {
        const enabled = isEnabled('tool', tool.name);
        return {
          id: tool.name,
          pool: tool.pool,
          group: tool.group,
          enabled,
          effective: enabled && isEnabled('pool', tool.pool),
        };
      }),
    };
  }

  function setEnabled(kind, id, enabled) {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('enabled must be a boolean');
    }
    if (kind !== 'tool' && kind !== 'pool') {
      throw new Error(`Unknown preference kind: ${kind}`);
    }
    const ids = kind === 'tool' ? byName : poolIds;
    if (!ids.has(id)) {
      throw new Error(`Unknown ${kind}: ${id}`);
    }
    writePreference.run(kind, id, Number(enabled));
    return describe();
  }

  return {
    describe,
    setEnabled,
    getTool: name => byName.get(name),
    isToolEnabled,
    listTools() {
      return tools.filter(isToolEnabled);
    },
    save(task) {
      saveTask.run(task.id, task.requestId ?? null, task.createdAt, JSON.stringify(task));
    },
    get(id) {
      const row = readTask.get(id);
      return row ? JSON.parse(row.data) : undefined;
    },
    findRequest(requestId) {
      if (requestId === undefined || requestId === null) return undefined;
      const row = readRequest.get(requestId);
      return row ? JSON.parse(row.data) : undefined;
    },
    list() {
      return listTasks.all().map(row => JSON.parse(row.data));
    },
    notebookWaiting() {
      return waiting.all().map(row => JSON.parse(row.data));
    },
    replaceNotebook(id, version, task) {
      return replace.run(JSON.stringify(task), id, version).changes === 1;
    },
    interrupt() {
      interruptTasks.run(new Date().toISOString());
    },
    close() {
      db.close();
    },
  };
}
