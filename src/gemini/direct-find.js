import { toolLimitReached } from './direct/limits.js';
import { verifyEvidence } from './features/analyze.js';
import { processedInputs, verifyBundle } from './attachments.js';

export const search = 'gemini.search';
export const analyze = 'gemini.analyze';

// The worker switches on Gemini's own search tool (direct/ask.py). Language and filters have no
// switch, so they are asked for in the message; the request to search there is only a supplement.
// One reply has a limited number of tool calls. Strict filters alone can make Gemini spend them all
// on searching and then answer nothing (seen 2026-12-22), so filters come with a stop rule.
export function searchPrompt(query, { language, domains, dateFrom, dateTo, maxSources } = {}) {
  const range = [dateFrom && '不早于 ' + dateFrom, dateTo && '不晚于 ' + dateTo].filter(Boolean).join('、');
  return '请先用 Google 搜索联网查询最新信息，再回答下面的问题，并注明来源。'
    + (language ? '回答使用语言：' + language + '。' : '')
    + (domains?.length ? '只引用这些网站（含子域名）的内容：' + domains.join('、') + '。这些网站上没有答案就直说。' : '')
    + (range ? '只采用发布日期' + range + '的内容。' : '')
    + (maxSources ? '最多引用 ' + maxSources + ' 个来源。' : '')
    + (domains?.length || range || maxSources ? '搜索一两次就够，直接根据搜到的内容作答，不要为了满足这些条件反复搜索或逐个打开网页。' : '') + '\n\n'
    + query.replace(/\r\n/g, '\n');
}

// Gemini may run its own code tool and leave the source and output in the reply.
function withoutToolBlocks(text) {
  return text.replace(/```[\w-]*\?code_(?:reference|stdout)[^\n]*\n[\s\S]*?```\s*/g, '').trim();
}

// The reply itself saying that it could not search. Checked only on replies without any citation,
// and only at their start: an ordinary answer may discuss the same words.
const searchRefusals = [
  /(?:我|目前|当前|暂时|抱歉|很遗憾)[^。！？\n]{0,12}(?:无法|不能|未能|没能)[^。！？\n]{0,12}(?:搜索工具|搜索功能|联网|上网|Google ?搜索|实时搜索|网络搜索)/i,
  /(?:搜索|检索|联网|工具调用)(?:工具|功能|次数|额度)[^。！？\n]{0,10}(?:不可用|用尽|用完|耗尽|上限|限额)/,
  /工具调用[^。！？\n]{0,10}(?:用尽|用完|耗尽|上限|限额)/,
  /\b(?:I|I['’]m|I am)\b[^.\n]{0,20}(?:unable to|can(?:not|['’]t)|could(?: not|n['’]t))[^.\n]{0,30}(?:search tool|search the web|browse|access the (?:web|internet))/i,
  /(?:search|browsing) tools? (?:is|are|was|were) [^.\n]{0,20}(?:unavailable|not available|exhausted)/i,
  /you(?:['’]ve| have) (?:reached|hit) [^.\n]{0,40}limit/i,
];

// Why a finished search reply must not count as an answer, or undefined when it may.
// Pages in the reply prove that searching worked, so running out of calls is then that one
// reply's own budget: the account stays usable. Only a refusal without any page is a daily limit.
export function searchFailure(answer, { sources, citations }) {
  if (citations?.length) return undefined;
  const start = (withoutToolBlocks(answer.text) || answer.text).slice(0, 300);
  const refused = searchRefusals.some(pattern => pattern.test(start));
  if (sources?.length) return refused ? 'SEARCH_UNANSWERED' : undefined;
  return refused && toolLimitReached(start) ? 'TOOL_LIMIT' : 'SEARCH_UNANSWERED';
}

function webUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href;
  } catch { return false; }
}

// Same fields as the browser search adapter. An answer that lists
// visited pages but ties none to its text is still returned, marked as unverifiable.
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
  return { text, model: answer.model, ...chosen(answer), externalConversationId: answer.externalConversationId,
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
  return analysed(answer, expectedTurnId,
    json => verifyEvidence(json, material, inputRef),
    checked => [{ inputRef, status: 'processed',
      evidenceStatus: !checked ? 'none' : material.kind === 'text' ? 'verified' : 'modelReported' }]);
}

// Several files, or one of the wider types: see attachments.js.
export function bundleResult(answer, materials, inputRefs, expectedTurnId) {
  return analysed(answer, expectedTurnId,
    json => verifyBundle(json, materials, inputRefs),
    checked => processedInputs(materials, inputRefs, checked?.evidence ?? []));
}

// The requested models travel beside `model`, which stays what the task asked for.
const chosen = ({ requestedModel, actualModel }) => ({
  ...(requestedModel !== undefined && { requestedModel }),
  ...(actualModel !== undefined && { actualModel }),
});

function analysed(answer, expectedTurnId, verify, processed) {
  const plain = withoutToolBlocks(answer.text) || answer.text;
  // The requested object may be fenced, with prose around it: take the last such block.
  const fenced = [...plain.matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)].filter(block => /^(?:json)?\s*$/i.test(block[1]));
  const json = (fenced.at(-1)?.[2] ?? plain).trim();
  let checked;
  try { checked = verify(json); } catch { /* Keep the answer. */ }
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
    parentTurnId: expectedTurnId ?? null, model: answer.model, ...chosen(answer),
    text,
    data: { answer: checked ? checked.answer : fallback },
    evidence: checked ? checked.evidence : [],
    ...(!checked && { evidenceUnavailable: true }),
    processedInputs: processed(checked),
  };
}
