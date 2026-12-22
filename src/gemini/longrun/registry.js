// Direct features whose result outlives the request. Twin of direct/longrun/.
// Imported by account checks, so it must stay free of imports from the access layer.
// gemini.podcast is written but not registered: no live audio overview ever finished (2026-12-22),
// so the download was never proven. See docs/direct-tasks.md.
export const longrunOperations = Object.freeze({
  'gemini.schedule': Object.freeze(['create', 'list', 'get', 'update', 'pause', 'resume', 'delete']),
  'gemini.agent': Object.freeze(['start', 'status', 'get']),
});

// Public operations that submit nothing, so an empty quota must not hide them.
export const longrunReads = Object.freeze({
  'gemini.schedule': Object.freeze(['list', 'get']),
  'gemini.agent': Object.freeze(['status', 'get']),
});
