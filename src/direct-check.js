import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDirectProvider } from './gemini/direct.js';
import { definitions } from './gemini/contracts.js';
import { accountReader, directAlias } from './gemini/access/accounts.js';
import { lastFailure, loginMessage } from './login-status.js';
import { dataHome } from './data-home.js';
import { venvPython, windows } from './platform.js';

const home = dataHome();

const registered = accountReader(home, definitions)().accounts.filter(row => row.transport === 'gemini-webapi');
const id = process.argv[2] ?? (registered.length === 1 ? registered[0].id : 'personal');
if (!directAlias.safeParse(id).success) {
  console.error('请指定有效的账号别名。');
  process.exit(2);
}
const prior = lastFailure(home, id);
if (prior) console.log(prior);
delete process.env.GAM_DIRECT_PYTHON;
const provider = createDirectProvider(home);
try {
  const interpreter = venvPython(fileURLToPath(new URL('..', import.meta.url)));
  const dependencies = spawnSync(interpreter, ['-I', '-c',
    'import importlib.metadata as m; import gemini_webapi, ' + (windows ? 'win32crypt' : 'cryptography')
      + '; assert m.version("gemini-webapi") == "2.1.1"'],
    { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  if (dependencies.status !== 0) throw Object.assign(new Error(), { code: 'NOT_INSTALLED' });
  const report = await provider.probe({ id, transport: 'gemini-webapi' });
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
    LOGIN_REQUIRED: loginMessage(id),
    BROWSER_UNAVAILABLE: '专用浏览器未能完成只读检查，请重新运行登录命令。',
    INVALID_PROFILE: '专用浏览器目录无效，请检查账号配置。',
    ACCOUNT_BUSY: '专用账号正在使用，请关闭该账号的专用浏览器窗口后重试。',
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
