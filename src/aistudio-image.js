// aistudio.image: pictures from words, and changes to local pictures. See docs/aistudio.md
// and direct/aistudio_image.py; the pool itself is in aistudio.js.
import { resolve } from 'node:path';
import { z } from 'zod';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { localPath } from './platform.js';

// Image models the page offers to a Pro account without an API key (2026-12-23).
const models = ['gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image',
  'gemini-3-pro-image'];
// What any of them offers. The page itself says what the chosen one does not have.
const ratios = ['1:1', '9:16', '16:9', '3:4', '4:3', '3:2', '2:3', '5:4', '4:5', '21:9', '4:1', '1:4', '8:1', '1:8'];
const resolutions = ['512', '1K', '2K', '4K', '8K'];
const maxImageBytes = 256 * 1024 * 1024;

const u16 = (bytes, at) => bytes.readUInt16BE(at);
const u24 = (bytes, at) => bytes.readUIntLE(at, 3);

// Type and size in pixels from the header. Undefined when it is none of the page's formats.
export function inspectImage(bytes) {
  try {
    if (bytes.toString('latin1', 1, 4) === 'PNG') {
      return { mimeType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (bytes.toString('latin1', 8, 12) === 'WEBP') {
      const type = bytes.toString('latin1', 12, 16);
      const size = type === 'VP8X' ? [u24(bytes, 24) + 1, u24(bytes, 27) + 1]
        : type === 'VP8L' ? [(bytes.readUInt32LE(21) & 0x3fff) + 1, (bytes.readUInt32LE(21) >>> 14 & 0x3fff) + 1]
          : [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
      return { mimeType: 'image/webp', width: size[0], height: size[1] };
    }
    if (u16(bytes, 0) !== 0xffd8) return;
    for (let at = 2; bytes[at] === 0xff; at += 2 + u16(bytes, at + 2)) {
      const marker = bytes[at + 1];
      // A frame header: every SOF but the tables that share its range.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mimeType: 'image/jpeg', width: u16(bytes, at + 7), height: u16(bytes, at + 5) };
      }
    }
  } catch { /* Cut short. */ }
}

export function createImageTool(home, { common, work, StudioError, requestId, accountId, budgetMs }) {
  const inputSchema = z.strictObject({
    prompt: z.string().min(1).max(100_000).refine(value => value.trim().length > 0, '不能为空白'),
    files: z.array(z.string().max(250).regex(localPath('\\.(png|jpe?g|webp)', 'i'), '须是 PNG、JPEG 或 WebP 的绝对路径'))
      .min(1).max(10).optional().describe('要改或要参考的本机图片，绝对路径；会存进账号的 Google Drive'),
    model: z.enum(models).default(models[0]),
    aspectRatio: z.enum(ratios).optional().describe('宽:高，不填由模型定；模型没有的比例报 UNSUPPORTED_SETTING，不发送'),
    resolution: z.enum(resolutions).optional().describe('分辨率，不填用页面默认；模型没有的报 UNSUPPORTED_SETTING，不发送'),
    background: z.enum(['auto', 'opaque', 'transparent']).optional().describe('背景，只有 gemini-nano-banana-3 能选'),
    webSearch: z.boolean().optional().describe('画之前联网查资料，不填就是关'),
    accountId,
    requestId,
  });

  return {
    ...common,
    name: 'aistudio.image',
    group: '创作',
    description: '用订阅在 AI Studio 网页的每日额度按文字生成图片，或附本机图片来改图、融合，可选模型、比例和分辨率；和 Gemini Apps 的额度分开算。',
    inputSchema,
    execute({ files, accountId: _account, requestId: _request, ...settings }, context) {
      return withStage(home, async stage => {
        const { files: made, ...result } = await work(
          { action: 'image', ...settings, ...(files && { files: files.map(file => resolve(file)) }), stagingDir: stage },
          value => Array.isArray(value?.files) && value.files.length > 0, context, 'aistudio-image', budgetMs);
        const artifacts = made.map(file => {
          const bytes = stagedBytes(stage, file, maxImageBytes);
          const image = bytes && inspectImage(bytes);
          if (!image) throw new StudioError('DOWNLOAD_FAILED', 'completed');
          let path;
          try { path = context.writeArtifact(file.name, bytes); } catch { throw new StudioError('DOWNLOAD_FAILED', 'completed'); }
          return { path, filename: file.name, sizeBytes: bytes.length, ...image };
        });
        return { ...result, artifacts };
      });
    },
  };
}
