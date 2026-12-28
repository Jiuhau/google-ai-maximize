const units = { gemini: '%', notebook: '%', flow: 'Flow 点数', flowmusic: '音乐积分' };
const login = '请先对助手说“登录 Google 账号”，多账号请指定本机账号名。密码和验证码只在 Google 页面输入。';
const retry = '请稍后重新查询额度，确认最新读数后再提交。';

// Pool adapters supply UTC timestamps or server-local sv-SE strings.
const timestamp = value => typeof value === 'string' ? Date.parse(value.replace(' ', 'T')) : NaN;

const actions = new Set(['ask', 'audio', 'slides', 'video', 'mindMap', 'infographic', 'report',
  'quiz', 'flashcards', 'reviseSlide', 'researchFast', 'researchDeep']);

// Use only the current read, within the same 20 s budget as the quota query.
export function notebookPrices(row, now = Date.now()) {
  const age = now - timestamp(row.observedAt);
  if (row.cached || row.stale || row.refreshing || !(age >= 0 && age < 20000)
      || row.windows?.some(w => timestamp(w.resetAt) <= now)) return null;
  const unique = new Map();
  for (const item of Array.isArray(row.estimates) ? row.estimates : []) {
    if (!actions.has(item?.operation)) continue;
    const { operation, percent, sufficient } = item;
    const valid = !unique.has(operation) && Number.isFinite(percent) && percent > 0 && percent <= 100
      && typeof sufficient === 'boolean';
    unique.set(operation, valid ? { operation, percent, sufficient } : null);
  }
  return [...unique.values()].filter(Boolean);
}

function explain(id, pool, row, now, active, loginRequired) {
  const resetInSeconds = {};
  function countdown(key, value) {
    const at = timestamp(value);
    if (Number.isFinite(at)) resetInSeconds[key] = Math.max(0, Math.ceil((at - now) / 1000));
  }
  for (const window of row.windows ?? []) countdown(window.kind, window.resetAt);
  countdown('credits', row.creditsRefreshAt);
  countdown('quota', row.quotaExhausted?.until);
  countdown('pictures', row.picturesExhausted?.until);
  countdown('pause', row.pausedUntil ?? row.paused?.until);

  const age = now - timestamp(row.observedAt ?? row.readAt);
  const stale = row.cached || row.stale || row.refreshing || pool.note
    || (id === 'notebook' && row.observedAt && notebookPrices(row, now) === null)
    || (id === 'gemini' && age >= 15000) || (['flow', 'flowmusic'].includes(id) && age >= 20000);
  const source = !units[id] ? '本机限制记录' : stale ? '上次读数或刷新未完成'
    : row.windows || Number.isFinite(row.credits) ? '只读额度快照' : '无读数';
  const answer = (availability, availabilityReason) => ({
    accountId: row.accountId, availability, availabilityReason, source, resetInSeconds,
  });
  const blocked = reason => answer('unavailable', reason);
  const unknown = reason => answer('unknown', reason);
  if (!pool.enabled || !active) return blocked('池或全部工具已关闭，请核对开关。');
  if (!row.enabled) return blocked('账号未启用，请核对本机账号设置。');
  if (loginRequired || row.loginNotice?.state === 'loginRequired') return blocked(login);
  if (row.loginNotice?.state === 'refreshNeeded') return unknown('本机会话需要刷新，下次使用时自动检查。');
  if (row.loginNotice && row.loginNotice.state !== 'ok') return unknown('暂时无法确认登录状态，请稍后核对。');
  if (row.pendingTaskId) return blocked('有未决任务，请先查询原任务，勿重发。');
  if (row.paused) return blocked('提交已暂停，请核对暂停原因，恢复后再查。');
  if (row.reason === 'Paid fallback is enabled or unverified') return blocked('未确认额外扣费已关闭，禁止提交。');
  if (stale) return unknown('读数可能过期。' + retry);
  if (row.quotaExhausted || row.quotaState === 'exhausted' || row.windows?.some(w => w.remainingPercent === 0)) {
    return blocked('额度已用完，重置后请重新查询。');
  }
  if (row.picturesExhausted || row.cannot?.length) return unknown('部分功能受限，请核对单项限制和恢复时间。');
  if (row.usable === false) return blocked('当前没有确认可用的生成功能，请核对账号原因和权限后重新查询。');
  if (row.reason) return unknown('账号有异常，请核对原因和权限后再查。');
  if (id === 'aistudio') return unknown('账号已配置，未核验生成权限和剩余额度。使用前须核对本人授权及未选付费密钥，不自动重登。');
  if (id === 'notebook' && !row.windows) return unknown('账号已配置，尚未读到用量。请先查双窗口额度，首次条款由本人处理。');
  if (!units[id]) return unknown('本机未记录限额，但无法读取实时余量。');
  if (id === 'flowmusic' && row.credits < 5) return blocked('音乐积分不足 5，仍可取件或拆音轨。');
  if (id === 'flow' && row.credits === 0) return unknown('没有点数，部分免点功能可能可用。');
  if (row.usable || Number.isFinite(row.credits)) {
    return answer('available', '有可用额度，具体功能仍须核对权限、档位及提交前检查。');
  }
  return unknown(retry);
}

export function quotaDetails(pools, catalog, needsLogin, now) {
  return Object.fromEntries(Object.entries(pools).map(([id, pool]) => {
    const tools = (catalog.tools ?? []).filter(t => t.pool === id);
    const active = !tools.length || tools.some(t => t.effective !== false && t.enabled !== false);
    const nextStep = !pool.enabled || !active ? '请核对池和工具开关。'
      : pool.note?.includes('没读到') ? retry
      : !pool.accounts.length ? (pool.note === '这个池里没有这个账号' ? '请核对池和账号名。' : '') + login
      : '按账号说明核对可用性，额度不等于授权。';
    return [id, {
      ...(id === 'notebook' && { estimateNote: 'estimates 仅为 Google 单项预估，适用窗口未明确，非实扣。缺项请刷新后再查。' }),
      unit: units[id] ?? null, source: units[id] ? '只读查询，可能使用已有快照' : '仅本机记录，无实时数字',
      nextStep, accounts: pool.accounts.map(row => explain(id, pool, row, now, active, needsLogin.has(id + '/' + row.accountId))),
    }];
  }));
}
