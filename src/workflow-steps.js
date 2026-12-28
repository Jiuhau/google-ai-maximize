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

// Called once on an explicit resume, never by the background runner. Preserve
// the original task link even if several read-only attempts are needed.
export function prepareRead(row, store) {
  const step = row.steps[row.index];
  if (!step.requestId) return;
  const task = store.findRequest(step.requestId);
  if (!task) return;
  verify(row, step, task);
  if (!['failed', 'interrupted'].includes(task.status) || task.notebookFetch || task.cancelledAt) return;
  if (!['list', 'researchStatus'].includes(step.operation) && !step.fetchId) {
    const progress = task.progress;
    if (!row.spec.outputs.includes(step.operation) || task.remoteState !== 'completed'
        || progress?.ready !== true || progress.accountId !== row.accountId
        || progress.notebookId !== row.notebookId || !valid(progress.artifactId)) return;
    step.fetchId = progress.artifactId;
  }
  step.original ??= { taskId: task.id, status: task.status, remoteState: task.remoteState };
  delete step.taskId;
  delete step.requestId;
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
