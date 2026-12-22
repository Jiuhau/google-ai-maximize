import { verifyEvidence } from './features/analyze.js';

export const search = 'gemini.search';
export const analyze = 'gemini.analyze';

// The SDK has no search or language switch, so ask for both in the message itself.
export function searchPrompt(query, language) {
  return '请先用 Google 搜索联网查询最新信息，再回答下面的问题，并注明来源。'
    + (language ? '回答使用语言：' + language + '。' : '') + '\n\n'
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
export function searchResult(answer, value) {
  const text = withoutToolBlocks(answer.text) || answer.text;
  const sources = (Array.isArray(value.sources) ? value.sources : []).flatMap(item => {
    const url = webUrl(item?.url);
    return url && typeof item.sourceId === 'string' && typeof item.title === 'string' && item.title.trim()
      ? [{ sourceId: item.sourceId, url, title: item.title.trim() }] : [];
  });
  const citations = (Array.isArray(value.citations) ? value.citations : []).flatMap(item =>
    sources.some(source => source.sourceId === item?.sourceId) && typeof item.answerSpan === 'string'
      && item.answerSpan.trim() && text.includes(item.answerSpan)
      ? [{ sourceId: item.sourceId, answerSpan: item.answerSpan }] : []);
  return { text, model: answer.model, externalConversationId: answer.externalConversationId,
    turnId: answer.turnId, sources, citations,
    ...((!sources.length || !citations.length) && { groundingUnavailable: true }) };
}

export function analysisPrompt(prompt, { kind }, language) {
  const locator = {
    text: 'line (1-based integer) and quote (exact entire original line)',
    pdf: 'page (1-based integer) and quote (original words on that page)',
    png: 'region ([x,y,width,height] in original image pixels) and quote (visible content description)',
  }[kind];
  return prompt.replace(/\r\n/g, '\n')
    + '\n\nUse the attached original file. Return only a JSON object with answer (string) and evidence (array of objects with '
    + locator + '). Include evidence for each key claim; if unable to read the file, leave evidence empty.'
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
