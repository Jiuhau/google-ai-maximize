import { mkdtemp, writeFile, lstat, open, rm, realpath, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { BrowserError, BrowserPermissionError } from './session.js';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 10;
const types = new Map([
  ['.txt', 'text/plain'], ['.md', 'text/markdown'], ['.csv', 'text/csv'],
  ['.json', 'application/json'], ['.js', 'text/javascript'], ['.py', 'text/x-python'],
  ['.pdf', 'application/pdf'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
  ['.mp4', 'video/mp4'], ['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]);

function fail(message, status = 503) {
  return new BrowserError(message, status);
}

function validContents(mime, bytes) {
  const starts = (value, offset = 0) => bytes.subarray(offset, offset + value.length).equals(Buffer.from(value));
  if (mime.startsWith('text/') || mime === 'application/json') {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) return false;
      if (mime === 'application/json') JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }
  if (mime === 'application/pdf') return starts('%PDF-');
  if (mime === 'image/png') return starts([137, 80, 78, 71, 13, 10, 26, 10]);
  if (mime === 'image/jpeg') return starts([255, 216, 255]);
  if (mime === 'image/gif') return starts('GIF87a') || starts('GIF89a');
  if (mime === 'image/webp') return starts('RIFF') && starts('WEBP', 8);
  if (mime === 'video/mp4') return starts('ftyp', 4);
  if (mime === 'audio/wav') return starts('RIFF') && starts('WAVE', 8);
  if (mime === 'audio/mpeg') return starts('ID3') || (bytes[0] === 255 && (bytes[1] & 224) === 224);
  return mime.startsWith('application/vnd.openxmlformats-officedocument.') && starts([80, 75, 3, 4]);
}
function validateAssets(assets) {
  if (!Array.isArray(assets) || !assets.length || assets.length > MAX_FILES) {
    throw fail('Invalid attachment count.', 400);
  }
  let total = 0;
  const names = new Set();
  return assets.map(asset => {
    const { filename, mimeType, bytes } = asset ?? {};
    if (!asset || Object.keys(asset).some(key => !['filename', 'mimeType', 'bytes'].includes(key))
        || typeof filename !== 'string' || filename.length > 120
        || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _.-]*$/u.test(filename)
        || /[. ]$/.test(filename) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(filename)
        || !types.has(extname(filename).toLowerCase())
        || types.get(extname(filename).toLowerCase()) !== mimeType
        || !Buffer.isBuffer(bytes) || !bytes.length) {
      throw fail('Invalid attachment filename, MIME type or contents.', 400);
    }
    const key = filename.normalize('NFKC').toLowerCase();
    if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(key)) throw fail('Reserved attachment filename.', 400);
    total += bytes.length;
    if (names.has(key) || total > MAX_BYTES) throw fail('Duplicate or oversized attachments.', 400);
    if (!validContents(mimeType, bytes)) throw fail('Attachment contents do not match its MIME type.', 400);
    names.add(key);
    return { filename, mimeType, bytes: Buffer.from(bytes) };
  });
}

// This function runs in the main document. No navigation, input or network calls.
function locate(selector, kind, assets) {
  if (location.origin !== 'https://gemini.google.com'
      || !/^\/(?:u\/\d+\/)?app(?:\/[a-zA-Z0-9_-]{1,128})?$/.test(location.pathname)
      || location.search || location.hash || window !== window.top) return null;
  const matches = document.querySelectorAll(selector);
  if (matches.length !== 1) return null;
  const element = matches[0];
  if (element.disabled || element.closest('[inert],[aria-disabled="true"]')) return null;
  if (kind === 'upload') {
    if (element.tagName !== 'INPUT' || element.type !== 'file'
        || element.files.length || (assets.length > 1 && !element.multiple)) return null;
    const accepts = (element.getAttribute('accept') || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
    if (accepts.length && assets.some(({ filename, mimeType }) => !accepts.some(value =>
      value === mimeType || (value.endsWith('/*') && mimeType.startsWith(value.slice(0, -1)))
      || (value.startsWith('.') && filename.toLowerCase().endsWith(value))))) return null;
  } else {
    if (element.tagName !== 'BUTTON' || element.form || element.closest('a')
        || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        || !element.getClientRects().length) return null;
    const label = element.getAttribute('aria-label') || element.textContent.trim();
    if (!/^(?:download(?: (?:image|video|audio|file|report|full size image|presentation))?|下载(?:图片|视频|音频|文件|报告|演示文稿|原图)?)$/i.test(label)) return null;
  }
  return {
    attributes: Object.fromEntries(['type', 'aria-label', 'disabled', 'aria-disabled', 'multiple',
      'accept', 'form', 'formaction'].map(name => [name, element.getAttribute(name)])),
    text: kind === 'download' ? element.textContent : null,
  };
}

export function createTransfer({ scope, session, tabId, client, call }) {
  if (typeof scope !== 'string' || !/^gam-[a-f0-9-]{36}$/i.test(scope)
      || typeof session !== 'string' || !session || !Number.isSafeInteger(tabId) || tabId < 1
      || typeof call !== 'function' || typeof client?.callTool !== 'function') {
    throw fail('Missing isolated Gemini transfer session.');
  }
  let busy = false;
  let uncertain = false;

  async function transfer(kind, selector, assets, signal) {
    if (busy || uncertain) throw fail('Transfer already running or outcome unknown.');
    if (typeof selector !== 'string' || !selector.trim() || selector.length > 512
        || /[\x00-\x1f\\,]/u.test(selector)) throw fail('Invalid transfer selector.', 400);
    signal?.throwIfAborted();
    busy = true;
    let directory;
    try {
      directory = await mkdtemp(join(await realpath(tmpdir()), 'gam-transfer-'));
      const files = [];
      for (const asset of assets) {
        const file = join(directory, asset.filename);
        await writeFile(file, asset.bytes, { flag: 'wx', mode: 0o600 });
        files.push(file);
      }
      const out = join(directory, 'result.bin');
      const seen = await call('inspect', 'observe', { tab_id: tabId, max_depth: 1, max_tokens: 100 }, signal);
      const sync = seen && await call('session', 'sync', { tab_id: tabId, max_tokens: 100 }, signal);
      if (sync?.tab_id !== tabId || !sync.context_id || !sync.observation_id) {
        throw fail('Cannot synchronize Gemini transfer tab.');
      }
      const context = { tab_id: tabId, context: sync.context_id, observation: sync.observation_id };
      const checked = await call('interact', 'evaluate', {
        ...context, sync_after: false,
        params: { expression: '(' + locate + ')(' + JSON.stringify(selector) + ',' +
          JSON.stringify(kind) + ',' +
          JSON.stringify(assets.map(({ filename, mimeType }) => ({ filename, mimeType }))) + ')', await_promise: false, timeout_ms: 5000 },
      }, signal);
      const target = checked?.value;
      if (checked?.ok !== true || checked.tab_id !== tabId || !target?.attributes) {
        throw fail('Cannot verify the unique native Gemini transfer control.');
      }
      const expect = Object.entries(target.attributes).map(([attribute, equals]) =>
        ({ target: selector, field: 'attribute', attribute, equals }));
      expect.push({ target: selector, field: 'exists', equals: true });
      if (kind === 'download') expect.push({ target: selector, field: 'text', equals: target.text });
      signal?.throwIfAborted();
      uncertain = true;
      let result;
      try {
        const response = await client.callTool({ name: 'bsk_interact', arguments: {
          action: kind, scope, session, ...context, expect,
          params: kind === 'upload' ? { selector, files, mode: 'input', timeout_ms: 120000 }
            : { selector, out, overwrite: false, timeout_ms: 120000 },
        } }, undefined, { signal, timeout: 125000 });
        result = JSON.parse(response.content[0].text);
        if (result?.code === 'permission_denied') throw new BrowserPermissionError('transfer', kind);
        if (response.isError) result = undefined;
      } catch (error) {
        if (error instanceof BrowserPermissionError) throw error;
        throw fail('BrowserSkill transfer failed or timed out. Check the original operation.');
      }
      if (result?.ok !== true || result.tab_id !== tabId
          || result.effect_state === 'unknown' || result.code === 'dialog_pending') {
        throw fail('BrowserSkill transfer failed or requires manual action.');
      }
      signal?.throwIfAborted();
      if (kind === 'upload') {
        uncertain = false;
        return;
      }
      const entries = await readdir(directory);
      const info = await lstat(out);
      if (entries.length !== 1 || entries[0] !== 'result.bin' || !info.isFile()
          || info.isSymbolicLink() || info.nlink !== 1 || !info.size || info.size > MAX_BYTES
          || await realpath(out) !== out) throw fail('Invalid or oversized browser download.');
      const file = await open(out, 'r');
      try {
        const stat = await file.stat();
        if (stat.ino !== info.ino || stat.dev !== info.dev || stat.size !== info.size || stat.nlink !== 1) {
          throw fail('Browser download changed.');
        }
        const bytes = Buffer.alloc(info.size);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length || (await file.stat()).size !== info.size) {
          throw fail('Incomplete browser download.');
        }
        uncertain = false;
        return bytes;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof BrowserError || signal?.aborted) throw error;
      throw fail('Gemini transfer failed while preparing or reading the local file.');
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } catch {
        uncertain = true;
        throw fail('Could not clean the private transfer directory.');
      } finally {
        busy = false;
      }
    }
  }

  return {
    async upload(selector, assets, signal) {
      return transfer('upload', selector, validateAssets(assets), signal);
    },
    download(selector, signal) {
      return transfer('download', selector, [], signal);
    },
  };
}
