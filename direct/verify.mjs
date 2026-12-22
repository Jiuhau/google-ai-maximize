import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { randomBytes } from 'node:crypto';
import { directAlias } from '../src/gemini/access/accounts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { manageAccounts, OnboardError } from '../src/gemini/onboard.js';

const labels = { '5h': '5 小时', week: '每周' };
const changes = { unknown: '未知', unchanged: '未变', resetOrIncrease: '重置或增加', decreaseObserved: '观察到减少' };
function showSample(label, sample) {
  if (!sample) return;
  console.log(label + ' ' + new Date(sample.checkedAt).toLocaleString('zh-CN'));
  for (const kind of ['5h', 'week']) {
    const window = sample.windows.find(item => item.kind === kind);
    console.log(labels[kind] + '剩余 ' + (window ? window.remainingPercent + '%' : '未知')
      + (window?.resetAt ? '，重置时间 ' + new Date(window.resetAt).toLocaleString('zh-CN') : ''));
  }
  console.log('额外扣费：' + (sample.paidFallbackDisabled === true ? '关闭'
    : sample.paidFallbackDisabled === false ? '开启' : '未知'));
}
function showProgress(evidence) {
  if (evidence.rounds) {
    if (evidence.status === 'failed') {
      const last = evidence.rounds.at(-1);
      if (last && !last.after) {
        console.log('本轮回答' + (last.responseMatched === true ? '匹配' : last.responseMatched === false ? '不匹配' : '未知')
          + '，发送后额度未知。');
      }
      console.log('验证停止，已有数据已保存，独立扣量尚未证明。记录编号 ' + evidence.record);
    }
    return;
  }
  const label = evidence.operation === 'new' ? '第一轮' : '第二轮';
  if (!evidence.after) {
    showSample(label + '发送前', evidence.before);
    return;
  }
  showSample(label + '发送后', evidence.after);
  console.log('回答' + (evidence.responseMatched === true ? '匹配' : evidence.responseMatched === false ? '不匹配' : '未知'));
  for (const change of evidence.changes) console.log(labels[change.kind] + '额度：' + changes[change.change]);
}

const [alias, ...extra] = process.argv.slice(2);
if (!directAlias.safeParse(alias).success || extra.length) {
  console.error('用法：node direct/verify.mjs <本地账号别名>');
  process.exitCode = 2;
} else {
  const home = path.resolve(process.env.GAM_HOME || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Google AI Maximize'));
  delete process.env.GAM_DIRECT_PYTHON;
  const provider = createDirectProvider(home);
  try {
    const result = await manageAccounts(home, { action: 'direct-verify', id: alias }, {
      directProvider: provider,
      verificationProgress: showProgress,
      confirm: async ({ windows }) => {
        if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
        for (const window of windows) {
          console.log((window.kind === '5h' ? '5 小时' : '每周') + '剩余 ' + window.remainingPercent + '%');
        }
        const challenge = 'VERIFY ' + randomBytes(4).toString('hex');
        const reader = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await reader.question(
            '已认证，额外扣费明确关闭。本次将发送最多两条随机数字验证消息，可能消耗订阅额度。' +
            '\n输入 ' + challenge + ' 确认一次，仅本人操作。\n',
            { signal: AbortSignal.timeout(300000) },
          ) === challenge;
        } finally { reader.close(); }
      },
    });
    console.log('两轮回答匹配，额度变化见上述记录，独立扣量尚未证明。验收记录编号 ' + result.record);
  } catch (error) {
    console.error(error instanceof OnboardError ? error.message : '本地验证停止。');
    process.exitCode = 1;
  } finally {
    await provider.close();
  }
}
