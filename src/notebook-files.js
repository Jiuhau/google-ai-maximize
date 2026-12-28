import { randomUUID, createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { boundedRead, directory, identify, readNamedFile } from './gemini/assets.js';
import { kinds, extensionOf } from './gemini/attachments.js';
import { wav } from './gemini/features/media-bytes.js';
import { mapPage } from './notebook-map.js';
import { safeStoredTable } from './notebook-table.js';
import { failure } from './notebook-worker.js';

const restricted = new BlockList();
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [address, prefix] = subnet.split('/');
  restricted.addSubnet(address, Number(prefix), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

// Check every answer. Only the URL reaches the provider, never a locally fetched page.
export async function checkUrl(url, resolveHost = lookup) {
  let timer;
  try {
    const rows = await Promise.race([resolveHost(new URL(url).hostname, { all: true }),
      new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    if (rows?.length && rows.every(({ address }) => isIP(address) === 4
      ? !restricted.check(address) : isIP(address) === 6 && /^[23]/.test(address) && !restricted.check(address, 'ipv6'))) return;
  } catch { /* Refuse unresolved names too. */ }
  finally { clearTimeout(timer); }
  throw failure('INVALID_URL', 'notStarted');
}

const maxInput = 10 * 1024 * 1024;
const maxOutput = 256 * 1024 * 1024;

export async function withNotebookStage(home, file, work) {
  const parent = resolve(home, 'direct', 'staging');
  const stagingDir = join(parent, randomUUID());
  let created = false;
  let filename;
  try {
    try {
      await directory(parent, true);
      await mkdir(stagingDir, { mode: 0o700 });
      created = true;
      await directory(stagingDir);
      if (file) {
        const source = await readNamedFile(home, file, name => {
          const ext = extensionOf(name);
          return ext === 'pdf' || kinds[ext] === 'text' && ext !== 'html' ? maxInput : 0;
        });
        filename = extensionOf(source.filename) === 'pdf' ? 'source.pdf' : 'source.txt';
        identify(filename, source.bytes);
        await writeFile(join(stagingDir, filename), source.bytes, { flag: 'wx', mode: 0o600 });
      }
    } catch (error) {
      throw failure('INVALID_FILE', 'notStarted', error.sensitive ? error.message : undefined);
    }
    return await work({ stagingDir, ...(filename && { filename }) });
  } finally {
    if (created) {
      // A directory replaced with a junction must never redirect recursive cleanup.
      await directory(parent).then(() => rm(stagingDir, { recursive: true, force: true, maxRetries: 3 }))
        .catch(() => console.error('Notebook 暂存清理失败，请检查数据目录权限。'));
    }
  }
}

const products = {
  audio: { 'overview.m4a': 'audio/mp4', 'overview.wav': 'audio/wav' },
  quiz: { 'quiz.json': 'application/json' },
  flashcards: { 'flashcards.json': 'application/json' },
  dataTable: { 'dataTable.csv': 'text/csv' },
  report: { 'report.md': 'text/markdown' },
  video: { 'overview.mp4': 'video/mp4' },
  mindMap: { 'mind-map.json': 'application/json' },
  infographic: { 'infographic.png': 'image/png', 'infographic.jpg': 'image/jpeg' },
};
const slides = {
  pdf: { 'slides.pdf': 'application/pdf' },
  pptx: { 'slides.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};

function checkStudy(bytes, kind, allowLegacyMultiSelect) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const filled = value => typeof value === 'string' && value.trim();
  const quiz = kind === 'quiz';
  const items = quiz ? data?.questions : data?.cards;
  if (!Array.isArray(items) || !items.length) throw Error();
  for (const item of items) {
    if (!quiz) {
      if (!filled(item?.front) || !filled(item.back)) throw Error();
      continue;
    }
    if (!filled(item?.question) || !Array.isArray(item.answerOptions) || item.answerOptions.length < 2
        || !item.answerOptions.every(option => filled(option?.text) && typeof option.isCorrect === 'boolean')) throw Error();
    const correct = item.answerOptions.filter(option => option.isCorrect).length;
    if (item.questionType === 'MULTIPLE_SELECT') {
      if (!allowLegacyMultiSelect || !correct) throw Error();
    } else if (correct !== 1) throw Error();
  }
}

function checkTree(bytes) {
  const root = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  function visit(node, depth) {
    if (depth > 64 || typeof node?.name !== 'string' || !node.name.trim()
        || Object.keys(node).some(key => key !== 'name' && key !== 'children')) throw Error();
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) throw Error();
      for (const child of node.children) visit(child, depth + 1);
    }
  }
  if (!root?.children?.length) throw Error();
  visit(root, 0);
}

export async function collect(stage, result, writeArtifact, format = 'pdf', {
  interactive = true, remainingBytes = Infinity, allowLegacyMultiSelect = false,
} = {}) {
  try {
    const { name, sizeBytes, mimeType, sha256 } = result.file;
    const allowed = result.kind === 'slides' ? slides[format] : products[result.kind];
    if (typeof name !== 'string' || !Object.hasOwn(allowed, name) || allowed[name] !== mimeType
        || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > maxOutput) throw Error();
    if (['report.md', 'quiz.json', 'flashcards.json', 'dataTable.csv'].includes(name) && sizeBytes > 16 * 1024 * 1024
        || name === 'mind-map.json' && sizeBytes > 32 * 1024 * 1024) throw Error();
    let bytes = await boundedRead(join(stage, name), sizeBytes);
    if (bytes.length !== sizeBytes || sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error();
    if (name === 'mind-map.json') checkTree(bytes);
    else if (result.kind === 'quiz' || result.kind === 'flashcards') checkStudy(bytes, result.kind, allowLegacyMultiSelect);
    else if (result.kind === 'dataTable') bytes = safeStoredTable(bytes);
    else if (identify(name, bytes, maxOutput) !== mimeType) throw Error();
    if (name === 'overview.wav') wav(bytes);
    const files = [{ filename: name, mimeType, bytes }];
    if (interactive && result.kind === 'mindMap') files.push({ filename: 'mind-map.html', mimeType: 'text/html', bytes: mapPage(bytes) });
    if (files.reduce((total, file) => total + file.bytes.length, 0) > remainingBytes) {
      throw failure('SIZE_LIMIT', 'completed', '本批剩余空间不足，请按编号单独取件。', result);
    }
    return files.map(({ filename, mimeType, bytes }) => ({
      path: writeArtifact(filename, bytes), filename, mimeType, sizeBytes: bytes.length,
    }));
  } catch (error) {
    if (['SIZE_LIMIT', 'BINDING_CHANGED', 'ACCOUNT_DISABLED'].includes(error.code)) throw error;
    throw failure('DOWNLOAD_FAILED', 'completed', undefined, result);
  }
}
