import { randomUUID, createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { boundedRead, directory, identify, readNamedFile } from './gemini/assets.js';
import { kinds, extensionOf } from './gemini/attachments.js';
import { wav } from './gemini/features/media-bytes.js';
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
        identify(extensionOf(source.filename) === 'pdf' ? 'source.pdf' : 'source.txt', source.bytes);
        filename = 'source' + extname(source.filename).toLowerCase();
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

export async function collect(stage, result, writeArtifact) {
  try {
    const { name, sizeBytes, mimeType, sha256 } = result.file;
    const names = result.kind === 'audio' ? ['overview.m4a', 'overview.wav'] : ['slides.pdf'];
    if (!names.includes(name) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > maxOutput) throw Error();
    const bytes = await boundedRead(join(stage, name), sizeBytes);
    const allowed = result.kind === 'audio' ? ['audio/mp4', 'audio/wav'] : ['application/pdf'];
    if (bytes.length !== sizeBytes || !allowed.includes(mimeType) || identify(name, bytes, maxOutput) !== mimeType
        || sha256 && createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error();
    if (name === 'overview.wav') wav(bytes);
    const path = writeArtifact(name, bytes);
    return [{ path, filename: name, mimeType, sizeBytes }];
  } catch { throw failure('DOWNLOAD_FAILED', 'completed', undefined, result); }
}
