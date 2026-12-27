import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { directAlias, accountReader, directOperations } from './gemini/access/accounts.js';
import { definitions } from './gemini/contracts.js';
import { loginMessage } from './login-status.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) });
const schema = z.strictObject({
  accountId: directAlias.optional().describe('账号在本机的名字。首次可省略，多个账号时优先 personal，用户指定时按指定名字登录。'),
});

async function launch(home, id) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    '$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()',
    'if ($me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {exit 2}',
    // id is restricted to letters, digits, hyphens and underscores. Never interpolate the checkout path.
    "Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\cmd.exe') -WorkingDirectory $PWD -WindowStyle Normal -ArgumentList '/d /k .\\login.cmd " + id + "'",
  ].join('\n')], { cwd: root, env: { ...process.env, GAM_HOME: home, GAM_LOGIN_WINDOW: '1' }, timeout: 8000, windowsHide: true });
}

export function loginTool(home, { rehearse = false, open = launch } = {}) {
  const read = accountReader(home, definitions);
  return {
    name: 'account.login',
    description: '只在用户明确说要登录或重新登录 Google 时调用。打开本机登录窗口，不接收密码、验证码或登录凭据。请勿因其他工具报错而自动调用。',
    inputSchema: schema,
    async call(input) {
      const args = schema.safeParse(input);
      if (!args.success) return reply('请只提供账号在本机的名字，可用英文字母、数字、短横线和下划线，密码只填在 Google 页面上。', true);
      const { accounts, reason } = read();
      if (reason && reason !== 'No accounts configured') return reply('账号清单无法读取，请检查数据目录里的 accounts.json 和读取权限后再登录。', true);
      const ids = accounts.filter(a => a.transport === 'gemini-webapi').map(a => a.id);
      if (!args.data.accountId && ids.length > 1 && !ids.includes('personal')) {
        return reply('有多个账号，请告诉我要登录哪一个（' + ids.join('、') + '）。', true);
      }
      const id = args.data.accountId ?? (ids.length === 1 ? ids[0] : 'personal');
      if (accounts.some(a => a.id === id && a.transport !== 'gemini-webapi')) {
        return reply('这个名字已被其他账号使用，请换一个本机名字再登录。', true);
      }
      if (rehearse) return reply('演练模式，未打开登录窗口。本机账号名为 ' + id + '。');
      try {
        if (!existsSync(join(root, 'direct', '.venv', 'Scripts', 'python.exe'))) {
          return reply('登录组件还没装好，请在项目目录运行 .\\install.cmd。', true);
        }
        await open(home, id);
        return reply('已打开登录窗口。这次登录的 Google 账号在本机叫 ' + id
          + '。密码和验证码只填在弹出 Chrome 的 Google 页面上。登录后关闭整个专用浏览器窗口，看到终端显示「登录完成」就可以用了，也可以让我查额度确认。');
      } catch {
        return reply('无法打开普通权限的登录窗口，请在本机普通终端运行 .\\login.cmd ' + id + '。', true);
      }
    },
  };
}

// Discovery is local. Live eligibility, credits and request replay are checked by tasks.submit.
export function onboarding(home, store) {
  const read = accountReader(home, definitions);
  const direct = new Map(definitions.flatMap(def => {
    const ops = directOperations[def.name];
    return ops ? [[def.name, def.schemaFor(ops, { direct: ops })]] : [];
  }));
  return {
    catalog() {
      const { accounts } = read();
      const browser = accounts.some(a => a.transport === 'browser' && a.enabled);
      return store.listTools().flatMap(tool => {
        if (tool.pool === 'gemini' && !browser) {
          const inputSchema = direct.get(tool.name);
          return inputSchema ? [{ ...tool, inputSchema }] : [];
        }
        if (tool.pool !== 'test' && tool.pool !== 'gemini' && existsSync(join(home, tool.pool + '.off'))) return [];
        return [tool];
      });
    },
    explain(reason = '') {
      if (reason.startsWith('LOGIN_REQUIRED: ')) return reason.slice('LOGIN_REQUIRED: '.length);
      if (/paid fallback/i.test(reason)) return '没有确认额外扣费已关闭，已拦住请求，请在 Google 订阅设置里关闭额外扣费后再试。';
      if (/quota exhausted/i.test(reason)) return '订阅额度已用完，请查额度确认恢复时间或换账号。';
      if (/quota/i.test(reason)) return '读不到订阅额度，已拦住请求，请检查网络后再查额度。';
      if (/dependency|worker or/i.test(reason)) return '登录组件还没装好，请在项目目录运行 .\\install.cmd。';
      if (reason && /[\u4e00-\u9fff]/.test(reason)) return reason;
      return '当前账号暂时无法使用这个工具，请让我查额度，核对登录和订阅状态。';
    },
    problem(tool, input) {
      if (tool.pool === 'test') return;
      const { accounts, reason } = read();
      if (reason && reason !== 'No accounts configured') return '账号清单无法读取，请检查数据目录里的 accounts.json 和读取权限后再试。';
      if (!accounts.length) return loginMessage();
      const selected = accounts.filter(a => !input.accountId || input.accountId === a.id);
      if (!selected.length) return '本机没有这个账号，请核对账号名或跟我说「登录」。';
      if (!selected.some(a => a.enabled)) return '账号已停用，需要使用时请先运行 node src/accounts-cli.js enable ' + selected[0].id + '。';
      const missing = input.accountId && tool.poolAccounts && !tool.poolAccounts().some(a => a.id === input.accountId);
      if (missing || tool.unavailable?.()) {
        const id = selected.find(a => a.enabled).id;
        if (tool.pool === 'aistudio') return 'AI Studio 尚未开通，请在本机运行 node src/accounts-cli.js aistudio-setup ' + id + '，亲自阅读并决定是否同意条款。';
        if (tool.pool === 'flowmusic') return 'Flow Music 尚未开通，请跟我说「登录」，在 Flow Music 标签页选择同一个 Google 账号并亲自授权。';
        return '这个额度池尚未开通，请跟我说「登录」，或在本机运行 .\\login.cmd ' + id + '。';
      }
    },
  };
}
