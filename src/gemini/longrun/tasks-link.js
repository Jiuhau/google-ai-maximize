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

// Page and labels as seen on the web on 2026-12-22. Connecting there grants all of Google
// Workspace, so the hint says so and leaves the choice to the account owner.
const tasksPage = 'https://gemini.google.com/customize/connectors/connector_google_tasks';

export function tasksHint(ids, others = []) {
  const names = ids.join(', ');
  return `TASKS_NOT_CONNECTED: 账号 ${names} 的 Gemini 没有连接 Google Tasks，这次没有建出任务，已用掉的额度不退。`
    + `请账号本人登录 Gemini 网页，在 自定义 → 关联应用 → Google Workspace → Google Tasks 点“关联”（${tasksPage} ）。`
    + '这会授权整套 Google Workspace（邮件、云端硬盘、日历等，经人工审核、可能用于改进模型），是否关联由本人决定。'
    + '关联后运行 node src/accounts-cli.js tasks-reset <账号> 再建（换新的 requestId）；不重置则 24 小时后自动再试。'
    + (others.length ? `现在可改用账号：${others.join(', ')}（需按该账号重新授权）。` : '') + '\n'
    + `Google Tasks is not connected to Gemini for account ${names}. No task was created, and any quota used is not refunded. `
    + `The account owner can open ${tasksPage} and choose Connect (关联). `
    + 'That consent covers all of Google Workspace (Gmail, Drive, Calendar and more), with human review and possible '
    + 'use to improve models, so it is the owner\'s decision. '
    + 'Then run: node src/accounts-cli.js tasks-reset <alias>, and create again with a new requestId; '
    + 'without a reset the account is tried again after 24 hours.'
    + (others.length ? ` Accounts you can use now: ${others.join(', ')} (approve the request for that account).` : '');
}
