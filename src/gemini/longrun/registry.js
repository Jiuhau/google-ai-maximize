// Direct features whose result outlives the request. Twin of direct/longrun/.
// Imported by account checks, so it must stay free of imports from the access layer.
export const longrunOperations = Object.freeze({
  'gemini.podcast': Object.freeze(['generate', 'get']),
  'gemini.schedule': Object.freeze(['create', 'list', 'get', 'update', 'pause', 'resume', 'delete']),
  'gemini.agent': Object.freeze(['start', 'status', 'get']),
});

// Results still running when the request returns, followed by `get` until they leave `active`.
export const longrunFollows = Object.freeze({
  'gemini.podcast': { operation: 'generate', key: 'podcastId', field: 'podcastState', active: 'generating',
    waitMs: 15 * 60_000,
    pending: '超过 15 分钟仍未生成，通常已经失败，可稍后用 get 回读确认。' },
  'gemini.agent': { operation: 'start', key: 'agentId', field: 'agentState', active: 'running',
    waitMs: 30 * 60_000, pending: '任务还在进行。', reads: 'get 或 status' },
});

// Public operations that submit nothing, so an empty quota must not hide them.
export const longrunReads = Object.freeze({
  'gemini.podcast': Object.freeze(['get']),
  'gemini.schedule': Object.freeze(['list', 'get']),
  'gemini.agent': Object.freeze(['status', 'get']),
});
