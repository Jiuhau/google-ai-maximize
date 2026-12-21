import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { randomBytes } from 'node:crypto';
import { directAlias } from '../src/gemini/access/accounts.js';
import { createDirectProvider } from '../src/gemini/direct.js';
import { manageAccounts, OnboardError } from '../src/gemini/onboard.js';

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
      confirm: async ({ windows }) => {
        if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
        for (const window of windows) {
          console.log((window.kind === '5h' ? '5 小时' : '每周') + '剩余 ' + window.remainingPercent + '%');
        }
        const challenge = 'VERIFY ' + randomBytes(4).toString('hex');
        const reader = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await reader.question(
            '已认证，额外扣费明确关闭。本次将发送最多两条随机数字验证消息，消耗订阅额度。' +
            '\n输入 ' + challenge + ' 确认一次，仅本人操作。\n',
            { signal: AbortSignal.timeout(300000) },
          ) === challenge;
        } finally { reader.close(); }
      },
    });
    console.log('两轮验证通过。验收记录编号 ' + result.record);
  } catch (error) {
    console.error(error instanceof OnboardError ? error.message : '本地验证停止。');
    process.exitCode = 1;
  } finally {
    await provider.close();
  }
}
