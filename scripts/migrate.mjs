import { dataHome } from '../src/data-home.js';
import { manageAccounts } from '../src/gemini/onboard.js';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = dataHome();
if (existsSync(join(home, 'accounts.json'))) {
  try {
    const count = await manageAccounts(home, { action: 'migrate' });
    // Preserve the proxy used by the previous Windows logon task, only on upgrades.
    if (count && !existsSync(join(home, 'legacy-proxy'))) writeFileSync(join(home, 'legacy-proxy'), '', { flag: 'wx' });
    if (count) console.log('已在数据目录备份账号清单，保留了 ' + count + ' 个账号的开关和登记记录。');
  } catch {
    console.error('无法迁移账号，请检查数据目录权限和账号清单后重新运行安装。');
    process.exitCode = 1;
  }
}
