import { z } from 'zod';
import { published as attachments, widened } from './attachment-types.js';
import { imageAspects, imageSizes, maxVideoImages, musicLengths, videoSeconds } from './media-options.js';
import { published as modelNames } from './model-names.js';

const text = z.string().min(1).refine(value => value.trim().length > 0, '不能为空白');
const positive = z.number().int().positive();
const requestId = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const date = z.iso.date();
const instant = z.iso.datetime({ offset: true });
const choice = (...values) => z.enum(values);
const unique = (item, key = value => value) => z.array(item).refine(
  values => new Set(values.map(key)).size === values.length, '数组元素不能重复',
);
const refs = unique(text);
const sourceRefs = unique(z.strictObject({
  connectorId: text,
  sourceId: text,
  scope: text.optional(),
}), value => JSON.stringify([value.connectorId, value.sourceId, value.scope]));
const domain = text.refine(value => /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(value), '请输入域名');
const domains = unique(domain, value => value.toLowerCase());
const ratio = text.refine(value => /^\d+:\d+$/.test(value) && value.split(':').every(part => Number(part) > 0), '请输入正数宽高比');
const timeRange = z.strictObject({
  startMs: z.number().int().nonnegative(),
  endMs: positive,
}).refine(value => value.startMs < value.endMs, '起点必须早于终点');
const ageRange = text.refine(value => {
  if (!/^\d+-\d+$/.test(value)) return false;
  const [min, max] = value.split('-').map(Number);
  return Number.isSafeInteger(min) && Number.isSafeInteger(max) && min > 0 && min <= max;
}, '请输入有效年龄范围，如 8-10');

const opt = fields => Object.fromEntries(Object.entries(fields).map(([key, schema]) => [key, schema.optional()]));
const materials = opt({ inputRefs: refs, sourceRefs });
const modelLanguage = opt({ model: text, language: text });
const version = { expectedVersionId: text };
const pagination = opt({ cursor: text, limit: positive });
const issue = (ctx, field, message) => ctx.addIssue({ code: 'custom', path: [field], message });
function requireMaterials(value, ctx) {
  if (!value.inputRefs?.length && !value.sourceRefs?.length) {
    issue(ctx, 'inputRefs', '至少提供一项素材或来源');
  }
}
function ordered(value, ctx, from, to) {
  if (value[from] !== undefined && value[to] !== undefined && value[from] > value[to]) {
    issue(ctx, to, '结束时间不能早于开始时间');
  }
}
function onlyFields(value, ctx, fields) {
  for (const field of fields) {
    if (value[field] !== undefined) issue(ctx, field, '当前模式不允许该字段');
  }
}
// Never left to the server: Google would take the exit IP's zone.
const timeZone = text.refine(value => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return !/^[+-]/.test(value);
  } catch {
    return false;
  }
}, '请输入 IANA 时区').default('Asia/Shanghai');
const anyMinute = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
// The web client offers quarter hours for an hourly rule and whole hours for the rest.
const quarterMinutes = [0, 15, 30, 45];
const quarterHour = z.number().int().refine(value => quarterMinutes.includes(value), '分钟只能是 ' + quarterMinutes.join('、'));
const scheduleModes = ['once', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'];
// Per mode: what it must carry beyond the time of day. Everything else is refused.
const repeatNeeds = { hourly: ['minute'], daily: ['localTime'], weekly: ['localTime', 'weekdays'],
  monthly: ['localTime', 'dayOfMonth'], yearly: ['localTime', 'month', 'dayOfMonth'] };
const repeatFields = ['localTime', 'minute', 'weekdays', 'dayOfMonth', 'month'];
const timingShape = clock => ({
  timeZone,
  mode: choice(...scheduleModes),
  ...opt({
    runAt: instant,
    localTime: clock,
    startDate: date,
    endDate: date,
    weekdays: unique(z.number().int().min(1).max(7)).refine(values => values.length > 0),
    dayOfMonth: z.number().int().min(1).max(31),
    month: z.number().int().min(1).max(12),
    minute: quarterHour,
  }),
});
function timingRules(value, ctx) {
  if (value.mode === 'once') {
    onlyFields(value, ctx, ['startDate', 'endDate', ...repeatFields]);
    if (!value.runAt) {
      issue(ctx, 'runAt', '单次计划必须提供运行时间');
      return;
    }
    try {
      const offset = new Intl.DateTimeFormat('en', {
        timeZone: value.timeZone, timeZoneName: 'longOffset',
      }).formatToParts(new Date(value.runAt)).find(part => part.type === 'timeZoneName').value;
      const actual = value.runAt.endsWith('Z') ? '+00:00' : value.runAt.slice(-6);
      const expected = offset === 'GMT' ? '+00:00' : offset.slice(3);
      if (actual !== expected) issue(ctx, 'runAt', '时间偏移必须与指定时区一致');
    } catch {
      issue(ctx, 'runAt', '无法核对时间与时区');
    }
    return;
  }
  onlyFields(value, ctx, ['runAt']);
  const needed = repeatNeeds[value.mode];
  for (const field of needed) {
    if (value[field] === undefined) issue(ctx, field, '当前模式必须提供该字段');
  }
  onlyFields(value, ctx, repeatFields.filter(field => !needed.includes(field)));
  ordered(value, ctx, 'startDate', 'endDate');
}
const timing = z.strictObject(timingShape(anyMinute)).superRefine(timingRules);

const changes = z.strictObject(opt({
  title: text, prompt: text, timing, sourceRefs, allowedDomains: domains, constraints: text,
})).refine(value => Object.values(value).some(item => item !== undefined), '至少提供一个修改字段');

// Each operation has its own strict shape. The public schema remains a ZodObject
// for MCP serialization, with operation-specific constraints checked at parsing.
function op(fields, refine, query = false) {
  const shape = { accountId: text.optional(), requestId: query ? requestId.optional() : requestId, ...fields };
  return { shape, schema: z.strictObject(shape).superRefine(refine ?? (() => {})) };
}
const query = fields => op(fields, undefined, true);

// JSON Schema cannot express superRefine callbacks. Describe the selected
// operations' requirements so clients can construct a valid request.
const operationNotes = {
  'research.run': '自动确认计划并等到报告完成，通常 2–10 分钟，个别超过半小时，最多等 60 分钟；进行中的任务 progress 含 researchId；interrupted 表示结果未定（不是完成），用 get 或 status 回读，不要重发；计划生成了但调研没开始时任务是 failed',
  'research.followUp': 'expectedTurnId 取上次结果的 turnId',
  'image.get': '仅直连账号：imageId 取生成、改图或融合结果里的 result.imageId（取件失败时看报错或 progress.imageId），重新下载同一批图片，不重新生成；任务号和文件的 artifactId 不能用',
  'learning.get': '仅直连账号：learningId 取生成结果里的 result.learningId（取件失败时看报错或 progress.learningId），重新取件，不重新生成；任务号和文件的 artifactId 不能用',
  'canvas.get': 'canvasId 取结果里的 result.canvasId，不是任务号或文件的 artifactId',
  'slides.get': 'presentationId 取结果里的 result.presentationId，不是任务号或文件的 artifactId',
  'music.get': '直连账号按 musicId 回读成片，不重新生成；生成任务以 interrupted 结束时表示结果未定，服务会在后台继续只读回读，也可用 progress 里的 musicId 回读，不要重发',
  'video.get': '直连账号按 videoId 回读成片，不重新生成；生成任务以 interrupted 结束时表示结果未定，服务会在后台继续只读回读，也可用 progress 里的 videoId 回读，不要重发',
  'research.plan': 'review 默认；auto 须 authorizationId，禁止素材及来源；review 禁 authorizationId',
  get 'analyze.analyze'() {
    return widened()
      ? 'inputRefs/sourceRefs 至少一项非空；直连账号的 inputRefs 可直接填本机文件绝对路径'
      : 'inputRefs/sourceRefs 至少一项非空；直连账号只收一个 inputRefs，可直接填本机 TXT/PDF/PNG 绝对路径';
  },
  get 'analyze.followUp'() {
    return widened() ? '直连账号须再次给出同一组文件的 inputRefs' : '直连账号须再次给出同一个文件的 inputRefs';
  },
  'podcast.generate': 'researchId（本服务做过的调研，仅订阅直连）或 inputRefs/sourceRefs 至少一项；直连不接受其他选项，最多等 15 分钟，超过通常已经失败；interrupted 表示结果未定，服务会在后台继续只读回读，也可用 get 回读，不要重发',
  'agent.start': '直连账号最多等 30 分钟；interrupted 表示结果未定（不是完成），用 progress 里的 agentId 执行 get 或 status 回读，不要重发；直连账号停在需要确认的步骤时服务取消任务，结果是 failed',
  'image.edit': '编辑已有成品须 expectedVersionId',
  'image.blend': 'imageRefs 至少两项',
  'video.edit': '编辑已有成品须 expectedVersionId',
  'video.gif': 'generate 仅可用 imageRefs/videoRef/durationSeconds；edit 须 sourceRef，可用 timeRange/width/fps，已有成品须 expectedVersionId',
  'schedule.create': 'kind=chat 禁 allowedDomains/constraints；tasks 可用；timing=once 须 runAt，hourly 须 minute，其余周期须 localTime，weekly 须 weekdays，monthly 须 dayOfMonth，yearly 须 month/dayOfMonth，各模式专有字段互斥',
  'schedule.update': 'changes 至少一项且须适用已有计划类型；timing 模式字段互斥',
};

// What subscription (direct) accounts cannot take, per operation. This only narrows the
// published schema; admission and the providers keep their own checks.
const auto = z.literal('Auto').optional();
const oneFile = z.array(text).length(1);
const fileList = () => attachments.maxFiles > 1 ? z.array(text).min(1).max(attachments.maxFiles) : oneFile;
const fileNote = () => (widened()
  ? '文件最多 ' + attachments.maxFiles + ' 个（合计 40 MiB）：TXT、PDF、PNG' + attachments.types.map(type => '、' + type.toUpperCase()).join('')
    + '；单个 ≤20 MiB、文本类 ≤1 MiB；表格（XLSX、CSV、TSV）读不出，不收；音频不要和视频放在同一条；'
  : '文件限 TXT 64 KiB、PDF/PNG 4 MiB；') + '密钥、cookie、凭据和浏览器用户目录里的文件会被拒绝；';
const upTo = max => positive.max(max).optional();
// A one-off instant, or one of the web client's own repeat rules. It offers whole
// hours everywhere but the hourly rule, and no start date, so neither does this.
const wholeHour = z.string().regex(/^(?:[01]\d|2[0-3]):00$/, '只能整点');
const { startDate: noStart, ...directTimingShape } = timingShape(wholeHour);
const directTiming = z.strictObject(directTimingShape).superRefine(timingRules);
// The gateway refuses connected sources on every account.
const publicChanges = fields => z.strictObject(fields)
  .refine(value => Object.values(value).some(item => item !== undefined), '至少提供一个修改字段');
const { sourceRefs: unused, ...offeredChanges } = changes.shape;
const offeredUpdate = publicChanges(offeredChanges);
const chatModel = { set: { model: auto } };
const oneImage = z.literal(1).optional();
const timingNote = 'timing.mode 可选 once（runAt 须晚于现在 1 分钟以上且秒为 00）、hourly（minute 只能 '
  + quarterMinutes.join('/') + '）、daily、weekly（weekdays 1–7，1 是周一）、monthly（dayOfMonth）、yearly（month+dayOfMonth）；'
  + '周期计划的 localTime 只能整点，可选 endDate，不收 startDate';
const importedImage = '图片须是已导入素材的 ref，不收本机路径';
const imageSettings = { aspectRatio: choice(...imageAspects).optional(), size: choice(...imageSizes).optional() };
const imageNote = '每次 1 张；aspectRatio 只收 ' + imageAspects.join('、') + '，size 只收 ' + imageSizes.join('、')
  + '，不填由 Gemini 自己定；别的比例、尺寸只能写进 prompt，不保证';
const musicLength = '时长用 length：short 短版、standard 标准，不填由 Gemini 自己定，要具体秒数只能写进 prompt，不保证';
const directParams = {
  'chat.new': chatModel,
  'chat.continue': chatModel,
  'search.search': { ...chatModel,
    note: 'domains/dateFrom/dateTo/maxSources/language 以提示词要求实现，Google 不保证遵守；'
      + 'sources 只列 domains 内的链接且总数不超过 maxSources，其余放 unverifiedSources；'
      + '直连来源没有发布日期，带 dateFrom/dateTo 时链接全部在 unverifiedSources' },
  'research.run': { ...chatModel, note: 'topic 与 requirements 合计不超过 32000 字节' },
  'research.followUp': chatModel,
  // Read on every use: what attachments are switched on may differ between callers (tests).
  'analyze.analyze': { get set() { return { model: auto, inputRefs: fileList() }; },
    get note() { return fileNote() + 'outputFormat=table 时 data.answer 是 Markdown 表格'; } },
  'analyze.followUp': { get set() { return { model: auto, inputRefs: fileList() }; },
    note: 'outputFormat=table 时 data.answer 是 Markdown 表格' },
  'image.generate': { set: { model: auto, count: oneImage, ...imageSettings }, note: imageNote },
  'image.edit': { hide: ['maskRef'], set: { count: oneImage, ...imageSettings },
    note: imageNote + '；' + importedImage },
  'image.blend': { set: { model: auto, count: oneImage, ...imageSettings,
    imageRefs: refs.refine(values => values.length >= 2 && values.length <= 4, '两到四张图片') },
    note: imageNote + '；imageRefs 2–4 项；' + importedImage },
  'canvas.create': { ...chatModel, hide: ['inputRefs'] },
  'slides.create': { ...chatModel, hide: ['inputRefs'] },
  'music.song': { ...chatModel, hide: ['lyrics', 'durationSeconds'],
    note: musicLength + '；genre/language 以提示词要求实现，不保证；歌词要求只能写进 prompt；prompt 不超过 8000 字节' },
  'music.instrumental': { ...chatModel, hide: ['durationSeconds'],
    note: musicLength + '；genre 以提示词要求实现，不保证；prompt 不超过 8000 字节' },
  'video.generate': { hide: ['resolution', 'withAudio'],
    set: { model: auto, aspectRatio: choice('16:9', '9:16').optional(),
      // Published as a plain integer: some clients take enums of strings only.
      durationSeconds: positive.refine(value => videoSeconds.includes(value), '时长只能是 ' + videoSeconds.join(' 或 ') + ' 秒').optional(),
      imageRefs: refs.refine(values => values.length <= maxVideoImages, '最多 ' + maxVideoImages + ' 张参考图').optional() },
    note: 'durationSeconds 只能是 10（默认）或 15，15 只用 Ultra 账号，没有就不发送；imageRefs 是参考图，最多 ' + maxVideoImages + ' 张（合计 40 MiB），'
      + importedImage + '；prompt 不超过 8000 字节' },
  'podcast.generate': { hide: ['inputRefs', 'prompt', 'language', 'durationSeconds', 'style'],
    set: { model: auto, researchId: text }, replacesNote: true,
    note: '只能用本服务做过的调研 researchId；最多等 15 分钟，超过通常已经失败；interrupted 表示结果未定，服务会在后台继续只读回读，也可用 get 回读，不要重发' },
  'learning.storybook': { hide: ['inputRefs'], set: { pageCount: upTo(10) }, note: 'prompt 不超过 16000 字节' },
  'learning.quiz': { hide: ['inputRefs'], set: { questionCount: upTo(50) }, note: 'prompt 不超过 16000 字节' },
  'learning.flashcards': { hide: ['inputRefs'], set: { cardCount: upTo(100) }, note: 'prompt 不超过 16000 字节' },
  'agent.start': { ...chatModel, hide: ['inputRefs', 'allowedDomains'],
    note: '限定网站等要求只能写进 constraints，不保证；goal 与 constraints 合计不超过 32000 字节' },
  'schedule.create': { hide: ['allowedDomains', 'constraints'],
    set: { kind: choice('chat'), timing: directTiming }, replacesNote: true, note: '只支持 kind=chat；' + timingNote },
  'schedule.update': { set: { changes: publicChanges(opt({ title: text, prompt: text, timing: directTiming })) },
    replacesNote: true, note: 'changes 只收 title/prompt/timing，至少一项；' + timingNote },
  'schedule.list': { hide: ['cursor'], note: '结果不分页' },
};

// The operations of subscription accounts that take a model of the account's own catalog.
// Everything else stays on Auto: a research with a named mode is refused by Google.
// Search too: its one live try with a named model did not search (2026-12-25).
export const modelChoices = Object.freeze({
  'gemini.chat': Object.freeze(['new', 'continue']),
  'gemini.analyze': Object.freeze(['analyze', 'followUp']),
});

// Without `published` this is the whole contract. With it, `direct` names the operations that
// only subscription accounts serve now, `mixed` those they serve alongside other accounts, and
// `models` the choices their catalogs hold.
function view(id, name, spec, published) {
  const key = id + '.' + name;
  const note = operationNotes[key];
  if (!published) return { shape: spec.shape, note };
  const shape = { ...spec.shape };
  delete shape.sourceRefs;
  if (key === 'schedule.update') shape.changes = offeredUpdate;
  const base = note?.replaceAll('/sourceRefs', '');
  const limit = directParams[key];
  const only = published.direct?.includes(name);
  if (!limit || !(only || published.mixed?.includes(name))) return { shape, note: base };
  // Without `published.models` (the help pages) the catalogs are unknown: any name may be theirs.
  const models = modelChoices['gemini.' + id]?.includes(name) ? published.models : [];
  const own = [!models ? 'model 默认 Auto，账号目录里有时还可指定 ' + modelNames.models.join('、') + '；指定时只用有这个模型的账号，没有就不发送'
    : models.length ? 'model 可选 Auto（默认）、' + models.join('、') + '；指定时只用有这个模型的账号，没有就不发送'
      : limit.set?.model && 'model 只能 Auto', limit.note].filter(Boolean).join('；');
  if (!only) {
    const refused = limit.hide ? '不支持 ' + limit.hide.join('/') + '；' : '限制：';
    return { shape, note: [base, '直连账号' + refused + own].filter(Boolean).join('。') };
  }
  for (const field of limit.hide ?? []) delete shape[field];
  Object.assign(shape, limit.set);
  if (!models) shape.model = text.optional();
  else if (models.length) shape.model = z.enum(['Auto', ...models]).optional();
  return { shape, note: [!limit.replacesNote && base, own].filter(Boolean).join('；') };
}

function describeOperations(names, views) {
  const lines = names.map((name, index) => {
    const { shape, note } = views[index];
    const entries = Object.entries(shape).filter(([key]) => key !== 'requestId');
    const required = entries.filter(([, schema]) => !schema.isOptional()).map(([key]) => key);
    const optional = entries.filter(([, schema]) => schema.isOptional()).map(([key]) => key);
    return [
      name + '：必填 ' + (required.join('/') || '无'),
      '可选 ' + (optional.join('/') || '无'),
      shape.requestId.isOptional() ? 'requestId 可选' : 'requestId 必填',
      note,
    ].filter(Boolean).join('；');
  });
  return 'requestId 全局唯一，仅同请求重试复用。仅接受对应操作字段。\n' + lines.join('\n');
}

function define(id, group, description, specs) {
  const operations = Object.keys(specs);
  return {
    name: 'gemini.' + id, group, description, operations,
    // One operation's fields and notes, for the command line help.
    viewOf: (operation, published) => view(id, operation, specs[operation], published),
    schemaFor(selected, published) {
      if (!Array.isArray(selected) || !selected.length || selected.some(name => !operations.includes(name))) {
        throw new Error('必须指定至少一个已定义操作');
      }
      const names = operations.filter(name => selected.includes(name));
      const views = names.map(name => view(id, name, specs[name], published));
      const shapes = views.map(item => item.shape);
      const fields = {};
      // A field some operation takes unrestricted is published unrestricted.
      const open = new Set();
      for (const [index, shape] of shapes.entries()) {
        for (const [field, schema] of Object.entries(shape)) {
          if (schema === specs[names[index]].shape[field]) open.add(field);
          else if (open.has(field)) continue;
          const underlying = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
          fields[field] = shapes.every(candidate => candidate[field] && !candidate[field].isOptional())
            ? underlying : underlying.optional();
        }
      }
      return z.strictObject({ operation: z.enum(names).describe(describeOperations(names, views)), ...fields }).superRefine((value, ctx) => {
        const { operation, ...input } = value;
        let result = specs[operation].schema.safeParse(input);
        if (result.success && published) result = z.strictObject(views[names.indexOf(operation)].shape).safeParse(input);
        if (!result.success) {
          for (const error of result.error.issues) ctx.addIssue(error);
        }
      });
    },
  };
}

export const definitions = [
  define('chat', '对话调研', '新建对话或继续已有会话。', {
    new: op({ prompt: text, ...opt({ model: text }) }),
    continue: op({ conversationId: text, prompt: text, expectedTurnId: text, ...opt({ model: text }) }),
  }),
  define('search', '对话调研', '联网查询并返回可追溯来源。', {
    search: op({ query: text, ...modelLanguage, ...opt({
      domains, dateFrom: date, dateTo: date, maxSources: positive, sourceRefs,
    }) }, (value, ctx) => ordered(value, ctx, 'dateFrom', 'dateTo')),
  }),
  define('research', '对话调研', '运行深度调研、追问、查看进度或取回报告。', {
    run: op({ topic: text, ...opt({ requirements: text, model: text }) }),
    followUp: op({ researchId: text, expectedTurnId: text, prompt: text, ...opt({ model: text }) }),
    plan: op({ topic: text, ...materials, ...modelLanguage, ...opt({
      requirements: text, startMode: choice('review', 'auto'), authorizationId: text,
    }) }, (value, ctx) => {
      if (value.startMode === 'auto') {
        if (!value.authorizationId) issue(ctx, 'authorizationId', '自动启动须提供事先授权');
        onlyFields(value, ctx, ['inputRefs', 'sourceRefs']);
      } else onlyFields(value, ctx, ['authorizationId']);
    }),
    revisePlan: op({ researchId: text, planId: text, ...version, instructions: text, ...opt({ sourceRefs }) }),
    confirmPlan: op({ researchId: text, planId: text, ...version, confirmationId: text }),
    status: query({ researchId: text }),
    get: query({ researchId: text, ...opt({ versionId: text }) }),
    cancel: op({ researchId: text }),
    export: op({ researchId: text, versionId: text, format: choice('pdf', 'docx', 'markdown') }),
  }),
  define('analyze', '对话调研', '分析指定文件或来源，并继续材料分析会话。', {
    analyze: op({ prompt: text, ...materials, ...modelLanguage, ...opt({ outputFormat: choice('text', 'json', 'table') }) }, requireMaterials),
    followUp: op({ conversationId: text, expectedTurnId: text, prompt: text, ...materials,
      ...opt({ outputFormat: choice('text', 'json', 'table'), language: text, model: text }) }),
  }),
  define('image', '创作', '生成、编辑或融合图片。', {
    generate: op({ prompt: text, ...opt({ aspectRatio: ratio, size: text, count: positive, model: text }) }),
    edit: op({ imageRef: text, prompt: text, ...opt({ maskRef: text, aspectRatio: ratio, size: text, count: positive, expectedVersionId: text }) }),
    blend: op({ imageRefs: refs.refine(values => values.length >= 2, '至少两张图片'), prompt: text,
      ...opt({ aspectRatio: ratio, size: text, count: positive, model: text }) }),
    get: query({ imageId: text }),
  }),
  define('video', '创作', '生成视频或按视频编号取回成片。', {
    generate: op({ prompt: text, ...opt({ imageRefs: refs, aspectRatio: ratio, durationSeconds: positive, resolution: text, withAudio: z.boolean(), model: text }) }),
    edit: op({ videoRef: text, prompt: text, ...opt({ imageRefs: refs, timeRange, durationSeconds: positive, resolution: text, expectedVersionId: text }) }),
    gif: op({ mode: choice('generate', 'edit'), prompt: text, ...opt({
      imageRefs: refs, videoRef: text, durationSeconds: positive, sourceRef: text, timeRange, width: positive, fps: positive, expectedVersionId: text,
    }) }, (value, ctx) => {
      if (value.mode === 'generate') onlyFields(value, ctx, ['sourceRef', 'timeRange', 'width', 'fps', 'expectedVersionId']);
      else {
        if (!value.sourceRef) issue(ctx, 'sourceRef', '编辑 GIF 必须指定素材');
        onlyFields(value, ctx, ['imageRefs', 'videoRef', 'durationSeconds']);
      }
    }),
    get: query({ videoId: text }),
  }),
  define('music', '创作', '生成歌曲或纯音乐。', {
    song: op({ prompt: text, ...opt({ lyrics: text, language: text, genre: text, length: choice(...musicLengths), durationSeconds: positive, model: text }) }),
    instrumental: op({ prompt: text, ...opt({ genre: text, length: choice(...musicLengths), durationSeconds: positive, model: text }) }),
    get: query({ musicId: text }),
  }),
  define('podcast', '创作', '基于一份深度调研报告生成音频概览；最多等 15 分钟，目前 Google 端成功率低。', {
    generate: op({ ...materials, ...opt({ researchId: text, prompt: text, language: text, durationSeconds: positive, style: text, model: text }) },
      (value, ctx) => { if (value.researchId === undefined) requireMaterials(value, ctx); }),
    get: query({ podcastId: text }),
  }),
  define('canvas', '创作', '创建、更新和查看 Canvas 及其版本。', {
    create: op({ kind: choice('document', 'code', 'app'), prompt: text, ...materials, ...modelLanguage, ...opt({ title: text }) }),
    update: op({ canvasId: text, ...version, instructions: text, ...materials }),
    get: query({ canvasId: text, ...opt({ versionId: text }) }),
    versions: query({ canvasId: text, ...pagination }),
  }),
  define('slides', '创作', '创建演示文稿或按演示文稿编号取回。', {
    create: op({ prompt: text, ...materials, ...modelLanguage, ...opt({ title: text, slideCount: positive, theme: text }) }),
    update: op({ presentationId: text, ...version, instructions: text, ...opt({ slideIds: refs, inputRefs: refs }) }),
    get: query({ presentationId: text, ...opt({ versionId: text }) }),
    versions: query({ presentationId: text, ...pagination }),
    export: op({ presentationId: text, versionId: text, format: choice('pptx', 'pdf') }),
  }),
  define('learning', '学习', '生成故事书、测验或学习卡片。', {
    storybook: op({ prompt: text, ...materials, ...opt({ ageRange, pageCount: positive, language: text }) }),
    quiz: op({ prompt: text, ...materials, ...opt({
      questionCount: positive, questionTypes: unique(choice('singleChoice', 'multipleChoice', 'trueFalse', 'shortAnswer')),
      difficulty: choice('easy', 'medium', 'hard'), language: text,
    }) }),
    flashcards: op({ prompt: text, ...materials, ...opt({ cardCount: positive, language: text }) }),
    get: query({ learningId: text }),
  }),
  define('agent', '任务', '启动多步任务、确认操作、补充输入或查询取消。', {
    start: op({ goal: text, ...materials, ...opt({ allowedDomains: domains, constraints: text, model: text }) }),
    confirmAction: op({ agentId: text, actionId: text, confirmationId: text, ...version }),
    provideInput: op({ agentId: text, inputRequestId: text, value: z.json() }),
    status: query({ agentId: text }),
    get: query({ agentId: text }),
    cancel: op({ agentId: text }),
  }),
  define('schedule', '任务', '创建、查看、修改和管理云端定时任务。', {
    create: op({ accountId: text, kind: choice('chat', 'tasks'), prompt: text, timing,
      ...opt({ title: text, sourceRefs, allowedDomains: domains, constraints: text }) }, (value, ctx) => {
      if (value.kind === 'chat') onlyFields(value, ctx, ['allowedDomains', 'constraints']);
    }),
    list: query({ accountId: text, ...opt({ kind: choice('chat', 'tasks'), state: choice('active', 'paused', 'deleted') }), ...pagination }),
    get: query({ scheduleId: text }),
    history: op({ scheduleId: text, ...pagination, ...opt({ from: instant, to: instant }) }, (value, ctx) => {
      if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) issue(ctx, 'to', '结束时间不能早于开始时间');
    }, true),
    update: op({ scheduleId: text, ...version, changes }),
    pause: op({ scheduleId: text, ...version }),
    resume: op({ scheduleId: text, ...version }),
    delete: op({ scheduleId: text, ...version }),
  }),
];
