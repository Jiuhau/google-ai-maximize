// Music and video: only what the request format can express. Everything else is refused
// before sending.
const common = ['accountId', 'requestId', 'operation', 'prompt', 'model'];

export function renderFields(input, extra = []) {
  const unknown = Object.keys(input).some(key => input[key] !== undefined && !common.includes(key) && !extra.includes(key));
  return unknown || input.prompt?.includes('\0') || Buffer.byteLength(input.prompt ?? '') > 8000 ? null : {};
}
