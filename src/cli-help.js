// Field tables and copyable examples for `help <tool>` and docs/cli-tools.md.
// Fields, required marks and limits come from the tool contracts; only the wording lives here.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { directOperations } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { createStudioTools } from './aistudio.js';
import { createAiModeTools } from './aimode.js';
import { createFlowMusicTools } from './flowmusic.js';
import { createFlowTools } from './flow.js';
import { contracts as notebookTools } from './notebook-contracts.js';
import { echoTool } from './tools/echo.js';
import { samplePath, windows } from './platform.js';

const unsupported = '本机订阅直连账号不支持（只有网页账号实现过），现在调用会被拒';

const meanings = {
  accountId: '账号别名，一般不填，服务自己挑',
  requestId: '你自己起的请求号，每个新请求换一个；只有重试同一请求时沿用（最多 128 字符）',
  prompt: '要 Gemini 做什么',
  model: '模型名，一般不填（Auto）；直连账号只有对话、文件分析能指定别的，见注意',
  conversationId: '上次结果的 result.conversationId',
  expectedTurnId: '上次结果的 result.turnId',
  query: '要查的问题',
  language: '希望的回答语言，不保证',
  domains: '只要这些网站，如 ["microsoft.com"]，不保证',
  dateFrom: '起始日期 YYYY-MM-DD，不保证',
  dateTo: '截止日期 YYYY-MM-DD，不保证',
  maxSources: '最多列几个来源链接',
  topic: '调研主题',
  requirements: '对报告的额外要求',
  researchId: '调研结果的 result.researchId（还在跑时看 progress.researchId），不是任务号',
  planId: '调研计划结果的 planId',
  expectedVersionId: '最近一次结果的 versionId',
  versionId: '要读哪个版本，取结果里的 versionId',
  instructions: '修改要求',
  inputRefs: '素材引用（assets-cli.js import 返回的 ref）',
  startMode: 'review（默认）或 auto',
  authorizationId: '事先授权的编号',
  confirmationId: 'consent-cli.js 签发的一次性批准编号',
  format: '导出格式',
  outputFormat: '回答格式',
  imageRef: '要改的图片素材引用（先用 assets-cli.js 导入）',
  imageRefs: '图片素材引用数组（先用 assets-cli.js 导入）',
  maskRef: '遮罩图片素材引用',
  videoRef: '视频素材引用',
  sourceRef: '要编辑的素材引用',
  aspectRatio: '宽:高，如 16:9',
  size: '尺寸要求',
  count: '张数',
  durationSeconds: '时长（秒）',
  resolution: '分辨率要求',
  withAudio: '是否带声音',
  timeRange: '{"startMs":0,"endMs":3000}',
  width: '宽度（像素）',
  fps: '帧率',
  mode: 'GIF 是新生成还是编辑',
  videoId: '结果的 result.videoId（任务没成时看 progress.videoId），不是任务号',
  musicId: '结果的 result.musicId（任务没成时看 progress.musicId），不是任务号',
  podcastId: '结果的 result.podcastId（任务没成时看 progress.podcastId），不是任务号',
  lyrics: '歌词',
  genre: '曲风，不保证',
  length: 'short 短版、standard 标准，不填由 Gemini 自己定',
  style: '风格',
  kind: '类型',
  title: '标题',
  imageId: '结果的 result.imageId（取件失败时看报错或 progress.imageId），不是任务号；仅直连账号有',
  learningId: '结果的 result.learningId（取件失败时看 progress.learningId），不是任务号',
  canvasId: '画布结果的 result.canvasId，不是任务号',
  presentationId: '幻灯片结果的 result.presentationId，不是任务号',
  slideIds: '要改的页 ID',
  slideCount: '页数（写进提示词，实际页数可能不同）',
  theme: '主题风格',
  cursor: '上次结果的 nextCursor，翻页用',
  limit: '每页条数',
  ageRange: '适读年龄，如 8-10',
  pageCount: '页数',
  questionCount: '题数（默认 5）',
  questionTypes: '题型（默认单选）',
  difficulty: '难度',
  cardCount: '卡片数（默认 10）',
  goal: '要完成的任务',
  allowedDomains: '限定网站',
  constraints: '限制条件',
  agentId: '多步任务结果的 result.agentId，不是任务号',
  actionId: '结果里 pendingAction.actionId',
  inputRequestId: '结果里 inputRequest.inputRequestId',
  value: '补充给它的内容',
  scheduleId: '计划任务的 scheduleId（创建或 list 的结果里），不是任务号',
  state: '按状态筛选',
  from: '起始时间（ISO 带时区）',
  to: '截止时间（ISO 带时区）',
  timing: '执行时间。只跑一次：{"mode":"once","runAt":"2027-01-05T09:00:00+08:00"}，runAt 须晚于现在且秒为 00。'
    + '按周期重复：{"mode":"weekly","localTime":"09:00","weekdays":[1,3,5]}，localTime 只能整点，weekdays 1 是周一；'
    + 'daily 只要 localTime，monthly 加 dayOfMonth，yearly 加 month 和 dayOfMonth，hourly 用 minute（0/15/30/45）代替 localTime；'
    + '周期可加 endDate（如 "2027-06-30"）表示那天之后不再跑。时区默认 Asia/Shanghai',
  changes: '要改的内容，title、prompt、timing 至少一项',
  thinking: '思考档位，不填用模型默认；模型不支持该档位时报错并列出支持的',
  webSearch: '联网搜索，不填就是开',
  text: '要回显的文字',
  delayMs: '先等多少毫秒',
  writeFile: '同时写一个文本文件',
};

// Tools with a single action take their fields directly, without `operation`.
const studioTools = createStudioTools();
const aiModeTools = createAiModeTools();
const flowMusicTools = createFlowMusicTools();
const flowTools = createFlowTools(undefined, { dedicated: () => false });
const notebookAsk = notebookTools.find(tool => tool.name === 'notebook.ask');
const single = new Map([
  [notebookAsk.name, { tool: notebookAsk, operation: 'ask', description: notebookAsk.description }],
  [echoTool.name, { tool: echoTool, operation: 'echo', description: '回显文字，用来验证服务和命令行。' }],
  ...studioTools.map(tool => [tool.name, { tool, operation: tool.name.split('.')[1], description: tool.description }]),
  ...flowTools.map(tool => [tool.name, { tool, operation: tool.name.split('.')[1], description: tool.description }]),
]);

const fileMeaning = '本机文件的绝对路径或素材引用，最多 10 个：TXT、PDF、常见图片、DOCX、PPTX、Markdown、代码和配置文本、MP3、M4A、MP4';

// Per tool: how long it usually takes, which ID carries on, and an example per operation.
const notebook = { accountId: 'example', notebookId: 'example-book' };
const notebookFields = { accountId: '本机中文名或原 ID，请替换示例账号', notebookId: '笔记本编号，取自 create 或 list',
  sourceIds: '本笔记本的来源编号，自动去重。省略时请先确认所有来源已就绪' };
const guides = {
  'notebook.manage': {
    time: '等待一次笔记本操作。',
    ids: 'list 和 create 可省略账号，后续使用结果中的 accountId 和 notebookId。',
    fields: { ...notebookFields, limit: '返回的笔记本上限，默认 20', title: '新笔记本标题', query: '本人笔记本标题片段，多个匹配时请按编号选择' },
    examples: { list: {}, create: { requestId: 'book-001', title: '读书笔记' }, get: notebook,
      search: { accountId: 'example', query: '读书' }, favorites: { accountId: 'example' },
      favorite: { ...notebook, requestId: 'book-star' }, unfavorite: { ...notebook, requestId: 'book-unstar' } },
  },
  'notebook.sources': {
    time: '来源处理可能晚于添加请求结束。',
    ids: '研究启动后保留 researchId，用原账号和笔记本查 researchStatus。每次新查询可省略 requestId，沿用旧请求号只会找回旧任务。仅在 completed 后选择 resultIds 导入。添加后检查 status，未就绪用 list 查看，保留 sourceId。',
    fields: { ...notebookFields, query: '研究主题', mode: '快速 fast 或深度 deep，仅公开网页',
      researchId: '原账号、原本的研究编号', resultIds: '研究完成后选 1–50 个结果编号，勿传网址', title: '来源标题', text: '最多十万字', url: '公开 HTTPS 网页', file: '本机 UTF-8 文本或 PDF 的绝对路径，最多 10 MiB',
      items: '每项含 operation 和对应字段，支持 addText、addUrl、addFile，按内容或网址去重',
      driveId: '单个 Google 文件编号，不填网址', mimeType: 'Google 原生文件类型', sourceId: '已添加的 Drive 来源编号' },
    examples: { researchStart: { ...notebook, requestId: 'book-web', mode: 'fast', query: '潮汐成因' },
      researchStatus: { ...notebook, researchId: 'example-research' },
      researchImport: { ...notebook, requestId: 'book-import', researchId: 'example-research', resultIds: ['a'.repeat(64)] },
      list: notebook, addText: { ...notebook, requestId: 'book-002', title: '第一章', text: '潮汐与引力有关。' },
      addUrl: { ...notebook, requestId: 'book-003', url: 'https://example.org/' },
      addFile: { ...notebook, requestId: 'book-004', file: 'C:/example/notes.txt' },
      batch: { ...notebook, requestId: 'book-batch', items: [{ operation: 'addText', title: '笔记', text: '潮汐与引力有关。' },
        { operation: 'addUrl', url: 'https://example.org/' }] },
      addDrive: { ...notebook, requestId: 'book-drive', driveId: 'example-file', title: '笔记', mimeType: 'application/vnd.google-apps.document' },
      checkDrive: { ...notebook, sourceId: 'example-source' },
      syncDrive: { ...notebook, requestId: 'book-sync', sourceId: 'example-source' } },
  },
  'notebook.ask': {
    time: '等待回答和引用。',
    ids: 'citations 为空表示没有返回引用。conversationId 仅可指定此笔记本的当前会话。',
    fields: { ...notebookFields, question: '要根据来源回答的问题', outputFormat: '填 csv 用一次问答制表。成功时 result.table.ok 为 true，CSV 在 result.artifacts。若 progress.table.ok 为 false，查看原回答和引用，勿重发' },
    examples: { ask: { ...notebook, requestId: 'book-005', question: '第一章讲了什么？' } },
  },
  'notebook.studio': {
    time: '单次最多等待 900 秒，拿到作品编号后即释放账号。',
    ids: '生成超时查看原任务。手动取件用原账号和 progress 或 list 中的 artifactId 执行 get。',
    fields: { ...notebookFields, limit: '仅下载已就绪成品，默认 10 件，最多 20 件，合计最多 256 MiB',
      reportType: '默认简报，可选学习指南、博客、概念讲解或自定义，自定义须提供 instructions',
      interactive: '思维导图默认附带可展开和导出 PNG 的离线 HTML，false 仅下载 JSON',
      page: '向原幻灯片的第几页发修改提示，从 1 开始', artifactId: '成品编号', download: '默认 true，false 只返回状态和编号，仍会执行请求的生成', language: 'Notebook 支持的语言代码，默认 zh_Hans',
      format: '只用于幻灯片，默认 pdf，PowerPoint 选 pptx', instructions: '生成要求', waitSeconds: '后台等待秒数，生成默认 600，get 默认 0。显式传 0 不等待' },
    examples: { audio: { ...notebook, requestId: 'book-006' }, slides: { ...notebook, requestId: 'book-007', format: 'pptx' },
      report: { ...notebook, requestId: 'book-report', instructions: '整理成学习报告' },
      video: { ...notebook, requestId: 'book-video', download: false }, mindMap: { ...notebook, requestId: 'book-map' },
      infographic: { ...notebook, requestId: 'book-graphic' },
      quiz: { ...notebook, requestId: 'book-quiz' }, flashcards: { ...notebook, requestId: 'book-cards' },
      reviseSlide: { ...notebook, requestId: 'book-revise', artifactId: 'example-slides', page: 2, instructions: '突出标题' },
      downloadAll: { ...notebook, limit: 10 }, list: notebook, get: { ...notebook, artifactId: 'example-product' } },
  },
  'test.echo': {
    time: '立刻完成，不耗额度，适合先验证环境。',
    ids: 'run 直接给出结果；返回的 id 是任务号，可用 get <任务号> 再查。',
    examples: { echo: { text: '你好' } },
  },
  'aistudio.generate': {
    time: '简单问题约 15 秒（开网页占大半），思考档位高或联网搜索时可能 1–2 分钟，最多等 10 分钟。',
    ids: '每次都是新对话，不能接着聊；返回的 id 是任务号。',
    fields: { prompt: '要 AI Studio 做什么，最多 10 万字符', model: '模型，默认 gemini-4-hydrogen；gemini-4-carbon 要 Ultra 账号，没有这样的账号时报错，不发送',
      systemInstruction: '系统指令：对整个回答的要求，如语气、语言、角色，最多 10 万字符；不填就是没有',
      temperature: '温度，0 到 2，步长 0.05，越高越发散；不填用默认的 1。模型没有这项时报错，不发送',
      files: '要分析的本机文件，绝对路径。单个最多 100 MB，PDF 最多 50 MB；会存进账号的 Google Drive。本人要先在网页上同意一次上传声明',
      outputSchema: '要求按这个 JSON schema 回答，最外层必须是 object；解析好的结果在 result.data，解析不了时是 null，原文仍在 result.text' },
    examples: { generate: { requestId: 'studio-001', prompt: '用三句话解释什么是二分查找', thinking: 'low' } },
  },
  'aistudio.video': {
    time: '10 秒 360p 的视频约生成 25 秒，另加开网页和下载；分辨率更高的没有试成过，最多等 10 分钟。',
    ids: '视频文件路径在 result.artifacts，实际时长和尺寸在 result.durationMs、result.width、result.height。返回的 id 是任务号，不能凭它再取一次视频。',
    fields: {
      prompt: '视频内容，最多 1 万字符。镜头、声音、参考图怎么用都写在这里',
      images: '参考图，本机 PNG、JPEG 或 WebP 的绝对路径，单个最多 100 MB；会存进账号的 Google Drive。本人要先在网页上同意一次上传声明',
      durationSeconds: '时长（秒），可以不填。在网页上改过时长的到 2026-12-23 一次都没有出片，所以只收页面默认的 10',
      aspectRatio: '宽:高，不填由页面自动定',
      resolution: '分辨率，默认 360p',
      model: '模型，目前只有这一个',
    },
    examples: { video: { requestId: 'video-001', prompt: '清晨的池塘上漂着一只红色纸船，水声轻柔，一镜到底' } },
  },
  'aistudio.speech': {
    time: '短句约 20 秒，开网页占大半；声音和台词越多越久，最多等 10 分钟。',
    ids: '音频文件路径在 result.artifacts，时长在 result.durationMs。返回的 id 是任务号。',
    fields: {
      text: '一个人读的文字，最多 8000 字符。一次最多出约 11 分钟音频，中文约 3000 字。可以在文字里插英文标记，如 `<sigh>`',
      voice: '声音名，如 Kore、Puck，不填用页面默认的；名单见 docs/aistudio.md',
      style: '说话风格，只能从这五种里选',
      speakers: '对话的两个说话人，每项 {"name","voice","style"}，后两个可不填；和 turns 一起用',
      turns: '对话的每一句，每项 {"speaker","text","style"}，speaker 填 speakers 里的 name，合计最多 8000 字符',
      model: '模型，默认 gemini-3.8-flash-tts',
    },
    examples: { speech: { requestId: 'speech-001', text: '你好，欢迎收听今天的节目。', voice: 'Kore', style: 'friendly' } },
  },
  'aistudio.music': {
    time: '45 秒的曲子约 1 分钟，越长越久，最多等 10 分钟。',
    ids: '音频文件路径在 result.artifacts，时长在 result.durationMs。返回的 id 是任务号。',
    fields: {
      prompt: '音乐描述，最多 1 万字符。时长、速度、歌词、“纯音乐，不要人声”都写在这里，页面没有单独的设置；和 sections 二选一',
      sections: '分段编曲，每项 {"type","startSeconds","endSeconds","intensity","description"}：type 只能是 intro / verse / chorus / bridge / outro / build，intensity 是 1–10 的强度，不填为 5；和 prompt 二选一。lyria-4 不支持',
      model: '模型，默认 lyria-4',
    },
    examples: { music: { requestId: 'music-001', prompt: '温暖的钢琴独奏，C 大调，每分钟 70 拍，纯音乐，不要人声，约 45 秒' } },
  },
  'aistudio.transcribe': {
    time: '17 分钟的音频转写用了 40–80 秒，另加开网页和上传的时间。8 小时的音频没有实际转写过。',
    ids: '全文在 result.text，分段在 result.segments，文件路径在 result.artifacts；有 result.cutOff 说明后面可能没转完。返回的 id 是任务号。',
    fields: {
      file: '要转写的本机音频，绝对路径。支持 wav、mp3、m4a、aac、aiff、flac、ogg、opus，单个最大 2 GB，最长 8 小时；会存进账号的 Google Drive。本人要先在网页上同意一次上传声明。视频要先抽出音轨',
      languages: '音频里的语言，用页面上的英文名，如 ["Chinese (Simplified)","English"]，名单见 docs/aistudio.md；不填自动识别',
      speakers: '区分说话人，默认 false。打开时音频最长 15 分钟、最多 8 人',
      wordTimestamps: '逐词时间戳，存在 words.json。不填时音频 10 分钟以内才开：它占模型的输出上限，长音频开了容易转不完。没开就没有任何时间，只有文字',
      model: '模型，默认 gemini-3.5-transcribe',
    },
    examples: { transcribe: { requestId: 'transcribe-001', file: 'D:/录音/会议.mp3', speakers: true } },
  },
  'aistudio.image': {
    time: '约 30 秒，开网页占一半；分辨率越高、附图越多越久，最多等 10 分钟。',
    ids: '图片文件路径和宽高在 result.artifacts，模型附带的话在 result.text。每次都是新对话，要接着改就把上次的成品放进 files。返回的 id 是任务号。',
    fields: {
      prompt: '要画什么；附了图片就写要怎么改，最多 10 万字符',
      files: '要改、要融合或当参考的本机图片，PNG、JPEG 或 WebP 的绝对路径，单个最多 100 MB；会存进账号的 Google Drive。本人要先在网页上同意一次上传声明',
      model: '模型，默认 gemini-nano-banana-3',
      aspectRatio: '宽:高，不填由模型定（改图一般跟原图）。gemini-3-pro-image 没有 4:1、1:4、8:1、1:8',
      resolution: '分辨率，不填用页面默认。各模型有哪些见 docs/aistudio.md，选了没有的会报错并列出支持的',
      background: '背景，只有 gemini-nano-banana-3 能选 opaque 和 transparent',
      webSearch: '画之前联网查资料，不填就是关',
    },
    examples: { image: { requestId: 'studio-image-001', prompt: '一只在窗台上睡觉的橘猫，水彩风', aspectRatio: '16:9', resolution: '1K' } },
  },
  'aimode.search': {
    time: '提问实测简单问题约 10 秒，要给来源的问题或选 Neon 约 40 秒，最长等 3 分钟回答；get 实测几秒。',
    ids: '回答在 result.text，链接在 result.sources（可能是空的），实际用的账号在 result.accountId。每次提问都是新对话，不能追问；返回的 id 是任务号，result.conversationId 是 Google 那边这条对话的标识。'
      + 'get 的 conversationId 就是它（历史记录地址里的 mtid），只读、不排队。',
    fields: { query: '要问的问题，最多 8000 字符', model: '页面上的模型。不填不碰选择器，页面默认 Hydrogen',
      conversationId: 'AI Mode 对话标识', accountId: '账号别名；get 在开通了多个账号时必填' },
    examples: { search: { requestId: 'aimode-001', query: '光合作用的主要产物是什么' },
      model: { requestId: 'aimode-002', query: '潮汐是怎样形成的？请附上可查证的来源链接', model: 'Neon' },
      get: { requestId: 'aimode-003', operation: 'get', conversationId: '<result.conversationId>', accountId: '<result.accountId>' } },
  },
  'flowmusic.song': {
    time: '实测一首 20 秒左右的纯音乐约 30–60 秒，最多等 7 分钟；remix 实测约 38 秒；get 几秒；stems 实测约 20 秒，按编号取回约 3 秒。',
    ids: '音频在 result.artifacts，时长在 result.durationSeconds，扣了多少积分在 result.creditsSpent、还剩多少在 result.creditsLeft。'
      + '返回的 id 是任务号，result.clipId 是 Flow Music 那边这首歌的编号，result.conversationId 是那条对话的编号；'
      + 'get 用它们任一取回，只读、不扣积分。'
      + 'remix、extend 和 replace 的原曲编号在 result.sourceClipId，按新对话流水报 tokensSpent 和 creditsSpent；结果不明用 get 取回。'
      + 'stems 的四条音轨在 result.stems 和 result.artifacts（都是 M4A），拆分本身不扣积分；'
      + '结果不明时用 result.conversationId 配 operation=stems 取回，不要重发。',
    fields: { prompt: '要什么样的音乐或怎样改编原曲。Flow Music 没有时长、曲风的表单，全写在这里，写了不保证',
      lyrics: '歌词，随提示词交给 Flow Music 的制作人，通常照用但不保证逐字；和 instrumental 不能同时填',
      instrumental: '纯音乐，不要人声', title: '想要的歌名，不保证照用',
      model: '默认 lyria-4，remix、extend、replace 只用 lyria-4；create 也可选 lyria-3.5', format: '存成 wav（默认，Flow Music 的无损原件）或 m4a',
      waitSeconds: '最多等多久，60 到 900 秒，默认 420',
      addSeconds: '从曲尾延长 1–164 秒，实际过渡区间和时长由模型调整，见 result.edit',
      startSeconds: '替换起点，原曲内的整数秒',
      endSeconds: '替换终点，原曲内的整数秒，与起点相隔至少 2 秒，不能覆盖整曲',
      tracks: '只要其中几条音轨：vocals、drums、bass、other；不填四条都取',
      accountId: '账号别名，remix、extend、replace 必填原曲所属账号，其他操作可留空让服务选号', clipId: 'result.clipId，remix、extend、replace 填原曲编号', conversationId: 'result.conversationId（结果不明时错误信息里也有）' },
    examples: { create: { requestId: 'flowmusic-001', prompt: '安静的独奏钢琴小品，大约 20 秒', instrumental: true },
      remix: { requestId: 'flowmusic-004', operation: 'remix', accountId: '<result.accountId>',
        clipId: '<result.clipId>', prompt: '保留旋律，改成轻柔的木琴独奏，生成一个新版本' },
      extend: { requestId: 'flowmusic-005', operation: 'extend', accountId: '<result.accountId>',
        clipId: '<result.clipId>', addSeconds: 10, prompt: '延续器乐旋律，轻柔收尾' },
      replace: { requestId: 'flowmusic-006', operation: 'replace', accountId: '<result.accountId>',
        clipId: '<result.clipId>', startSeconds: 12, endSeconds: 22, prompt: '把选中段落换成钟琴独奏' },
      get: { requestId: 'flowmusic-002', operation: 'get', clipId: '<result.clipId>' },
      stems: { requestId: 'flowmusic-003', operation: 'stems', clipId: '<result.clipId>', tracks: ['vocals', 'other'] } },
  },
  'flow.video': {
    time: '实测 3 秒 360p 从提交到成片约 1–2 分钟（含开网页、等智能体回话和下载），最多等 15 分钟。',
    ids: '成片在 result.artifacts（MP4，带每件的 mediaId、页面显示的分辨率和时长）。'
      + '扣了多少点看 result.creditsCharged（发送前后各读一次余额算出来的），Flow 自己报的价在 result.creditsQuoted。'
      + '返回的 id 是任务号；result.projectId 是 Flow 里为这次新建的项目。',
    fields: {
      prompt: '视频内容，镜头和声音也写在这里，最多 1 万字符',
      model: '模型，默认 omni-1.2-flash；veo-3.1-lite 按段计价（Ultra 5 点、Pro 10 点），不收时长和分辨率',
      durationSeconds: '时长（秒），3 到 15，不填 5；11 秒起只有 Ultra 账号能用，没有这样的账号时发送前就拒绝',
      resolution: '分辨率，不填 360p。360p 约 1 点/秒，720p 约 3 点/秒',
      aspectRatio: '宽:高，默认 16:9；在智能体的默认设置里设好再发，发送后核对它复述的参数',
      count: '这次生成几段，1 到 4，默认 1；点数按段数乘',
      referenceImages: '参考图，本机 PNG/JPEG/WebP 的绝对路径，最多 3 张，每张 20 MB 以内；会上传到这个账号的 Flow 素材库。'
        + '不能与首尾帧混用。Veo 普通参考只支持 8 秒',
      firstFrame: '首帧图绝对路径，同参考图格式和上传规则。智能体复述位置后才批准，不保证锁帧',
      lastFrame: '尾帧图绝对路径，必须搭配 firstFrame，规则同首帧',
      maxCredits: '最多花多少点，默认 30。Flow 弹出的确认框里写明要消耗多少点，超过上限就按拒绝，不花点',
    },
    examples: { video: { requestId: 'flow-video-001', prompt: '清晨的池塘上漂着一只红色纸船，水声轻柔', durationSeconds: 3, resolution: '360p', maxCredits: 5 } },
  },
  'flow.upscale': {
    time: '实测 3 秒片到 1080p 约 1 分钟（含开网页和下载），最多等 15 分钟。',
    ids: '成片在 result.artifacts（MP4，带从文件本身读出的宽高和时长）。放大不改原作品，是另存一份。'
      + 'result.creditsQuoted 是 Flow 在菜单里写明的点数，result.creditsCharged 是发送前后各读一次余额算出来的。',
    fields: {
      projectId: '作品所在的 Flow 项目编号，取自 flow.video 结果里的 projectId',
      mediaId: '作品编号，取自 flow.video 结果 artifacts 里的 mediaId',
      accountId: '做出这件作品的账号，必填：放大只能在同一个账号里做',
      resolution: '放大到哪一档（720p/1080p/2K/4K），不填用这件作品能用的最便宜、最小的那一档；4K 只有 Ultra 有',
      maxCredits: '最多花多少点，默认 60。到 1080p 通常 0 点，4K 是 50 点；菜单里写明的点数超过上限就不按，不花点',
    },
    examples: { upscale: { requestId: 'flow-upscale-001', accountId: 'personal',
      projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002',
      resolution: '1080p', maxCredits: 0 } },
  },
  'flow.edit': {
    time: '实测 3 秒片改一次约 1 分半（含开网页、等智能体回话和下载），最多等 15 分钟。',
    ids: '成品在 result.artifacts（MP4，带从文件本身读出的宽高和时长）。'
      + 'Flow 不另存一件新作品，而是给原作品加一个版本：artifacts[0].mediaId 和 sourceMediaId 是同一个，'
      + 'result.versions 是改完以后这件作品有几个版本，老版本留在 Flow 编辑器的历史记录里。'
      + 'result.creditsQuoted 是智能体确认框里报的点数，result.creditsCharged 是发送前后各读一次余额算出来的。',
    fields: {
      projectId: '作品所在的 Flow 项目编号，取自 flow.video 结果里的 projectId',
      mediaId: '作品编号，取自 flow.video 结果 artifacts 里的 mediaId',
      accountId: '做出这件作品的账号，必填：只能在同一个账号里改',
      prompt: '要怎么改这段视频，最多 1 万字符',
      model: '模型，只收 omni-1.2-flash（默认）；veo-3.1-lite 按段计价、改片没实测过，暂不收',
      durationSeconds: '改出来的新片多长（秒），3 到 15，不填跟着原片走；11 秒起只有 Ultra 账号能用',
      maxCredits: '最多花多少点，默认 30。改片按 3 点/秒估，发送前先比一次；'
        + '智能体确认框里写明要消耗多少点，超过上限就按拒绝，不花点',
    },
    examples: { edit: { requestId: 'flow-edit-001', accountId: 'personal',
      projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002',
      prompt: '把杯子换成深蓝色的，其余画面和镜头保持不变', durationSeconds: 3, maxCredits: 12 } },
  },
  'flow.extend': {
    time: '实测 3 秒片延长 3 秒约 1 分半（含开网页和下载），最多等 15 分钟。',
    ids: '同 flow.edit：加的是同一件作品的新版本，不是新作品。result.sourceDurationShown 是改之前'
      + '编辑器上显示的总时长，artifacts[0].durationShown 是改之后的。',
    fields: {
      projectId: '作品所在的 Flow 项目编号',
      mediaId: '作品编号',
      accountId: '做出这件作品的账号，必填',
      prompt: '延长出来的那几秒里要发生什么，最多 1 万字符',
      model: '模型，只收 omni-1.2-flash（默认）；veo-3.1-lite 按段计价、改片没实测过，暂不收',
      durationSeconds: '往后延长几秒，3 到 10（Flow 自己给的档），不填 4',
      maxCredits: '最多花多少点，默认 30。同 flow.edit',
    },
    examples: { extend: { requestId: 'flow-extend-001', accountId: 'personal',
      projectId: '00000000-0000-4000-8000-000000000001', mediaId: '00000000-0000-4000-8000-000000000002',
      prompt: '纸船继续向画面右侧漂走，镜头保持不动', durationSeconds: 3, maxCredits: 12 } },
  },
  'flow.image': {
    time: '实测约 30 秒到 1 分半（含开网页和下载）。',
    ids: '图片在 result.artifacts（带宽高和 mediaId）。不花 Flow 点数，走 Flow 单独的每日图片额度；'
      + 'result.creditsCharged 正常是 0，用来核对确实没扣点。',
    fields: {
      prompt: '画面内容，最多 1 万字符',
      model: '模型，默认 nano-banana-3',
      referenceImages: '本机 PNG/JPEG/WebP 绝对路径，最多 3 张，每张 20 MB 以内，会上传到 Flow 素材库',
      aspectRatio: '宽:高，默认 16:9，可选 8:1、4:1、21:9、16:9、3:2、4:3、5:4、1:8、1:4、9:16、2:3、3:4、4:5、1:1',
      resolution: '分辨率，1K 或 2K，默认 1K',
      thinking: '思考等级 low/medium/high，不填用页面上的默认档',
    },
    examples: { image: { requestId: 'flow-image-001', prompt: '一只在窗台上打盹的橘猫，水彩风', aspectRatio: '16:9', resolution: '1K' } },
  },
  'gemini.chat': {
    time: '10–60 秒。',
    ids: '续聊：conversationId 填上次的 result.conversationId，expectedTurnId 填上次的 result.turnId。',
    examples: {
      new: { requestId: 'chat-001', prompt: '用一句话介绍你自己' },
      continue: { requestId: 'chat-002', conversationId: '<result.conversationId>', expectedTurnId: '<result.turnId>', prompt: '再详细一点' },
    },
  },
  'gemini.search': {
    time: '10–20 秒。',
    ids: '回答在 result.text，链接在 result.sources。',
    examples: { search: { requestId: 'search-001', query: 'Windows 11 最新正式版版本号' } },
  },
  'gemini.research': {
    time: '2–10 分钟，个别超过半小时，最多等 60 分钟。run 会自动确认计划并等到报告完成；到点还没完成时任务是 interrupted（不是完成）。',
    ids: 'get、status、followUp 的 researchId 填 result.researchId（还在跑时看 progress.researchId），不是任务号。报告在 result.reportText。',
    examples: {
      run: { requestId: 'research-001', topic: '2026 年 Windows 11 功能更新摘要' },
      followUp: { requestId: 'research-002', researchId: '<result.researchId>', expectedTurnId: '<result.turnId>', prompt: '列出三个要点' },
      status: { researchId: '<result.researchId>' },
      get: { researchId: '<result.researchId>' },
    },
  },
  'gemini.analyze': {
    time: '实测约 30 秒。',
    ids: 'followUp 的 conversationId、expectedTurnId 取上次的 result.conversationId、result.turnId，并再给一次同一组文件。',
    fields: { inputRefs: fileMeaning },
    examples: {
      analyze: { requestId: 'analyze-001', prompt: '总结这份文件', inputRefs: ['C:\\work\\notes.txt'] },
      followUp: { requestId: 'analyze-002', conversationId: '<result.conversationId>', expectedTurnId: '<result.turnId>',
        prompt: '把第二点展开', inputRefs: ['C:\\work\\notes.txt'] },
    },
  },
  'gemini.image': {
    time: '约 45 秒。',
    ids: '图片文件路径在 result.artifacts。改图或融合前，先用 node src/assets-cli.js import <账号> <文件> 导入素材拿到 ref。要重新下载时用 get，imageId 填结果的 result.imageId（取件失败时看报错或 progress.imageId）。',
    fields: { aspectRatio: '宽:高，不填由 Gemini 自己定', size: '分辨率档位，不填由 Gemini 自己定' },
    examples: {
      generate: { requestId: 'image-001', prompt: '一只在窗台上睡觉的橘猫，水彩风', aspectRatio: '16:9', size: '2K' },
      edit: { requestId: 'image-002', imageRef: '<素材 ref>', prompt: '把背景换成夜晚' },
      blend: { requestId: 'image-003', imageRefs: ['<素材 ref 1>', '<素材 ref 2>'], prompt: '把两张图融合成一张海报' },
      get: { imageId: '<result.imageId>' },
    },
  },
  'gemini.video': {
    time: '75–105 秒，最多等 10 分钟。',
    ids: '参考图先用 node src/assets-cli.js import <账号> <文件> 导入，拿到 ref。get 的 videoId 填结果的 result.videoId（任务 interrupted 时看 progress.videoId，服务也会在后台继续取回），只回读，不重新生成。',
    fields: { aspectRatio: '宽:高，默认 16:9', durationSeconds: '时长（秒），只能是 10（默认）或 15；15 只有 Ultra 账号能做',
      imageRefs: '参考图的素材引用数组，1–10 张，合计 40 MiB' },
    examples: {
      generate: { requestId: 'video-001', prompt: '海浪拍打礁石' },
      get: { videoId: '<result.videoId>' },
    },
  },
  'gemini.music': {
    time: '90–100 秒，最多等 10 分钟。成品是 MP3。',
    ids: 'get 的 musicId 填结果的 result.musicId（任务 interrupted 时看 progress.musicId，服务也会在后台继续取回），只回读，不重新生成。',
    examples: {
      song: { requestId: 'music-001', prompt: '一首关于秋天的短歌' },
      instrumental: { requestId: 'music-002', prompt: '一段轻松的钢琴曲', length: 'short' },
      get: { musicId: '<result.musicId>' },
    },
  },
  'gemini.podcast': {
    time: '最多等 15 分钟，超过通常已经失败；Google 端成功率低，本机正式服务目前关闭了它。',
    ids: 'generate 的 researchId 取做完的调研结果；get 的 podcastId 取结果或 progress 里的 podcastId。',
    examples: {
      generate: { requestId: 'podcast-001', researchId: '<调研的 result.researchId>' },
      get: { podcastId: '<result.podcastId>' },
    },
  },
  'gemini.canvas': {
    time: '约 30 秒。',
    ids: 'get 的 canvasId 填结果的 result.canvasId。正文在 result.content，文件路径在 result.artifacts。',
    fields: { kind: 'create 必填：document 文档、code 代码、app 网页应用' },
    examples: {
      create: { requestId: 'canvas-001', kind: 'app', prompt: '一个单文件网页计数器' },
      get: { canvasId: '<result.canvasId>' },
    },
  },
  'gemini.slides': {
    time: '约 25 秒，页数多时更久。交付画布源码，不是 PPTX 或 PDF。',
    ids: 'get 的 presentationId 填结果的 result.presentationId。',
    examples: {
      create: { requestId: 'slides-001', prompt: '三页：本周工作总结', slideCount: 3 },
      get: { presentationId: '<result.presentationId>' },
    },
  },
  'gemini.learning': {
    time: '20–70 秒，故事书更久。',
    ids: '题目、卡片和故事页直接在结果里。要重新取时用 get，learningId 填结果的 result.learningId（取件失败时看报错或 progress.learningId）。',
    examples: {
      storybook: { requestId: 'story-001', prompt: '小刺猬学过马路', pageCount: 3 },
      quiz: { requestId: 'quiz-001', prompt: '光合作用基础', questionCount: 5 },
      flashcards: { requestId: 'cards-001', prompt: '常见 HTTP 状态码', cardCount: 5 },
      get: { learningId: '<result.learningId>' },
    },
  },
  'gemini.agent': {
    time: '没有统计。start 需要先用 consent-cli.js 做一次本地授权（见 docs/consent.md）。',
    ids: 'status、get 的 agentId 填结果的 result.agentId。',
    examples: {
      start: { requestId: 'agent-001', goal: '整理三款降噪耳机的公开参数' },
      status: { agentId: '<result.agentId>' },
      get: { agentId: '<result.agentId>' },
    },
  },
  'gemini.schedule': {
    time: '没有统计。新建、修改、暂停、恢复、删除需要先用 consent-cli.js 做一次本地授权（见 docs/consent.md）；新建还要账号已关联 Google Tasks。',
    ids: 'scheduleId 取创建结果或 list 结果；expectedVersionId 取最近一次结果的 versionId。list 和 create 必须填 accountId（node src/accounts-cli.js list 查别名）。',
    fields: { accountId: '账号别名；create、list 必填', kind: '直连账号只支持 chat（提醒）' },
    examples: {
      create: { requestId: 'schedule-001', accountId: '<账号别名>', kind: 'chat', prompt: '提醒我交周报',
        timing: { mode: 'once', runAt: '2027-01-05T09:00:00+08:00' } },
      list: { accountId: '<账号别名>' },
      get: { scheduleId: '<scheduleId>' },
      update: { requestId: 'schedule-002', scheduleId: '<scheduleId>', expectedVersionId: '<versionId>',
        changes: { title: '交周报', timing: { mode: 'weekly', localTime: '09:00', weekdays: [5] } } },
      pause: { requestId: 'schedule-003', scheduleId: '<scheduleId>', expectedVersionId: '<versionId>' },
      resume: { requestId: 'schedule-004', scheduleId: '<scheduleId>', expectedVersionId: '<versionId>' },
      delete: { requestId: 'schedule-005', scheduleId: '<scheduleId>', expectedVersionId: '<versionId>' },
    },
  },
};

export const toolNames = [echoTool.name, ...definitions.map(item => item.name), ...studioTools.map(tool => tool.name),
  ...aiModeTools.map(tool => tool.name), ...flowMusicTools.map(tool => tool.name),
  ...flowTools.map(tool => tool.name), ...notebookTools.map(tool => tool.name)];

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

// The closest tool to a mistyped name: chat, gemini_chat and gemini.chatt all mean gemini.chat.
export function suggestTool(name) {
  const wanted = String(name).toLowerCase().replaceAll('_', '.');
  let best;
  let score = 3;
  for (const candidate of toolNames) {
    const short = candidate.slice(candidate.indexOf('.') + 1);
    const found = wanted === candidate || wanted === short ? 0
      : Math.min(distance(wanted, candidate), short.length > 3 ? distance(wanted, short) : 3);
    if (found < score) [best, score] = [candidate, found];
  }
  return best;
}

export function unknownTool(name) {
  const near = suggestTool(name);
  return `没有工具 ${name}。${near ? `是不是 ${near}？` : ''}\n可用的工具名：${toolNames.join('、')}`;
}

function typeText(json) {
  if (json.oneOf?.every(option => option.type === 'object')) return '对象';
  if (json.const !== undefined) return '只能是 ' + json.const;
  if (json.enum) return '只能是 ' + json.enum.join(' / ');
  if (json.type === 'integer' || json.type === 'number') {
    const min = json.exclusiveMinimum !== undefined ? json.exclusiveMinimum + 1 : json.minimum;
    const bounded = value => value !== undefined && Math.abs(value) < Number.MAX_SAFE_INTEGER;
    const range = bounded(min) && bounded(json.maximum) ? `，${min}–${json.maximum}`
      : bounded(min) ? `，≥${min}` : '';
    return (json.type === 'integer' ? '整数' : '数字') + range;
  }
  if (json.type === 'boolean') return 'true / false';
  if (json.type === 'array') {
    const size = json.maxItems !== undefined && json.minItems === json.maxItems ? `，正好 ${json.maxItems} 项`
      : json.maxItems !== undefined ? `，${json.minItems ?? 0}–${json.maxItems} 项` : '';
    return `数组（每项${typeText(json.items ?? {})}${size}）`;
  }
  if (json.type === 'object') return '对象';
  return json.type === 'string' ? '文本' : '任意 JSON 值';
}

const fieldText = schema => typeText(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));

// Every operation of a tool as the command line can use it with the subscription accounts.
export function operationsFor(name) {
  if (single.has(name)) {
    const { tool, operation } = single.get(name);
    return [{ name: operation, supported: true, shape: tool.inputSchema.shape }];
  }
  const own = [...notebookTools, ...aiModeTools, ...flowMusicTools].find(tool => tool.name === name);
  const definition = own ?? definitions.find(item => item.name === name);
  const direct = own ? own.operations : directOperations[name] ?? [];
  return definition.operations.map(operation => ({
    name: operation,
    supported: direct.includes(operation),
    ...definition.viewOf(operation, { direct }),
  }));
}

// The examples are written once, with Windows paths, and that is how the field page prints
// them. Everything else gets them with the paths of the system it runs on.
function pageExample(name, operation) {
  const fields = guides[name].examples[operation];
  return fields && (single.has(name) ? fields : { operation, ...fields });
}

const native = value => typeof value === 'string' ? (/^[A-Za-z]:[\\/]/.test(value) ? samplePath(value) : value)
  : Array.isArray(value) ? value.map(native)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, native(item)]))
      : value;

export function exampleInput(name, operation) {
  return native(pageExample(name, operation));
}

function split(shape) {
  const entries = Object.entries(shape);
  return {
    required: entries.filter(([, schema]) => !schema.isOptional()),
    optional: entries.filter(([, schema]) => schema.isOptional()),
  };
}

const meaning = (name, field) => guides[name].fields?.[field] ?? meanings[field] ?? '';

const command = (name, input) => `'${JSON.stringify(input)}' | node src/main.js run ${name} - --wait`;

const encodingLines = [
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)      # 发中文必须；PowerShell 5.1 每个新窗口执行一次',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8        # 要用变量接住输出或接 ConvertFrom-Json 时再加',
];

function describe(name) {
  return single.get(name)?.description
    ?? [...notebookTools, ...aiModeTools, ...flowMusicTools, ...definitions].find(item => item.name === name).description;
}

export function helpText(name, operation) {
  const all = operationsFor(name);
  const chosen = operation === undefined ? all : all.filter(item => item.name === operation);
  if (!chosen.length) throw new Error(`${name} 没有操作 ${operation}。可用操作：${all.map(item => item.name).join('、')}`);
  const lines = [`${name}：${describe(name)}`, `耗时：${guides[name].time}`, `ID：${guides[name].ids}`];
  for (const item of chosen) {
    lines.push('', single.has(name) ? '参数' : `操作 ${item.name}${item.supported ? '' : `（${unsupported}）`}`);
    const { required, optional } = split(item.shape);
    for (const [label, entries] of [['必填', required], ['可选', optional]]) {
      if (!entries.length) continue;
      lines.push(`  ${label}：`);
      for (const [field, schema] of entries) {
        lines.push(`    ${field}（${fieldText(schema)}）${meaning(name, field) && ' ' + meaning(name, field)}`);
      }
    }
    if (item.note) lines.push(`  注意：${item.note}`);
    const input = item.supported && exampleInput(name, item.name);
    if (input) lines.push('  示例（在项目目录里执行）：', '    ' + command(name, input));
  }
  // Only a Windows console needs to be told to send and show UTF-8.
  lines.push('', ...(windows ? ['PowerShell 里先执行：', ...encodingLines.map(line => '  ' + line)] : []),
    '--wait 会一直等到出结果；不加则先返回任务号 id，之后用 node src/main.js get <任务号> --wait 查。');
  return lines.join('\n');
}

const cell = value => String(value).replaceAll('|', '\\|');

export function renderMarkdown() {
  const lines = [
    '# 各工具的字段和示例',
    '',
    '本页由 `src/cli-help.js` 生成（`node src/cli-help.js`），不要手改。命令行里 `node src/main.js help <工具名> [操作]` 给出同样的内容。',
    '上手步骤见[服务已经在运行，怎么用 CLI](cli-quickstart.md)。',
    '',
    '示例在项目目录里执行，PowerShell 5.1、7 和 Git Bash 通用。PowerShell 里先执行：',
    '',
    '```powershell',
    ...encodingLines,
    '```',
    '',
    '- `requestId` 每个新请求换一个。照抄示例第二次执行，拿到的是上一次的任务；换了内容没换号会报 `Conflicting request ID`。',
    '- 两种 `get` 不一样：`node src/main.js get <任务号>` 用 `run` 返回的 `id` 查任务；工具的 `get` 操作用对象 ID（`videoId`、`canvasId` 等）让服务回读 Gemini 上的成品。',
    '- 下面的字段是本机订阅直连账号实际接受的。',
  ];
  for (const name of toolNames) {
    const all = operationsFor(name);
    lines.push('', `## ${name}`, '', `${describe(name)}耗时：${guides[name].time}`, '', guides[name].ids, '');
    lines.push('| 操作 | 必填 | 可选 |', '| --- | --- | --- |');
    const fields = new Map();
    for (const item of all.filter(item => item.supported)) {
      const { required, optional } = split(item.shape);
      const names = entries => entries.map(([field]) => `\`${field}\``).join('、') || '无';
      lines.push(`| \`${single.has(name) ? 'run' : item.name}\` | ${names(required)} | ${names(optional)} |`);
      for (const [field, schema] of [...required, ...optional]) {
        if (field === 'operation') continue;
        const text = fieldText(schema);
        const seen = fields.get(field) ?? new Set();
        fields.set(field, seen.add(text));
      }
    }
    lines.push('', '| 字段 | 取值 | 说明 |', '| --- | --- | --- |');
    for (const [field, types] of fields) {
      lines.push(`| \`${field}\` | ${cell([...types].join('；'))} | ${cell(meaning(name, field))} |`);
    }
    const notes = all.filter(item => item.supported && item.note);
    if (notes.length) lines.push('', ...notes.map(item => `- \`${item.name}\`：${item.note}`));
    lines.push('', '```powershell');
    for (const item of all.filter(item => item.supported)) {
      const input = pageExample(name, item.name);
      if (input) lines.push(command(name, input));
    }
    lines.push('```');
    const refused = all.filter(item => !item.supported);
    if (refused.length) {
      lines.push('', `${unsupported}：${refused.map(item => `\`${item.name}\``).join('、')}。`);
    }
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  writeFileSync(fileURLToPath(new URL('../docs/cli-tools.md', import.meta.url)), renderMarkdown());
}
