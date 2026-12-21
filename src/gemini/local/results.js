// Offline inspection of existing, sanitized YorkOrz/gemini-web2api responses.
// a65b1d1 internal/app/search.go (fragment removal + first URL wins), mcp.go,
// server.go and media.go. See YorkOrz.LICENSE. No generated content is proof
// of execution, account, citations, native IDs or media provenance.

function invalid() {
  throw new Error('Unrecognized local Gemini response.');
}

export function decodeYorkSearch(reply, requestId) {
  const content = reply?.result?.content;
  if (reply?.jsonrpc !== '2.0' || requestId == null || reply.id !== requestId || reply.error !== undefined
      || reply.result?.isError || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') invalid();
  const value = content[0].text;
  if (typeof value !== 'string' || value.length > 256 * 1024) invalid();
  const [text, sources, extra] = value.split('\n\n---\nSources:\n');
  if (!text.trim() || extra !== undefined) invalid();
  if (sources === undefined) return { text, sourceCandidates: [] };
  const lines = sources.trimEnd().split('\n');
  if (lines.length > 100) invalid();
  const seen = new Set();
  const sourceCandidates = [];
  for (const [index, line] of lines.entries()) {
    const match = /^(\d+)\. (.{1,512}) — (https:\/\/[^\s\\]{1,2048})$/u.exec(line);
    if (!match || match[1] !== String(index + 1)) invalid();
    const url = URL.parse(match[3].split('#:~:text=', 1)[0]);
    if (!url || url.username || url.password || !match[2].trim()) invalid();
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    sourceCandidates.push({ title: match[2], url: url.href });
  }
  return { text, sourceCandidates };
}

const formats = new Map([
  ['gemini-image', ['![image]', ['image/png', 'image/jpeg']]],
  ['gemini-music', ['[audio]', ['audio/mpeg']]],
  // The pinned appendArtifactMarkdown labels *all* non-images as audio.
  ['gemini-video', ['[audio]', ['video/mp4']]],
]);
const limit = 8 * 1024 * 1024;

function unpack(line, [label, types], budget) {
  const match = /^(!?\[\w+\])\(data:([a-z]+\/[a-z0-9]+);base64,([A-Za-z0-9+/]+={0,2})\)$/.exec(line);
  if (!match || match[1] !== label || !types.includes(match[2]) || Buffer.byteLength(match[3], 'base64') > budget) invalid();
  const bytes = Buffer.from(match[3], 'base64');
  if (bytes.length > budget || bytes.toString('base64') !== match[3]) invalid();
  return { declaredMimeType: match[2], bytes };
}

export function decodeYorkCompletion(reply, expectedModel) {
  const choice = reply?.choices?.[0];
  const message = choice?.message;
  if (reply?.object !== 'chat.completion' || reply.error !== undefined || reply.model !== expectedModel
      || typeof expectedModel !== 'string' || !/^gemini-[a-z0-9.-]+$/.test(expectedModel)
      || !Array.isArray(reply.choices) || reply.choices.length !== 1 || choice?.index !== 0
      || choice.finish_reason !== 'stop' || message?.role !== 'assistant' || message.tool_calls !== undefined
      || typeof message.content !== 'string' || message.content.length > 12 * 1024 * 1024 || !message.content.trim()) invalid();
  // The OpenAI completion id is random; never pass it to the conversation store.
  const format = formats.get(expectedModel);
  let text = message.content;
  const mediaCandidates = [];
  if (format) {
    let budget = limit;
    while (text) {
      const separator = text.lastIndexOf('\n\n');
      const line = separator < 0 ? text : text.slice(separator + 2);
      if (!line.startsWith(format[0] + '(')) break;
      if (mediaCandidates.length >= 8) invalid();
      const item = unpack(line, format, budget);
      budget -= item.bytes.length;
      mediaCandidates.unshift(item);
      text = separator < 0 ? '' : text.slice(0, separator);
    }
    if (!mediaCandidates.length) invalid();
  }
  if (text.length > 256 * 1024 || /data:[^,\s]*;base64,/i.test(text)) invalid();
  return { text, mediaCandidates };
}
