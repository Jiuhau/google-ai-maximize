import { isDeepStrictEqual } from 'node:util';

const valid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const unique = values => [...new Set(values)];
export function check(condition, code = 'INVALID_RECEIPT') {
  if (!condition) throw new WorkflowError(code);
}
export class WorkflowError extends Error {}

export function submission(row, step) {
  const { accountId, notebookId, researchId, resultIds, spec, selected } = row;
  const { topic, research, items, title, language, instructions } = spec;
  const { operation, requestId } = step;
  const base = { accountId, notebookId, operation, requestId };
  if (step.fetchId) {
    check(spec.outputs.includes(operation) && valid(step.fetchId));
    return ['notebook.studio', { ...base, operation: 'get', artifactId: step.fetchId, download: true, waitSeconds: 0 }];
  }
  switch (operation) {
    case 'create': return ['notebook.manage', { accountId, operation, title, requestId }];
    case 'batch': return ['notebook.sources', { ...base, items }];
    case 'researchStart': return ['notebook.sources', { ...base, mode: research, query: topic }];
    case 'researchStatus': return ['notebook.sources', { ...base, researchId }];
    case 'researchImport': return ['notebook.sources', { ...base, researchId, resultIds }];
    case 'list': return ['notebook.sources', base];
    default:
      check(spec.outputs.includes(operation) && selected?.length);
      return ['notebook.studio', { ...base, sourceIds: selected, ...(language && { language }),
        ...(instructions && { instructions }) }];
  }
}

export function verify(row, step, task) {
  const [tool, input] = submission(row, step);
  check(task && task.tool === tool && task.requestId === step.requestId && task.accountId === row.accountId
    && (!step.taskId || step.taskId === task.id) && isDeepStrictEqual(task.input, input));
}

// The store's restart transaction assigns interrupted/notStarted only to queued
// Notebook rows. Execution, cancellation and ordinary failures add other fields.
// Fail closed if the on-disk shape changes or the two lookup keys disagree.
export function interruptedQueue(task) {
  const keys = ['id', 'tool', 'status', 'accountId', 'input', 'requestId', 'createdAt', 'updatedAt', 'remoteState'];
  return task.status === 'interrupted' && task.remoteState === 'notStarted'
    && keys.every(k => Object.hasOwn(task, k)) && Object.keys(task).length === keys.length
    && valid(task.id) && Number.isFinite(Date.parse(task.createdAt)) && Number.isFinite(Date.parse(task.updatedAt));
}

export function archive(step, task) {
  const receipt = { taskId: task.id, status: task.status, remoteState: task.remoteState };
  step.original ??= receipt;
  (step.previous ??= []).push({ ...receipt, requestId: task.requestId });
  delete step.taskId;
  delete step.requestId;
}

function failedSources(row, sources) {
  const selected = new Set(row.sources);
  return unique(sources.filter(s => selected.has(s.sourceId) && s.status === 'error').map(s => s.sourceId));
}

export function importIssue(task) {
  if (task?.input?.operation !== 'researchImport' || !['failed', 'interrupted'].includes(task.status)) return;
  if (/^(?:IMPORT_SOURCE_ERROR|SOURCE_ERROR):/.test(task.error)) return 'IMPORT_SOURCE_ERROR';
  if (task.remoteState === 'unknown' || /^IMPORT_UNCONFIRMED:/.test(task.error)) return 'IMPORT_UNCONFIRMED';
}

function staleRead(row, step, result) {
  if (result?.accountId !== row.accountId || result.notebookId !== row.notebookId) return false;
  if (step.operation === 'researchStatus') {
    return result.researchId === row.researchId && result.mode === row.spec.research
      && ['unknown', 'in_progress'].includes(result.status);
  }
  if (step.operation !== 'list' || !Array.isArray(result.sources)) return false;
  const ready = new Set(result.sources.filter(s => s.status === 'ready').map(s => s.sourceId));
  return failedSources(row, result.sources).length > 0 || !ready.size || row.sources.some(id => !ready.has(id));
}

// Only explicit approved resume can replace a checkpoint. The next runner
// persists a fresh child key before handing the original parameters to tasks.
export function prepareResume(row, store) {
  const step = row.steps[row.index];
  if (!step.requestId) return;
  const task = store.findRequest(step.requestId);
  if (!task) return;
  verify(row, step, task);
  if (task.notebookFetch || task.cancelledAt) return;
  if (task.status === 'succeeded') {
    if (staleRead(row, step, task.result)) {
      archive(step, task);
      delete step.failedSourceIds;
    }
    return;
  }
  const issue = importIssue(task);
  if (issue) {
    // A listing has no proof of which import created a source. Keep the
    // original receipt and never turn this diagnostic into a completed step.
    const review = step.review ??= { operation: 'list', issue };
    if (review.requestId) {
      const prior = store.findRequest(review.requestId);
      verify(row, review, prior);
      if (!['queued', 'running'].includes(prior.status)) archive(review, prior);
    }
    return;
  }
  if (interruptedQueue(task)) {
    check(isDeepStrictEqual(task, store.get(task.id)));
    archive(step, task);
    return;
  }
  if (!['failed', 'interrupted'].includes(task.status)) return;
  if (!['list', 'researchStatus'].includes(step.operation) && !step.fetchId) {
    const progress = task.progress;
    if (!row.spec.outputs.includes(step.operation) || task.remoteState !== 'completed'
        || progress?.ready !== true || progress.accountId !== row.accountId
        || progress.notebookId !== row.notebookId || !valid(progress.artifactId)) return;
    step.fetchId = progress.artifactId;
  }
  archive(step, task);
}

// Only structural receipts can affect later steps. Never copy titles, research prose,
// returned URLs, suggested instructions or filenames into a submission.
export function accept(row, step, result) {
  const { operation } = step;
  check(result?.accountId === row.accountId && valid(result.notebookId)
    && (operation === 'create' || result.notebookId === row.notebookId));
  if (operation.startsWith('research')) {
    check(valid(result.researchId) && result.mode === row.spec.research
      && (operation === 'researchStart' || result.researchId === row.researchId));
  }
  switch (operation) {
    case 'create':
      row.notebookId = result.notebookId;
      break;
    case 'batch':
      check(result.items.length === row.spec.items.length && result.items.every(item => valid(item.sourceId)));
      row.sources.push(...result.items.map(item => item.sourceId));
      break;
    case 'researchStart':
      check(result.status === 'submitted');
      row.researchId = result.researchId;
      break;
    case 'researchStatus':
      if (result.status === 'in_progress') return 'waiting';
      check(result.status === 'completed', 'RESEARCH_UNRESOLVED');
      row.resultIds = unique(result.results.map(item => item.resultId)).slice(0, 50);
      check(row.resultIds.length && row.resultIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)),
        'NO_RESULTS');
      break;
    case 'researchImport':
      check(result.status === 'imported' && result.sourceIds.length && result.sourceIds.every(valid));
      row.sources.push(...result.sourceIds);
      break;
    case 'list': {
      const failed = failedSources(row, result.sources);
      if (failed.length) {
        step.failedSourceIds = failed;
        throw new WorkflowError('SOURCE_ERROR');
      }
      const ready = new Set(result.sources.filter(s => s.status === 'ready').map(s => s.sourceId));
      const wanted = unique(row.sources.length ? row.sources : [...ready]);
      check(wanted.length && wanted.length <= 1000 && wanted.every(valid), 'CHECK_SOURCES');
      if (wanted.some(id => !ready.has(id))) return 'waiting';
      row.selected = wanted;
      step.sourceCount = wanted.length;
      break;
    }
    default:
      check(result.kind === operation && result.status === 'ready' && valid(result.artifactId)
        && (!step.fetchId || step.fetchId === result.artifactId) && result.artifacts?.length === 1, 'CHECK_DOWNLOAD');
      step.artifactId = result.artifactId;
  }
  if (operation === 'batch' || operation === 'researchImport') {
    const { added, skipped } = result;
    check([added, skipped].every(n => Number.isSafeInteger(n) && n >= 0));
    Object.assign(step, { added, skipped });
  }
  return 'done';
}
