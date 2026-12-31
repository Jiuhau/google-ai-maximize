// Called by the interactive login after the browser and vault lock have been released.
// Arguments identify local accounts and checked pools only. Authentication comes from the vault.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { dataHome } from './data-home.js';
import { manageAccounts } from './gemini/onboard.js';
import { aiModeAccounts, setAiModeAccounts } from './aimode-accounts.js';
import { flowAccounts, setFlowAccounts } from './flow-accounts.js';
import { flowMusicAccounts, setFlowMusicAccounts } from './flowmusic-accounts.js';
import { studioAccounts, setStudioAccounts } from './aistudio-accounts.js';
import { poolSupported } from './platform.js';

const pools = {
  aimode: [aiModeAccounts, setAiModeAccounts, 'AI Mode', 'Google 搜索额度，不显示余额', ['search']],
  flow: [flowAccounts, setFlowAccounts, 'Flow', 'Flow 订阅点数', ['image', 'video', 'edit', 'extend', 'upscale']],
  flowmusic: [flowMusicAccounts, setFlowMusicAccounts, 'Flow Music', 'Flow Music 积分', ['song']],
  aistudio: [studioAccounts, setStudioAccounts, 'AI Studio', '网页免费额度，不使用付费密钥', ['generate', 'speech', 'image', 'music', 'video', 'transcribe']],
};

function switches(home) {
  const file = join(home, 'tasks.sqlite');
  if (!existsSync(file)) return new Map();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return new Map(db.prepare('SELECT id, enabled FROM preferences').all().map(row => [row.id, Boolean(row.enabled)]));
  } finally { db.close(); }
}

export async function finishLogin(home, id, ready, directProvider, say = console.log) {
  const settings = switches(home);
  const on = name => settings.get(name) ?? (name !== 'gemini.podcast');
  const studioOnly = ready.length === 1 && ready[0] === 'aistudio';
  // This callback runs under the same account-edit lock as the registration.
  const poolLines = [];
  const details = {};
  function activatePools(pending) {
    const opened = [];
    for (const [name, [list, set, label, allowance, tools]] of Object.entries(pools)) {
      if (!ready.includes(name) || !on(name) || !poolSupported(name) || existsSync(join(home, name + '.off'))) continue;
      const ids = list(home);
      if (!ids.includes(id)) {
        if (!pending.includes(name)) continue;
        if (existsSync(join(home, name + '.json')) && !ids.length) throw Error('Invalid pool configuration');
        set(home, [...ids, id]);
      }
      opened.push(name);
      const shown = tools.map(tool => name + '.' + tool).filter(on);
      details[name] = { allowance, tools: shown };
      poolLines.push(label + ' | ' + allowance + ' | ' + (shown.join('、') || '工具已关闭'));
    }
    return opened;
  }
  const report = await manageAccounts(home, { action: 'finish-login', id, activatePools }, { directProvider });
  if (!report.enabled) {
    say('这个账号已停用。需要使用时请运行 node src/accounts-cli.js enable ' + id + '。');
    return;
  }
  say('已开通的额度池 | 使用的额度 | 工具');
  if (!studioOnly && on('gemini')) {
    const names = new Set(report.operations.filter(row => row.callable && on(row.name)).map(row => row.name));
    details.gemini = { allowance: '订阅的 5 小时和每周额度', tools: [...names],
      problem: report.paidFallbackState !== 'disabled' ? '请在 Google 订阅设置中确认额外扣费已关闭。'
        : report.quotaState !== 'available' ? '额度不足或读不到，请稍后让我查额度。' : undefined };
    say('Gemini | 订阅的 5 小时和每周额度 | ' + ([...names].join('、') || '暂时没有可用工具'));
    if (report.paidFallbackState !== 'disabled') say('未确认额外扣费已关闭，请先在 Google 订阅设置中关闭额外扣费。');
    if (report.quotaState !== 'available') say('订阅额度不足或读不到，请让我查额度后再试。');
  }
  for (const line of poolLines) say(line);
  if (studioOnly) return details;
  say('已拦住额外扣费路径。额度读不到就不发送，AI Studio 和 AI Mode 没有余额数字，按网页限制执行。');
  say('关闭工具示例：gmax tool gemini.chat off。关闭整个额度池示例：gmax pool flow off。把 off 换成 on 可恢复。');
  return details;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [id, ...ready] = process.argv.slice(2);
    console.log(JSON.stringify(await finishLogin(dataHome(), id, ready, undefined, () => {}) ?? {}));
  } catch {
    console.error('未完成账号登记，请检查网络、本机账号名和数据目录权限后重新运行 gmax login。');
    process.exitCode = 1;
  }
}
