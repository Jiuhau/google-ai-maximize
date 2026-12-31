// aistudio.video: one short video from a description, with local pictures if wanted, on the video
// page of AI Studio. See docs/aistudio.md and direct/aistudio_video.py.
import { statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { inspectMedia } from './gemini/features/media-bytes.js';
import { refusal } from './refusals.js';
import { localPath } from './platform.js';

const worker = join(fileURLToPath(new URL('../', import.meta.url)), 'direct', 'aistudio_video.py');
const models = ['gemini-omni-1.2-flash'];
const imageTypes = ['.png', '.jpg', '.jpeg', '.webp'];
const imageLimit = 100 * 1024 * 1024;
// 15 seconds in 4k have not been seen yet; this only keeps a wrong file out.
const videoLimit = 1024 ** 3;
// The worker's own limits: 5 minutes to upload, 10 to generate, up to 4 to download, and the steps around them.
const budgetMs = 25 * 60_000;

// The page offers 3 to 15 seconds. On 2026-12-23 it never gave a video once its slider had been
// moved, while the length it starts with worked, so only that one is taken.
const seconds = 10;

const inputSchema = (requestId, accountId) => z.strictObject({
  prompt: z.string().min(1).max(10_000).refine(value => value.trim().length > 0, '不能为空白').describe('视频内容，声音和镜头也写在这里'),
  images: z.array(z.string().max(250).regex(localPath())).min(1).max(3).optional()
    .describe('参考图，本机图片的绝对路径；会存进账号的 Google Drive'),
  durationSeconds: z.literal(seconds).default(seconds).describe(`时长（秒），只能是 ${seconds}：在网页上改过时长就一直不出片`),
  aspectRatio: z.enum(['16:9', '9:16']).optional().describe('宽:高，不填由页面自动定'),
  resolution: z.enum(['360p', '720p', '1080p', '4k']).default('360p').describe('分辨率'),
  model: z.enum(models).default(models[0]),
  accountId,
  requestId,
});

// Refused before anything is queued.
function checkImages(images = []) {
  for (const file of images) {
    const stat = statSync(file, { throwIfNoEntry: false });
    const problem = !stat ? '找不到' : !stat.isFile() ? '不是文件' : !stat.size ? '是空文件'
      : !imageTypes.includes(extname(file).toLowerCase()) ? '不是 PNG、JPEG 或 WebP 图片'
        : stat.size > imageLimit ? '超过 100 MB 上限' : undefined;
    if (problem) throw refusal(400, `images：${file} ${problem}`);
  }
}

// The file without its pictures and sound: enough to read the size and length of a video of any size.
function outline(bytes) {
  const parts = [];
  for (let at = 0; at < bytes.length;) {
    let size = bytes.readUInt32BE(at);
    if (size === 1) size = Number(bytes.readBigUInt64BE(at + 8));
    if (size < 8 || at + size > bytes.length) throw new Error('Not an MP4 file.');
    parts.push(bytes.toString('latin1', at + 4, at + 8) === 'mdat' ? Buffer.from('\0\0\0\x09mdat\0', 'latin1') : bytes.subarray(at, at + size));
    at += size;
  }
  return Buffer.concat(parts);
}

export function createVideoTool(home, { common, work, requestId, accountId, StudioError }) {
  return {
    ...common,
    name: 'aistudio.video',
    group: '创作',
    description: '用订阅在 AI Studio 网页的每日额度按文字生成 10 秒带声音的 MP4 视频，可附参考图，可选比例和分辨率；和 gemini.video 的额度分开算。',
    inputSchema: inputSchema(requestId, accountId),
    bind(input) {
      const id = common.bind(input);
      checkImages(input.images);
      return id;
    },
    execute({ prompt, images, durationSeconds, aspectRatio, resolution, model }, context) {
      return withStage(home, async stage => {
        const { file, ...result } = await work({ action: 'video', model, prompt, durationSeconds, aspectRatio: aspectRatio ?? 'Auto', resolution,
          ...(images && { files: images.map(image => resolve(image)) }), stagingDir: stage },
        reply => Boolean(reply?.file), context, 'aistudio-video', budgetMs, worker);
        const failed = () => new StudioError('DOWNLOAD_FAILED', 'completed');
        const bytes = stagedBytes(stage, file, videoLimit);
        if (!bytes) throw failed();
        let path;
        try { path = context.writeArtifact('video.mp4', bytes); } catch { throw failed(); }
        // Paid for and saved: a file that cannot be read through costs only these.
        let facts = { durationMs: null, width: null, height: null, hasAudio: null };
        try {
          const { durationMs, width, height, hasAudio } = inspectMedia(outline(bytes), 'video');
          facts = { durationMs, width, height, hasAudio };
        } catch { /* Left unknown. */ }
        return { ...result, format: 'mp4', ...facts,
          artifacts: [{ path, filename: 'video.mp4', mimeType: 'video/mp4', sizeBytes: bytes.length }] };
      });
    },
  };
}
