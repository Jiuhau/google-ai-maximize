import { BrowserError, route } from '../browser/session.js';
import { readPage } from '../browser/dom.js';
import { artifact, createStudio, studioPage, validateStudio } from './studio-native.js';

export const operations = ['create', 'get', 'export'];
const objectSelector = 'slides-panel[data-object-id][data-version-id][data-kind="slides"]';
const spec = { mode: 'Create slides', kind: 'slides', objectSelector };
const downloadSelector = objectSelector + ' a[download][data-native-export][data-format="pdf"]';

export async function execute(ctx) {
  const { input, account, signal } = ctx;
  const create = input.operation === 'create';
  if (ctx.name !== 'gemini.slides') throw new BrowserError('Wrong Studio tool.', 400);
  validateStudio(ctx, operations, create ? ['prompt', 'model'] :
    ['presentationId', 'externalId', 'externalConversationId', 'versionId', 'format']);
  if (input.operation === 'export' && (input.format !== 'pdf' || !input.versionId))
    throw new BrowserError('Only an existing native PDF export of the selected version is supported.', 400);
  if (!create && (!input.externalId || !input.externalConversationId))
    throw new BrowserError('Missing native slides binding.', 400);
  const path = route(account, 'app', input.externalConversationId);
  const page = create ? ctx.page : await ctx.session.page(path, signal);
  // Require native BrowserSkill download before submitting a creation request.
  if (typeof page.download !== 'function') throw new BrowserError('Native slides download unavailable.');
  const value = create ? await createStudio(ctx, spec) : await readPage(page, studioPage, signal, {
    ...spec, identity: account.identity, path, phase: 'read', externalId: input.externalId,
    versionId: input.versionId, waitFor: objectSelector,
  });
  if (value.waiting || value.kind !== 'slides' || !value.externalId || !value.versionId
    || (!create && value.externalId !== input.externalId) || (input.versionId && value.versionId !== input.versionId))
    throw new BrowserError('Native slides version unavailable.');
  const { rows, externalId, versionId } = value;
  const externalConversationId = value.externalConversationId ?? input.externalConversationId;
  if (!rows?.length || rows.some(row => !row.id || !row.text?.trim())
    || new Set(rows.map(row => row.id)).size !== rows.length || !value.downloadable)
    throw new BrowserError('Complete native slides or existing PDF export unavailable.');
  const checked = await readPage(page, studioPage, signal, {
    ...spec, identity: account.identity, path: route(account, 'app', externalConversationId),
    phase: 'read', externalId, versionId,
  });
  if (!checked.downloadable || checked.externalId !== externalId || checked.versionId !== versionId
    || JSON.stringify(checked.rows) !== JSON.stringify(rows))
    throw new BrowserError('Slides version changed before download.');
  if (!create && ctx.beforePrepare) {
    const allowed = ctx.beforePrepare();
    if (allowed === false || allowed?.then) throw new BrowserError('Slides download authorization changed.', 403);
  }
  const bytes = await page.download(downloadSelector, signal);
  if (!Buffer.isBuffer(bytes) || bytes.length > 16 * 1024 * 1024
    || !bytes.subarray(0, 8).toString().match(/^%PDF-\d\.\d$/)
    || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString('latin1')))
    throw new BrowserError('Native slides download is not a complete PDF.');
  const pdf = bytes.toString('latin1');
  const xref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf);
  // The supported subset is a conventional PDF with visible page objects and
  // a classic cross-reference table. Compressed page trees require a parser.
  if (!xref || pdf.slice(Number(xref[1]), Number(xref[1]) + 4) !== 'xref'
    || [...pdf.matchAll(/\/Type\s*\/Page\b/g)].length !== rows.length)
    throw new BrowserError('Native PDF page count or cross-reference could not be verified.');
  return {
    externalId, externalConversationId, versionId,
    ...(input.operation === 'export' && { format: 'pdf' }),
    slides: rows.map((row, i) => ({ slideId: row.id, index: i + 1, title: row.text })),
    artifacts: [artifact(ctx, 'slides.pdf', 'application/pdf', bytes)],
  };
}
