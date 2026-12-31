// aistudio.transcribe: long audio to text with times and speakers, on the speech-to-text page of
// AI Studio. See docs/aistudio.md and direct/aistudio_transcribe.py.
import { statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { stagedBytes, withStage } from './gemini/direct/media.js';
import { refusal } from './refusals.js';
import { localPath } from './platform.js';

const worker = join(fileURLToPath(new URL('../', import.meta.url)), 'direct', 'aistudio_transcribe.py');
const models = ['gemini-3.5-transcribe', 'gemini-transcribe-1'];
// What the page took on 2026-12-23. It drops anything else, such as mp4 and webm, without a word.
const audioTypes = ['.wav', '.mp3', '.m4a', '.aac', '.aiff', '.flac', '.ogg', '.opus'];
// A limit of our own: the page's is not published. 172 MB went through.
const fileLimit = 2 * 1024 ** 3;
const transcriptLimit = 64 * 1024 * 1024;
// The worker's own limits for 8 hours of audio: 20 minutes to upload, 53 to transcribe, 10 for the word times.
const budgetMs = 90 * 60_000;

const inputSchema = (requestId, accountId) => z.strictObject({
  file: z.string().max(250).regex(localPath()).describe('要转写的本机音频，绝对路径；会存进账号的 Google Drive'),
  languages: z.array(z.string().min(2).max(40)).min(1).max(10).optional()
    .describe('音频里的语言，用页面上的英文名，如 Chinese (Simplified)、English；不填自动识别'),
  speakers: z.boolean().default(false).describe('区分说话人，最长 15 分钟、最多 8 人'),
  wordTimestamps: z.boolean().optional().describe('逐词时间戳；不填时音频 10 分钟以内才开，更长的开了容易转不完；没开就没有任何时间'),
  model: z.enum(models).default(models[0]),
  accountId,
  requestId,
});

// Refused before anything is queued. The length is checked by the worker, once the page has read the file.
export function checkAudio(file) {
  if (file === undefined) return;
  const stat = statSync(file, { throwIfNoEntry: false });
  const problem = !stat ? '找不到' : !stat.isFile() ? '不是文件' : !stat.size ? '是空文件'
    : !audioTypes.includes(extname(file).toLowerCase()) ? `不是网页支持的音频，只能是 ${audioTypes.map(type => type.slice(1)).join('、')}；视频请先抽出音轨`
      : stat.size > fileLimit ? '超过 2 GB 上限' : undefined;
  if (problem) throw refusal(400, `file：${file} ${problem}`);
}

const clock = seconds => {
  const whole = Math.floor(seconds);
  return [whole / 3600, whole / 60 % 60, whole % 60].map(part => String(Math.floor(part)).padStart(2, '0')).join(':');
};

// One line per segment, to be read or searched.
export const transcriptLines = segments => segments.map(({ start, end, speaker, text }) =>
  (start === null ? '' : `[${clock(start)} - ${clock(end)}] `) + (speaker ? speaker + ': ' : '') + text).join('\n') + '\n';

const isTranscript = data => typeof data?.text === 'string' && Array.isArray(data.segments) && data.segments.length > 0 && Array.isArray(data.words);

export function createTranscribeTool(home, { common, work, requestId, accountId, StudioError }) {
  return {
    ...common,
    name: 'aistudio.transcribe',
    group: '对话调研',
    description: '用订阅在 AI Studio 网页的每日额度把长音频转成文字，可带逐词时间戳、可区分说话人；一次最长 8 小时，区分说话人时最长 15 分钟、最多 8 人；超过 10 分钟的默认不带时间。',
    inputSchema: inputSchema(requestId, accountId),
    execute({ file, languages, speakers, wordTimestamps, model }, context) {
      return withStage(home, async stage => {
        const { file: staged, ...result } = await work({ action: 'transcribe', model, file: resolve(file), speakers,
          ...(wordTimestamps !== undefined && { wordTimestamps }), ...(languages && { languages }), stagingDir: stage },
        reply => Boolean(reply?.file), context, 'aistudio-transcribe', budgetMs, worker);
        const failed = () => new StudioError('WORKER_ERROR', 'completed');
        let data;
        try { data = JSON.parse(stagedBytes(stage, staged, transcriptLimit)); } catch { throw failed(); }
        if (!isTranscript(data)) throw failed();
        const save = (filename, mimeType, content) => {
          const bytes = Buffer.from(content, 'utf8');
          return { path: context.writeArtifact(filename, bytes), filename, mimeType, sizeBytes: bytes.length };
        };
        const artifacts = [];
        // The transcript itself is in the result: a full disk must not lose it.
        try {
          artifacts.push(save('transcript.txt', 'text/plain', transcriptLines(data.segments)));
          if (data.words.length) artifacts.push(save('words.json', 'application/json', JSON.stringify(data.words)));
        } catch { /* Left out. */ }
        return { ...result, text: data.text, segments: data.segments, artifacts };
      });
    },
  };
}
