// aistudio.music: one song from a description, on the music page of AI Studio. See direct/aistudio_music.py.
import { z } from 'zod';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { inspectMedia, inspectMp3, maxMediaBytes } from './gemini/features/media-bytes.js';

// What the page offers to a Pro account (2026-12-23).
export const musicModels = ['lyria-4', 'lyria-3.5', 'lyria-3-pro-preview', 'lyria-3-clip-preview'];
const sectionTypes = { intro: 'Intro', verse: 'Verse', chorus: 'Chorus', bridge: 'Bridge', outro: 'Outro', build: 'Build' };
const promptLimit = 10_000;

const filled = value => value.trim().length > 0;
const second = z.number().int().min(0).max(600);

const musicSchema = z.strictObject({
  prompt: z.string().min(1).max(promptLimit).refine(filled, '不能为空白').optional()
    .describe('音乐描述；时长、歌词、纯音乐都写在这里。和 sections 二选一'),
  sections: z.array(z.strictObject({
    type: z.enum(Object.keys(sectionTypes)),
    startSeconds: second,
    endSeconds: second,
    intensity: z.number().int().min(1).max(10).optional(),
    description: z.string().min(1).max(2000).refine(filled, '不能为空白'),
  })).min(1).max(10).optional()
    .describe('分段编曲，和 prompt 二选一；lyria-4 的页面没有，会报 UNSUPPORTED_SETTING，不发送'),
  model: z.enum(musicModels).default(musicModels[0]),
  accountId: z.string().min(1).optional(),
  requestId: z.string().min(1).max(128).refine(filled, '不能为空白').describe('全局唯一，只有重试同一请求时沿用'),
}).superRefine(({ prompt, sections }, context) => {
  const issue = (path, message) => context.addIssue({ code: 'custom', path: [path], message });
  if ((prompt === undefined) === (sections === undefined)) return issue('prompt', '和 sections 必须且只能填一个');
  sections?.forEach(({ startSeconds, endSeconds }, index) => {
    if (endSeconds <= startSeconds) issue('sections', `第 ${index + 1} 段的 endSeconds 要大于 startSeconds`);
    if (index && startSeconds < sections[index - 1].endSeconds) issue('sections', `第 ${index + 1} 段和前一段的时间重叠`);
  });
  if (sections && sectionText(sections).length > promptLimit) issue('sections', `合计不能超过 ${promptLimit} 字符`);
});

const clock = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

// The very text the page's Composer view writes into the prompt box.
export function sectionText(sections) {
  return sections.map(({ type, startSeconds, endSeconds, intensity = 5, description }) =>
    `[${clock(startSeconds)} - ${clock(endSeconds)}] ${sectionTypes[type]}: Intensity: ${intensity}/10. ${description.trim()}`).join('\n\n');
}

const isSong = result => Boolean(result?.file);

export function createMusicTool(home, { common, work, budgetMs, StudioError }) {
  return {
    ...common,
    name: 'aistudio.music',
    group: '创作',
    description: '用订阅在 AI Studio 网页的每日额度按文字描述生成一首歌或纯音乐，存成 MP3；和 gemini.music 的额度分开算。',
    inputSchema: musicSchema,
    execute({ prompt, sections, model }, context) {
      return withStage(home, async stage => {
        const { file, ...result } = await work({ action: 'music', model, prompt: sections ? sectionText(sections) : prompt,
          ...(sections && { sections: true }), stagingDir: stage }, isSong, context, 'aistudio-music', budgetMs);
        const failed = () => new StudioError('DOWNLOAD_FAILED', 'completed');
        const bytes = stagedBytes(stage, file, maxMediaBytes);
        if (!bytes) throw failed();
        // MP3 is what the page gave so far; its script also knows WAV.
        const wav = bytes.toString('latin1', 0, 4) === 'RIFF';
        const format = wav ? 'wav' : 'mp3';
        const filename = `song.${format}`;
        let path;
        try { path = context.writeArtifact(filename, bytes); } catch { throw failed(); }
        // Paid for and saved: a file that cannot be read through costs only the length.
        let durationMs = null;
        try { ({ durationMs } = wav ? inspectMedia(bytes, 'audio') : inspectMp3(bytes)); } catch { /* Left unknown. */ }
        return { ...result, format, durationMs,
          artifacts: [{ path, filename, mimeType: wav ? 'audio/wav' : 'audio/mpeg', sizeBytes: bytes.length }] };
      });
    },
  };
}
