import { readPage } from '../browser/dom.js';
import { BrowserError, chatId } from '../browser/session.js';
import { homePath, validate } from './automation-common.js';

// Offline implementation candidate; actual capability probing must keep it hidden until verified.
export const operations = Object.freeze(['list']);

// Google documents a sidebar navigation item named Scheduled. Discover its
// actual href from the authenticated page, without guessing an internal route.
// Only a simple, same-profile, same-origin schedule route is accepted.
export function scheduledNavigation({ all, onTarget, options }) {
  const links = all('nav a[href],aside a[href],[role=navigation] a[href]').filter(link =>
    !link.closest('model-response,user-query,message-content') &&
    (link.innerText.trim() === 'Scheduled' || link.getAttribute('aria-label') === 'Scheduled'));
  if (links.length !== 1 || !onTarget()) return { error: 'unsafe' };
  const link = links[0];
  const base = location.origin + options.prefix;
  if (!link.href.startsWith(base) || link.hasAttribute('download') ||
      (link.target && link.target !== '_self')) return { error: 'unsafe' };
  const segment = link.href.slice(base.length);
  if (!/^[a-z][a-z0-9-]*schedul[a-z0-9-]*$|^schedul[a-z0-9-]*$/i.test(segment)) return { error: 'route' };
  const path = options.prefix + segment;
  if (options.destination) {
    if (path !== options.destination) return { error: 'stale' };
    link.click();
  }
  return { path };
}

// The help pages document Active/Paused/Completed sections. Require real
// section headings and native detail links; no title-as-ID, chat thread-as-ID,
// assumed hidden identifiers, or guessed timezone. The actual accessible
// markup is yet to be verified. Unsupported layouts fail explicitly.
export function scheduleList({ all, only, onTarget, options }) {
  const main = only('main,[role=main]');
  if (!main || main.closest('model-response,user-query,message-content') || !onTarget()
      || all('[role=dialog],[role=alertdialog],[aria-busy=true]').length) return { error: 'unsafe' };
  const sections = new Map([
    ['Active', 'active'], ['Paused', 'paused'], ['Completed', 'completed'],
  ]);
  const results = [];
  const ids = new Set();
  const headings = new Set();
  for (const section of all('section,[role=region]', main)) {
    const heading = only(':scope > h1,:scope > h2,:scope > h3,:scope > [role=heading]', section);
    const state = sections.get(heading?.innerText.trim());
    if (!state) continue;
    if (headings.has(state)) return { error: 'unsafe' };
    headings.add(state);
    const list = only(':scope > ul,:scope > ol,:scope > [role=list]', section);
    if (!list) return { error: 'unsafe' };
    for (const row of all(':scope > li,:scope > [role=listitem]', list)) {
      const prefix = location.origin + options.schedulePath + '/';
      const links = all('a[href]', row).filter(link => link.href.startsWith(prefix));
      if (links.length !== 1) return { error: 'unsafe' };
      const externalId = links[0].href.slice(prefix.length);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(externalId) || ids.has(externalId)) return { error: 'unsafe' };
      const title = links[0].innerText.trim();
      if (!title || title.length > 500) return { error: 'unsafe' };
      ids.add(externalId);
      results.push({ externalId, title, state });
    }
  }
  if (!headings.size || all('button[aria-label="Load more"],button[aria-label="Next page"]', main).length) {
    return { error: 'unsafe' };
  }
  return { records: results };
}

async function discover(ctx) {
  validate(ctx, 'gemini.schedule', operations);
  const { account, page, signal, input } = ctx;
  if (input.accountId !== account.id) throw new BrowserError('Explicit schedule account required.', 400);
  const home = homePath(account);
  const prefix = home.slice(0, -'app'.length);
  const common = { identity: account.identity, path: home, prefix };
  const { path } = await readPage(page, scheduledNavigation, signal, common);
  validate(ctx, 'gemini.schedule', operations);
  if (typeof path !== 'string' || !path.startsWith(prefix) || !/^[a-z0-9-]+$/i.test(path.slice(prefix.length))) {
    throw new BrowserError('Unknown Scheduled page.', 409);
  }
  await readPage(page, scheduledNavigation, signal, { ...common, destination: path });
  const { records } = await readPage(page, scheduleList, signal, { identity: account.identity, path, schedulePath: path });
  validate(ctx, 'gemini.schedule', operations);
  if (!Array.isArray(records) || records.length > 500
      || new Set(records.map(record => record.externalId)).size !== records.length
      || records.some(record => !chatId(record.externalId)
      || !['active', 'paused', 'completed'].includes(record.state))) {
    throw new BrowserError('Schedule list unavailable.', 409);
  }
  return records.map(record => ({
    ...record, accountId: account.id, kind: null, timing: null, nextRunAt: null, lastRunAt: null,
    timingState: 'unknown',
    versionId: null, objectKind: 'scheduleDetailLink',
    detailPath: path + '/' + record.externalId,
  }));
}

// Trusted local management entry. The operator selects an actual result of
// list; re-read the same account's native list before storing the binding.
// The caller must persist externalId AND detailPath; neither establishes
// permission to mutate the schedule or proves its schedule type.
export async function inspectScheduleBinding(ctx, externalId) {
  if (!chatId(externalId)) throw new BrowserError('Invalid native schedule ID.', 400);
  const record = (await discover(ctx)).find(item => item.externalId === externalId);
  if (!record) throw new BrowserError('Native schedule missing.', 409);
  return record;
}

export async function execute(ctx) {
  validate(ctx, 'gemini.schedule', operations);
  const { input } = ctx;
  if (input.kind !== undefined || input.cursor !== undefined || input.state === 'deleted') {
    throw new BrowserError('Schedule kind, deleted history and native pagination are unverified.', 400);
  }
  const schedules = (await discover(ctx)).filter(record => !input.state || record.state === input.state);
  if (input.limit !== undefined && schedules.length > input.limit) {
    throw new BrowserError('Native pagination is unavailable.', 400);
  }
  return { schedules, nextCursor: null, coverage: 'visibleSections', complete: false };
}
