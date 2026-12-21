import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDirectProvider } from './gemini/direct.js';

const home = path.resolve(process.env.GAM_HOME || path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Google AI Maximize',
));

// The local check uses the project's own interpreter and the application's default alias.
delete process.env.GAM_DIRECT_PYTHON;
const provider = createDirectProvider(home);
try {
  const interpreter = fileURLToPath(new URL('../direct/.venv/Scripts/python.exe', import.meta.url));
  const dependencies = spawnSync(interpreter, ['-I', '-c',
    'import importlib.metadata as m; import gemini_webapi, win32crypt; assert m.version("gemini-webapi") == "2.1.1"'],
    { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  if (dependencies.status !== 0) throw Object.assign(new Error(), { code: 'NOT_INSTALLED' });
  const report = await provider.probe({ id: 'personal', transport: 'gemini-webapi' });
  console.log('专用 SDK 登录：已认证');
  for (const [kind, label] of [['5h', '5 小时'], ['week', '每周']]) {
    const window = report.windows.find(item => item.kind === kind);
    console.log(label + '余额：' + (window ? window.remainingPercent + '%' : '未知'));
  }
  const paid = report.paidFallbackDisabled;
  console.log('额外扣费：' + (paid === true ? '已关闭' : paid === false ? '已开启，禁止自动生成' : '未知，禁止自动生成'));
} catch (error) {
  const descriptions = {
    NOT_INSTALLED: '缺少项目专用 Python SDK 或依赖，请先完成项目安装。',
    LOGIN_REQUIRED: '缺少有效的本应用专用授权会话。SDK 无首次交互授权入口；没有已有专用授权，请停止。',
    QUOTA_UNKNOWN: '额度证据不可用或已过期。',
    WORKER_TIMEOUT: 'SDK 检查超时。',
    INVALID_RESPONSE: 'SDK 返回的检查结果无效。',
  };
  const code = Object.hasOwn(descriptions, error?.code) ? error.code : 'WORKER_ERROR';
  console.log((descriptions[code] || '专用 SDK 检查失败。') + ' [' + code + ']');
  console.log('5 小时余额：未知\n每周余额：未知\n额外扣费：未知，禁止自动生成');
  process.exitCode = 1;
} finally {
  await provider.close();
}
