// Gemini limits some tools per day, separately from the two account quota windows.

// Google gives no machine-readable reset time with the refusal.
export const toolLimitMs = 24 * 60 * 60_000;

// Only explicit usage-limit wording. Apply it to replies that delivered nothing:
// an ordinary answer may well talk about limits.
const patterns = [
  /reached (?:your|the) [\w -]{0,30}limit|daily limit|limit (?:will )?resets?/i,
  /工具调用(?:次数)?[^。！？\n]{0,10}(?:上限|限额|限制)/,
  /(?:今天|今日|每日|当日)[^。！？\n]{0,24}(?:上限|限额|次数(?:已经?)?用[完尽])/,
  /(?:调用|使用|生成|请求)(?:次数)?[^。！？\n]{0,4}(?:已经?)?(?:达到?|超出|超过)[^。！？\n]{0,8}(?:上限|限额)/,
  /(?:调用|使用|生成|请求)次数[^。！？\n]{0,6}(?:上限|限额|用完)/,
  /(?:达到|超出|超过)[^。！？\n]{0,8}(?:使用|调用|生成)(?:次数)?(?:上限|限额)/,
  /(?:上限|限额)[^。！？\n]{0,16}(?:重置|明天再)/,
];

// Google running out of capacity for everyone. It passes on its own and says nothing about this account.
const capacity = /容量(?:上限|不足)|需求(?:激增|过高|量过?大)|(?:at|over|reached) (?:\w+ )?capacity|high demand/i;

export function toolLimitReached(text) {
  return typeof text === 'string' && !capacity.test(text) && patterns.some(pattern => pattern.test(text));
}

// Other wording for a busy Google. It only picks a message, never an account.
const busy = /(?:系统|服务器?|后端)[^。！？\n]{0,8}(?:繁忙|过载)|\boverloaded\b/i;

// Gemini declining outright. Observed on slides, canvas, images and searches (2026-12-22 and 23);
// it words "I am only a language model" and "that is beyond me" differently every time.
const declines = [
  /(?:我(?:只|仅仅?)?是|身为|作为)(?:一个|一款|一种|个)?\s*(?:基于文本的\s*)?(?:大型?\s*)?(?:文本|文字|语言)\s*(?:AI|人工智能|模型|助手)/i,
  /我(?:只|仅)(?:会|能)(?:生成|处理|理解)[^。！？，,\n]{0,4}(?:文本|文字)/,
  /超出(?:了)?我的?[^。！？，,\n]{0,6}(?:设计用途|用途|能力|范围|范畴)/,
  /(?:无法|不能|没法|没办法)[^。！？，,\n]{0,10}(?:帮到你|帮助你|提供(?:这方面|这类|此类)?的?帮助|协助)/,
  /(?:我|抱歉)[^。！？\n]{0,12}(?:无法|不能)(?:为你|为您|帮你|帮您)?(?:生成|创建|制作|绘制)/,
  /\b(?:I(?: am|['’]m)(?: just| only)?|as) an? (?:text-based AI|(?:large )?language model)/i,
  /\bI (?:can(?:not|['’]t)|(?:am|['’]m) (?:not able|unable) to|won['’]t) (?:help|assist|create|generate|make)/i,
];

// Why a finished reply delivered nothing. That it did is already known from its structure;
// the words only pick the message. A decline or limit notice states itself up front.
export function failureCode(text) {
  if (typeof text !== 'string' || /^\s*(?:```|[{[])/.test(text)) return 'NO_DELIVERABLE';
  const start = text.slice(0, 300);
  if (capacity.test(start)) return 'CAPACITY_BUSY';
  if (toolLimitReached(start)) return 'TOOL_LIMIT';
  if (busy.test(start)) return 'CAPACITY_BUSY';
  return text.length <= 600 && declines.some(pattern => pattern.test(start)) ? 'REFUSED' : 'NO_DELIVERABLE';
}

// Local paths as macOS writes them. Windows keeps to its own form in quoted().
const posixPath = process.platform === 'win32' ? /(?!)/g
  : /(?<![\w.:/])\/(?:Users|home|private|var|tmp|Volumes|Applications|Library|opt)\/[^\s，。！？"'<>]+/g;

// Gemini's own words as they may appear in an error message: one line, cut short, and
// without links, addresses, local paths or Google's IDs.
export function quoted(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/https?:\/\/[^\s，。！？、）》」"'<>]+/gi, '[链接]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[邮箱]')
    .replace(/\b[A-Za-z]:\\[^\s，。！？"'<>]+/g, '[路径]')
    .replace(posixPath, '[路径]')
    .replace(/\b(?:c|r|rc)_[A-Za-z0-9_-]{8,}/g, '[编号]')
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, '[长串]')
    .replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 200);
}
