import { verifyEvidence } from './features/analyze.js';

export const search = 'gemini.search';
export const analyze = 'gemini.analyze';

// The SDK has no search, language or filter switch, so ask for all of them in the message itself.
export function searchPrompt(query, { language, domains, dateFrom, dateTo, maxSources } = {}) {
  const range = [dateFrom && '不早于 ' + dateFrom, dateTo && '不晚于 ' + dateTo].filter(Boolean).join('、');
  return '请先用 Google 搜索联网查询最新信息，再回答下面的问题，并注明来源。'
    + (language ? '回答使用语言：' + language + '。' : '')
    + (domains?.length ? '只采用并引用这些网站（含子域名）的内容：' + domains.join('、') + '。查不到就直说，不要改用其他网站。' : '')
    + (range ? '只采用发布日期' + range + '的内容。' : '')
    + (maxSources ? '最多引用 ' + maxSources + ' 个来源。' : '') + '\n\n'
    + query.replace(/\r\n/g, '\n');
}

// Gemini may run its own code tool and leave the source and output in the reply.
function withoutToolBlocks(text) {
  return text.replace(/```[\w-]*\?code_(?:reference|stdout)[^\n]*\n[\s\S]*?```\s*/g, '').trim();
}

function webUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href;
  } catch { return false; }
}

// Same fields as the browser search adapter. Google does not always publish sources, and a
// paid-for answer is still returned then, marked as unverifiable.
export function searchResult(answer, value, { domains, dateFrom, dateTo, maxSources } = {}) {
  const text = withoutToolBlocks(answer.text) || answer.text;
  const sources = (Array.isArray(value.sources) ? value.sources : []).flatMap(item => {
    const url = webUrl(item?.url);
    return url && typeof item.sourceId === 'string' && typeof item.title === 'string' && item.title.trim()
      ? [{ sourceId: item.sourceId, url, title: item.title.trim() }] : [];
  });
  let citations = (Array.isArray(value.citations) ? value.citations : []).flatMap(item =>
    sources.some(source => source.sourceId === item?.sourceId) && typeof item.answerSpan === 'string'
      && item.answerSpan.trim() && text.includes(item.answerSpan)
      ? [{ sourceId: item.sourceId, answerSpan: item.answerSpan }] : []);
  // A link stays in `sources` only when it can be shown to meet the filters. Direct sources
  // carry no publication date, so a date range can never be shown.
  const meets = ({ url }) => !dateFrom && !dateTo && (!domains?.length || domains.some(domain => {
    const host = new URL(url).hostname;
    return host === domain.toLowerCase() || host.endsWith('.' + domain.toLowerCase());
  }));
  let kept = sources.filter(meets);
  let unverifiedSources = sources.filter(source => !meets(source));
  const unmet = unverifiedSources.length > 0;
  if (maxSources) {
    // Cited links first.
    const cited = source => citations.some(item => item.sourceId === source.sourceId);
    kept = [...kept.filter(cited), ...kept.filter(source => !cited(source))].slice(0, maxSources);
    unverifiedSources = unverifiedSources.slice(0, maxSources - kept.length);
  }
  citations = citations.filter(item => kept.some(source => source.sourceId === item.sourceId));
  return { text, model: answer.model, externalConversationId: answer.externalConversationId,
    turnId: answer.turnId, sources: kept, citations,
    ...(unverifiedSources.length && { unverifiedSources }),
    ...((unmet || !kept.length || !citations.length) && { groundingUnavailable: true }) };
}

export function analysisPrompt(prompt, { kind }, language, outputFormat) {
  const locator = {
    text: 'line (1-based integer) and quote (exact entire original line)',
    pdf: 'page (1-based integer) and quote (original words on that page)',
    png: 'region ([x,y,width,height] in original image pixels) and quote (visible content description)',
  }[kind];
  return prompt.replace(/\r\n/g, '\n')
    + '\n\nUse the attached original file. Return only a JSON object with answer (string) and evidence (array of objects with '
    + locator + '). Include evidence for each key claim; if unable to read the file, leave evidence empty.'
    + (outputFormat === 'table' ? ' Format answer as a Markdown table inside that string.' : '')
    + (language ? ' Write answer in this language: ' + language + '. Never translate quotes copied from the file.' : '');
}

// Same fields as the browser analysis adapter. Evidence that cannot be located in the file
// is dropped and flagged, never presented as checked.
export function analysisResult(answer, material, inputRef, expectedTurnId) {
  const plain = withoutToolBlocks(answer.text) || answer.text;
  // The requested object may be fenced, with prose around it: take the last such block.
  const fenced = [...plain.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)].filter(block => /^(?:json)?\s*$/i.test(block[1]));
  const json = (fenced.at(-1)?.[2] ?? plain).trim();
  let checked;
  try { checked = verifyEvidence(json, material, inputRef); } catch { /* Keep the answer. */ }
  let fallback = plain;
  let text = checked ? json : plain;
  if (!checked) {
    try {
      const value = JSON.parse(json);
      if (typeof value?.answer === 'string' && value.answer.trim()) [fallback, text] = [value.answer, json];
    } catch { /* A plain text reply. */ }
  }
  return {
    externalConversationId: answer.externalConversationId, turnId: answer.turnId,
    parentTurnId: expectedTurnId ?? null, model: answer.model,
    text,
    data: { answer: checked ? checked.answer : fallback },
    evidence: checked ? checked.evidence : [],
    ...(!checked && { evidenceUnavailable: true }),
    processedInputs: [{ inputRef, status: 'processed',
      evidenceStatus: !checked ? 'none' : material.kind === 'text' ? 'verified' : 'modelReported' }],
  };
}
