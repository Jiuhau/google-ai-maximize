import { BrowserError } from '../browser/session.js';
import { runFind, validate } from './find-flow.js';

export const operations = ['search'];

export function checkGrounding(reply) {
  const sources = [];
  const byUrl = new Map();
  const validUrl = value => {
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
          /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) &&
          !/\.(?:local|localhost|internal|test|invalid)$/i.test(url.hostname)) return url.href;
    } catch {}
  };
  for (const item of reply.sources ?? []) {
    const url = validUrl(item.url);
    if (!url || typeof item.title !== 'string' || !item.title.trim()) continue;
    if (!byUrl.has(url)) {
      const sourceId = 'source-' + (sources.length + 1);
      byUrl.set(url, sourceId);
      sources.push({ sourceId, url, title: item.title.trim() });
    }
  }
  const citations = [];
  for (const citation of reply.citations ?? []) {
    const sourceId = byUrl.get(validUrl(citation.url));
    if (!sourceId || typeof citation.answerSpan !== 'string' || !citation.answerSpan.trim() ||
        !reply.text.includes(citation.answerSpan)) throw new BrowserError('Native citation cannot be matched to answer and source.');
    citations.push({ sourceId, answerSpan: citation.answerSpan });
  }
  if (!citations.length || !sources.length || sources.some(s => !citations.some(c => c.sourceId === s.sourceId))) {
    throw new BrowserError('No verifiable native grounding and citations.');
  }
  return { sources, citations };
}

export async function execute(ctx) {
  validate(ctx, 'gemini.search', operations);
  const { input } = ctx;
  if (input.dateFrom !== undefined || input.dateTo !== undefined || input.domains !== undefined ||
      input.maxSources !== undefined) throw new BrowserError('Native source/date/count filters are unsupported.', 400);
  const result = await runFind(ctx, input.query.replace(/\r\n/g, '\n'), { search: true });
  return { text: result.text, model: result.model, externalConversationId: result.externalConversationId,
    ...checkGrounding(result) };
}
