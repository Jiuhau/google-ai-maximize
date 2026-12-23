// Runs the guided opening of AI Studio, direct/aistudio_setup.py, in the owner's terminal.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OnboardError } from './gemini/onboard.js';

const root = fileURLToPath(new URL('../', import.meta.url));

// True once the account can use AI Studio. The script says itself what went wrong.
export function runStudioSetup(home, id) {
  const python = process.env.GAM_DIRECT_PYTHON || join(root, 'direct', '.venv', 'Scripts', 'python.exe');
  if (!existsSync(python)) throw new OnboardError('缺少 Python 环境，请运行 uv sync --frozen --project direct --python 3.13。');
  // The same proxy default as direct-check.cmd --login.
  const env = { ...process.env, GAM_HOME: resolve(home), GAM_PROXY: process.env.GAM_PROXY || 'http://127.0.0.1:7897', PYTHONUTF8: '1' };
  return new Promise((done, reject) => {
    const child = spawn(python, ['-I', join(root, 'direct', 'aistudio_setup.py'), '--account', id], { cwd: root, env, stdio: 'inherit' });
    child.on('error', () => reject(new OnboardError('开通程序没能启动。')));
    child.on('close', code => done(code === 0));
  });
}
