// Direct podcasts and agent tasks finish after the request that started them. Wait for
// them by free read-backs, the way research does: no account queue, no worker while idle.
import { setTimeout as delay } from 'node:timers/promises';

const plans = {
  'gemini.podcast': { operation: 'generate', key: 'podcastId', state: 'podcastState', active: 'generating',
    wait: 40 * 60_000, label: '音频概览仍在生成。' },
  'gemini.agent': { operation: 'start', key: 'agentId', state: 'agentState', active: 'running',
    wait: 30 * 60_000, label: '任务仍在进行。' },
};

export function followsDirect(name, operation, result) {
  const plan = plans[name];
  return plan?.operation === operation && result[plan.state] === plan.active;
}

export async function followDirect(name, started, { read, checkOpen, describe, signal, onProgress, releaseAccount,
  pollMs = 20_000, waitMs }) {
  const plan = plans[name];
  const id = started[plan.key];
  const begun = Date.now();
  let latest = started;
  let failures = 0;
  const progress = () => onProgress?.({ [plan.key]: id, externalConversationId: started.externalConversationId,
    [plan.state]: latest[plan.state], elapsedSeconds: Math.round((Date.now() - begun) / 1000),
    checkedAt: new Date().toISOString() });
  const pause = notice => ({ ...latest, notice: notice + ` 稍后用 ${plan.key} 执行 get 回读，不要重发。` });
  progress();
  releaseAccount?.();
  while (Date.now() - begun < (waitMs ?? plan.wait)) {
    await delay(pollMs, null, { signal });
    try {
      latest = await read(id);
      failures = 0;
    } catch (error) {
      checkOpen(signal);
      if (error?.code === 'LOGIN_REQUIRED') return pause(describe(error));
      if (++failures >= 10) return pause('连续多次未能读取进度。');
      continue;
    }
    progress();
    if (latest[plan.state] !== plan.active) return latest;
  }
  return pause(plan.label);
}
