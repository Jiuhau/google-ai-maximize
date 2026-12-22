// Gemini can only create a scheduled task when the account has Google Tasks connected.
// Without it the reply asks to connect it and no task appears (docs/direct-tasks.md).

// Apply only to a creation the scheduled list proved empty: the product name, which
// Gemini keeps in any interface language (or one of its official translations), plus
// a request to connect or enable it.
const product = /Google\s*(?:Tasks|任务|任務|工作)/i;
const request = /\b(?:connect(?:ed|ing)?|enabl(?:e|ed|ing)|turn(?:ed|ing)?\s+on|link(?:ed|ing)?)\b|连接|連接|连结|連結|关联|開啟|开启|打开|启用|啟用/i;

export function tasksNotConnected(text) {
  return typeof text === 'string' && product.test(text) && request.test(text);
}

// Recorded per account next to the daily tool limits. It expires so that an account whose
// owner connected Google Tasks, and never reset the record, is tried again.
export const tasksMark = 'google-tasks';
export const tasksMarkMs = 24 * 60 * 60_000;

// TODO(主窗): 在真实网页上核对设置项的准确名称和路径，再替换这里和文档里的通用描述。
export function tasksHint(ids, others = []) {
  const names = ids.join(', ');
  return `TASKS_NOT_CONNECTED: 账号 ${names} 的 Gemini 没有连接 Google Tasks，这次没有建出任务，已用掉的额度不退。`
    + '请用该账号登录 Gemini 网页（gemini.google.com），在 设置 → 应用（已连接的应用）里打开 Google Tasks。'
    + '打开后运行 node src/accounts-cli.js tasks-reset <账号> 再建（换新的 requestId）；不重置则 24 小时后自动再试。'
    + (others.length ? `现在可改用账号：${others.join(', ')}（需按该账号重新授权）。` : '') + '\n'
    + `Google Tasks is not connected to Gemini for account ${names}. No task was created, and any quota used is not refunded. `
    + 'Sign in to gemini.google.com with that account and turn on Google Tasks under Settings → Apps (Connected Apps). '
    + 'Then run: node src/accounts-cli.js tasks-reset <alias>, and create again with a new requestId; '
    + 'without a reset the account is tried again after 24 hours.'
    + (others.length ? ` Accounts you can use now: ${others.join(', ')} (approve the request for that account).` : '');
}
