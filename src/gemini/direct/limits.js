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
