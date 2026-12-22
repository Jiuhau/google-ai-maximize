// Direct features whose result outlives the request. Twin of direct/longrun/.
// Imported by account checks, so it must stay free of imports from the access layer.
// gemini.podcast is written but not registered: no live audio overview ever finished (2026-12-22),
// so the download was never proven. See docs/direct-tasks.md.
export const longrunOperations = Object.freeze({
  'gemini.schedule': Object.freeze(['create', 'list', 'get', 'update', 'pause', 'resume', 'delete']),
  'gemini.agent': Object.freeze(['start', 'status', 'get']),
});

// Results still running when the request returns, followed by `get` until they leave `active`.
export const longrunFollows = Object.freeze({
  'gemini.podcast': { operation: 'generate', key: 'podcastId', field: 'podcastState', active: 'generating',
    waitMs: 40 * 60_000, pending: '音频概览仍在生成。' },
  'gemini.agent': { operation: 'start', key: 'agentId', field: 'agentState', active: 'running',
    waitMs: 30 * 60_000, pending: '任务仍在进行。' },
});

// Public operations that submit nothing, so an empty quota must not hide them.
export const longrunReads = Object.freeze({
  'gemini.schedule': Object.freeze(['list', 'get']),
  'gemini.agent': Object.freeze(['status', 'get']),
});
