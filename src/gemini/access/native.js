import { isDeepStrictEqual } from 'node:util';

const text = value => typeof value === 'string' && value.trim() && !value.includes('\0');
const positive = value => Number.isSafeInteger(value) && value > 0;
const list = value => Array.isArray(value) && value.length > 0;
const unique = (items, key) => new Set(items.map(row => row[key])).size === items.length;
const pick = (row, keys) => Object.fromEntries(keys.split(' ').filter(k => row[k] !== undefined).map(k => [k, row[k]]));

function check(condition) {
  if (!condition) throw new Error('Invalid native Gemini result');
}

export function validateEnvelope(account, input, expectedModel, result) {
  check(result && typeof result === 'object' && !result.partial && !result.error
    && (result.complete !== false || input.operation === 'list')
    && (result.accountId === undefined || result.accountId === account.id)
    && (result.identity === undefined || result.identity === account.identity)
    && (result.sourceRefs === undefined || (Array.isArray(result.sourceRefs) && !result.sourceRefs.length))
    && (result.model === undefined || (text(result.model) && result.model === (input.model ?? expectedModel ?? result.model))));
}

// `partial`: the provider says it cannot tie the answer to sources. Whatever it did
// return is still checked, but either list may be empty.
function grounding(input, result, answer, partial = false) {
  const { sources, citations } = result;
  const present = partial ? Array.isArray : list;
  check(text(answer) && present(sources) && present(citations) && unique(sources, 'sourceId'));
  check(!input.maxSources || sources.length <= input.maxSources);
  for (const source of sources) {
    check(text(source.sourceId) && text(source.title) && text(source.url));
    const url = new URL(source.url);
    check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
    if (input.domains?.length) check(input.domains.some(domain =>
      url.hostname === domain.toLowerCase() || url.hostname.endsWith('.' + domain.toLowerCase())));
    if (input.dateFrom || input.dateTo) {
      const date = source.publishedAt?.slice(0, 10);
      check(Number.isFinite(Date.parse(date)) && !(date < input.dateFrom || date > input.dateTo));
    }
  }
  for (const { sourceId, answerSpan: span } of citations) {
    check(sources.some(source => source.sourceId === sourceId));
    if (text(span)) check(answer.includes(span));
    else check(Number.isSafeInteger(span.start) && span.start >= 0 && positive(span.end)
      && span.start < span.end && span.end <= answer.length);
  }
  return {
    sources: sources.map(row => pick(row, 'sourceId title url publishedAt accessedAt')),
    citations: citations.map(row => pick(row, 'sourceId answerSpan')),
  };
}

export function analysis(input, result, refs) {
  const { processedInputs, evidence } = result;
  const unlocated = result.evidenceUnavailable === true;
  check(list(processedInputs) && unique(processedInputs, 'inputRef') && (unlocated ? Array.isArray(evidence) : list(evidence)));
  for (const row of processedInputs) {
    check(refs.includes(row.inputRef)
      && ['processed', 'complete', 'completed', 'success', 'evidenceVerified', 'attachmentVerified'].includes(row.status));
  }
  for (const ref of input.inputRefs ?? []) check(processedInputs.some(row => row.inputRef === ref));
  const locations = ['page', 'lineRange', 'sheet', 'cellRange', 'timeRange', 'region'];
  for (const row of evidence) {
    check(refs.includes(row.inputRef) && locations.some(key => {
      const value = row[key];
      return positive(value) || text(value) || (value && typeof value === 'object' && Object.keys(value).length);
    }));
  }
  const data = input.outputFormat === 'json' && !unlocated ? JSON.parse(result.text) : result.data;
  return { processedInputs, evidence, ...(data !== undefined && { data }), ...(unlocated && { evidenceUnavailable: true }) };
}

function media(name, input, result, artifacts, refs) {
  check(list(artifacts));
  const { width, height, durationMs, hasAudio, musicType, usedSources, externalRunId } = result;
  const all = type => artifacts.every(file => file.mimeType.startsWith(type));
  const provenance = {
    externalConversationId: result.externalConversationId ?? null, externalRunId: externalRunId ?? null,
  };
  check((externalRunId == null || text(externalRunId))
    && (result.externalConversationId == null || text(result.externalConversationId)));
  if (result.lineage !== undefined) check(isDeepStrictEqual(result.lineage, refs));
  if (name === 'gemini.image') {
    check(all('image/') && (!input.count || input.count === artifacts.length));
    check(positive(width) && positive(height) && (result.count === undefined || result.count === artifacts.length));
    return { ...provenance, width, height, count: artifacts.length, lineage: refs };
  }
  check(positive(durationMs) && (text(externalRunId) || text(result.externalConversationId))
    && (!input.durationSeconds || durationMs === input.durationSeconds * 1000));
  if (name === 'gemini.video') {
    check(input.operation === 'gif' ? all('image/gif') : all('video/'));
    check(positive(width) && positive(height) && typeof hasAudio === 'boolean'
      && (input.withAudio === undefined || input.withAudio === hasAudio) && (!input.width || input.width === width));
    return { ...provenance, durationMs, width, height, hasAudio, lineage: refs };
  }
  check(all('audio/'));
  if (name === 'gemini.music') {
    check((musicType === input.operation || (input.operation === 'get' && ['song', 'instrumental'].includes(musicType)))
      && (musicType !== 'instrumental' || !result.lyrics));
    return { ...provenance, durationMs, musicType, ...pick(result, 'lyrics') };
  }
  check(list(usedSources) && isDeepStrictEqual(usedSources.map(row => row.inputRef ?? row).sort(), [...refs].sort()));
  return { ...provenance, durationMs, usedSources: refs, ...pick(result, 'transcript transcriptUnavailable') };
}

function learning(input, result) {
  const { kind, questions, pages, cards } = result;
  check(input.operation === 'get' || kind === input.operation);
  if (kind === 'storybook') {
    check(list(pages) && unique(pages, 'index') && pages.every(row => Number.isSafeInteger(row.index) && text(row.text))
      && (!input.pageCount || pages.length === input.pageCount));
    return { kind, pages };
  }
  if (kind === 'quiz') {
    check(list(questions) && unique(questions, 'questionId') && (!input.questionCount || questions.length === input.questionCount));
    for (const q of questions) {
      check(text(q.questionId) && text(q.stem) && ['singleChoice', 'multipleChoice', 'trueFalse', 'shortAnswer'].includes(q.type)
        && (!input.questionTypes?.length || input.questionTypes.includes(q.type))
        && (text(q.answer) || list(q.answer) || typeof q.answer === 'boolean' || Number.isSafeInteger(q.answer))
        && (!q.type.endsWith('Choice') || list(q.options)));
    }
    return { kind, questions };
  }
  check(list(cards) && unique(cards, 'cardId') && cards.every(row => text(row.cardId) && text(row.front) && text(row.back))
    && (!input.cardCount || cards.length === input.cardCount));
  return { kind, cards };
}

const formats = {
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf', markdown: 'text/markdown',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function nativeResult(name, input, result, artifacts, refs) {
  const { operation } = input;
  if (operation === 'export') {
    check(result.format === input.format && result.versionId === input.versionId
      && list(artifacts) && artifacts.every(file => file.mimeType === formats[input.format]));
    return { format: input.format };
  }
  if (operation === 'versions') {
    check(Array.isArray(result.versions) && result.versions.every(v => text(v.versionId)) && unique(result.versions, 'versionId'));
    return { versions: result.versions.map(row => pick(row, 'versionId parentVersionId createdAt title')) };
  }
  switch (name) {
    case 'gemini.search':
      return { text: result.text, ...grounding(input, result, result.text, result.groundingUnavailable === true),
        ...pick(result, 'externalConversationId turnId model groundingUnavailable unverifiedSources') };
    case 'gemini.research': {
      const { researchState, planText, reportText } = result;
      check(['planning', 'awaitingConfirmation', 'researching', 'completed', 'cancelled', 'failed', 'unknown'].includes(researchState));
      if (operation === 'plan' || operation === 'revisePlan') {
        check(text(planText) && text(result.planId ?? result.externalPlanId)
          && (input.startMode === 'auto' ? ['researching', 'completed'].includes(researchState) : researchState === 'awaitingConfirmation'));
      }
      if (operation === 'confirmPlan') check(['researching', 'completed'].includes(researchState));
      if (operation === 'cancel') check(researchState === 'cancelled');
      if (operation === 'followUp') {
        check(text(result.text) && text(result.turnId));
        return pick(result, 'researchState text turnId');
      }
      if (result.groundingUnavailable === true) check(text(reportText));
      return {
        ...pick(result, 'researchState planText progress externalRunId confirmationRequestId turnId notice'),
        ...(researchState === 'completed' && operation !== 'status' && (result.groundingUnavailable === true
          ? { reportText, sources: [], citations: [], groundingUnavailable: true }
          : { reportText, ...grounding({}, result, reportText) })),
      };
    }
    case 'gemini.canvas':
      check(['document', 'code', 'app'].includes(result.kind) && text(result.content));
      return pick(result, 'kind content');
    case 'gemini.slides': {
      const { slides } = result;
      // Direct generation has no PPTX/PDF export request; it delivers the canvas source, and
      // a different page count is reported as delivered rather than blocking the account.
      const source = result.canvasSource === true;
      const accepted = source ? ['text/html', 'text/markdown', 'application/json'] : [formats.pdf, formats.pptx];
      check(artifacts.some(file => accepted.includes(file.mimeType)));
      check(list(slides) && unique(slides, 'slideId') && unique(slides, 'index')
        && slides.every(s => text(s.slideId) && Number.isSafeInteger(s.index) && text(s.title))
        && (source || !input.slideCount || slides.length === input.slideCount));
      return { slides: slides.map(row => pick(row, 'slideId index title')) };
    }
    case 'gemini.learning': return learning(input, result);
    case 'gemini.podcast': {
      // Direct podcasts come from a research report, not from imported materials, and take minutes.
      if (result.sourceResearch !== true) return media(name, input, result, artifacts, refs);
      const { podcastState, durationMs } = result;
      check(['generating', 'completed', 'failed'].includes(podcastState));
      if (podcastState === 'completed') check(positive(durationMs) && list(artifacts)
        && artifacts.every(file => file.mimeType.startsWith('audio/')));
      return pick(result, 'podcastState durationMs turnId notice');
    }
    case 'gemini.image':
    case 'gemini.video':
    case 'gemini.music': {
      // Direct music and video report a state, and carry files only once completed.
      const state = name === 'gemini.video' || name === 'gemini.music' ? result.mediaState : undefined;
      if (state === undefined) return media(name, input, result, artifacts, refs);
      check(['generating', 'completed', 'failed', 'unknown', 'downloadFailed'].includes(state));
      // A film of another length than asked is still delivered: it is paid for, and says its own length.
      const { durationSeconds, ...asked } = input;
      return { ...(state === 'completed' && media(name, asked, result, artifacts, refs)),
        ...pick(result, 'mediaState turnId notice') };
    }
    case 'gemini.agent': {
      const { agentState, steps, pendingAction, inputRequest } = result;
      if (operation === 'status' && result.objectKind === 'taskThread' && result.externalRunId === null) {
        check(['Ready', 'Needs attention', 'In progress'].includes(result.nativeStatus)
          && agentState === (result.nativeStatus === 'In progress' ? 'running' : 'unknown'));
        return pick(result, 'agentState externalRunId nativeStatus objectKind steps stepsState');
      }
      check(text(result.externalRunId) && ['running', 'waitingForConfirmation', 'waitingForInput', 'completed',
        'cancelled', 'failed', 'unknown'].includes(agentState));
      if (operation === 'cancel') check(agentState === 'cancelled');
      if (agentState === 'waitingForConfirmation') check(text(pendingAction?.actionId)
        && text(pendingAction.versionId) && text(pendingAction.confirmationRequestId));
      if (agentState === 'waitingForInput') check(text(inputRequest?.inputRequestId) && inputRequest.schema);
      if (agentState === 'completed') check(text(result.summary) && list(steps)
        && steps.every(s => text(s.stepId) && text(s.summary) && list(s.evidenceRefs)));
      return pick(result, 'agentState externalRunId steps pendingAction inputRequest summary progress notice');
    }
    case 'gemini.schedule': {
      if (operation === 'history') {
        check(Array.isArray(result.history) && result.history.every(row => text(row.externalRunId) && text(row.status)));
        return { history: result.history };
      }
      const { kind, state, timing, nextRunAt } = result;
      if (operation === 'list' && result.objectKind === 'scheduleDetailLink') {
        check(kind === null && timing === null && result.versionId === null && result.timingState === 'unknown'
          && ['active', 'paused', 'completed'].includes(state) && text(result.title)
          && /^\/(?:u\/\d+\/)?[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+$/.test(result.detailPath)
          && result.detailPath.endsWith('/' + result.externalId));
        return pick(result, 'kind state title timing timingState versionId objectKind detailPath');
      }
      // A repeating task may carry a next run or only its rule, depending on how Google last
      // wrote it. A one-off task must always say when it runs.
      const repeating = result.repeatUnknown === true || (timing != null && timing.mode !== 'once');
      const runs = state !== 'active' ? nextRunAt === null
        : Number.isFinite(Date.parse(nextRunAt)) || (repeating && nextRunAt === null);
      check(['chat', 'tasks'].includes(kind) && ['active', 'paused', 'deleted'].includes(state) && runs);
      const expected = { create: 'active', pause: 'paused', resume: 'active', delete: 'deleted' }[operation];
      if (expected) check(state === expected);
      const requested = input.timing ?? input.changes?.timing;
      if (requested) check(isDeepStrictEqual(requested, timing));
      return pick(result, 'kind state title prompt timing timeZone scheduledAt nextRunAt lastRunAt runningInstanceState');
    }
    default: throw new Error('Unsupported result');
  }
}
