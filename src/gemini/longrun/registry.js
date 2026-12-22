// Direct features whose result outlives the request. Twin of direct/longrun/.
// Imported by account checks, so it must stay free of imports from the access layer.
export const longrunOperations = Object.freeze({
  'gemini.podcast': Object.freeze(['generate', 'get']),
  'gemini.schedule': Object.freeze(['create', 'list', 'get', 'update', 'pause', 'resume', 'delete']),
  'gemini.agent': Object.freeze(['start', 'status', 'get']),
});

// Public operations that submit nothing, so an empty quota must not hide them.
export const longrunReads = Object.freeze({
  'gemini.podcast': Object.freeze(['get']),
  'gemini.schedule': Object.freeze(['list', 'get']),
  'gemini.agent': Object.freeze(['status', 'get']),
});
