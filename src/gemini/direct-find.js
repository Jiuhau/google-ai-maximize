import { verifyEvidence } from './features/analyze.js';

export const search = 'gemini.search';
export const analyze = 'gemini.analyze';

// The SDK has no search switch, so ask for it in the message itself.
export function searchPrompt(query) {
  return '请先用 Google 搜索联网查询最新信息，再回答下面的问题，并注明来源。\n\n'
    + query.replace(/\r\n/g, '\n');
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
  const sources = (Array.isArray(value.sources) ? value.sources : []).flatMap(item => {
    const url = webUrl(item?.url);
    return url && typeof item.sourceId === 'string' && typeof item.title === 'string' && item.title.trim()
      ? [{ sourceId: item.sourceId, url, title: item.title.trim() }] : [];
  });
  const citations = (Array.isArray(value.citations) ? value.citations : []).flatMap(item =>
    sources.some(source => source.sourceId === item?.sourceId) && typeof item.answerSpan === 'string'
      && item.answerSpan.trim() && answer.text.includes(item.answerSpan)
      ? [{ sourceId: item.sourceId, answerSpan: item.answerSpan }] : []);
  return { text: answer.text, model: answer.model, externalConversationId: answer.externalConversationId,
    turnId: answer.turnId, sources, citations,
    ...((!sources.length || !citations.length) && { groundingUnavailable: true }) };
}

export function analysisPrompt(prompt, { kind }) {
  const locator = {
    text: 'line (1-based integer) and quote (exact entire original line)',
    pdf: 'page (1-based integer) and quote (original words on that page)',
    png: 'region ([x,y,width,height] in original image pixels) and quote (visible content description)',
  }[kind];
  return prompt.replace(/\r\n/g, '\n')
    + '\n\nUse the attached original file. Return only a JSON object with answer (string) and evidence (array of objects with '
    + locator + '). Include evidence for each key claim; if unable to read the file, leave evidence empty.';
}

// Same fields as the browser analysis adapter. Evidence that cannot be located in the file
// is dropped and flagged, never presented as checked.
export function analysisResult(answer, material, inputRef, expectedTurnId) {
  const json = answer.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i, '$1').trim();
  let checked;
  try { checked = verifyEvidence(json, material, inputRef); } catch { /* Keep the answer. */ }
  let fallback = answer.text;
  if (!checked) {
    try {
      const value = JSON.parse(json);
      if (typeof value?.answer === 'string' && value.answer.trim()) fallback = value.answer;
    } catch { /* A plain text reply. */ }
  }
  return {
    externalConversationId: answer.externalConversationId, turnId: answer.turnId,
    parentTurnId: expectedTurnId ?? null, model: answer.model,
    text: checked ? json : answer.text,
    data: { answer: checked ? checked.answer : fallback },
    evidence: checked ? checked.evidence : [],
    ...(!checked && { evidenceUnavailable: true }),
    processedInputs: [{ inputRef, status: 'processed',
      evidenceStatus: !checked ? 'none' : material.kind === 'text' ? 'verified' : 'modelReported' }],
  };
}
