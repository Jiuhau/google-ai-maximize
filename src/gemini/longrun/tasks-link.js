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

// Connecting grants all of Google Workspace, so the hint says so and leaves the choice to
// the account owner. The command opens the right page and explains it (direct/connect.py).
export function tasksHint(ids, others = []) {
  const names = ids.join(', ');
  const command = `node src/accounts-cli.js tasks-connect ${ids[0]}`;
  return `TASKS_NOT_CONNECTED: 账号 ${names} 的 Gemini 没有连接 Google Tasks，这次没有建出任务，已用掉的额度不退。`
    + `如要关联（可选），请账号本人在服务所在电脑的项目目录运行 ${command}，会打开专用浏览器和说明页。`
    + '关联授权的是整套 Google Workspace（邮件、云端硬盘、日历等，经人工审核、可能用于改进模型），是否关联由本人决定。'
    + '核验成功后换一个新的 requestId 再建。'
    + (others.length ? `现在可改用账号：${others.join(', ')}（需按该账号重新授权）。` : '') + '\n'
    + `Google Tasks is not connected to Gemini for account ${names}. No task was created, and any quota used is not refunded. `
    + `To connect it (optional), the account owner runs ${command} in the project folder on the service machine; `
    + 'it opens the dedicated browser with an explanation. The consent covers all of Google Workspace (Gmail, Drive, '
    + 'Calendar and more), with human review and possible use to improve models, so it is the owner\'s decision. '
    + 'After it verifies the connection, create again with a new requestId.'
    + (others.length ? ` Accounts you can use now: ${others.join(', ')} (approve the request for that account).` : '');
}
