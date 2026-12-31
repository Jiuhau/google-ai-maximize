// Runs the guided opening of AI Studio, direct/aistudio_setup.py, in the owner's terminal.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OnboardError } from './gemini/onboard.js';
import { installer, venvPython } from './platform.js';

const root = fileURLToPath(new URL('../', import.meta.url));

// True once the account can use AI Studio. The script says itself what went wrong.
export function runStudioSetup(home, id) {
  const python = process.env.GAM_DIRECT_PYTHON || venvPython(root);
  if (!existsSync(python)) throw new OnboardError('缺少 Python 环境，请在项目目录运行 ' + installer + '。');
  // The same proxy default as direct-check.cmd --login.
  const env = { ...process.env, GAM_HOME: resolve(home), PYTHONUTF8: '1' };
  return new Promise((done, reject) => {
    const child = spawn(python, ['-I', join(root, 'direct', 'aistudio_setup.py'), '--account', id], { cwd: root, env, stdio: 'inherit' });
    child.on('error', () => reject(new OnboardError('开通程序没能启动。')));
    child.on('close', code => done(code === 0));
  });
}
