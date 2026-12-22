import { setTimeout as delay } from 'node:timers/promises';

// Music and video render on Google's side. Wait for them with free reads of the one
// conversation, holding neither the account queue nor a worker in between.
export async function followMedia(started, key, { read, describe, onProgress, releaseAccount, signal, pollMs, waitMs }) {
  const id = started[key];
  const begun = Date.now();
  let latest = started;
  let failures = 0;
  let lost = 0;
  const progress = () => onProgress?.({ [key]: id, externalConversationId: started.externalConversationId,
    mediaState: latest.mediaState, elapsedSeconds: Math.round((Date.now() - begun) / 1000),
    checkedAt: new Date().toISOString() });
  const pause = notice => ({ ...latest, notice: notice + ' 稍后用 ' + key + ' 执行 get 回读，不要重发。' });
  progress();
  releaseAccount?.();
  while (Date.now() - begun < waitMs) {
    await delay(pollMs, null, { signal });
    try {
      latest = await read();
      failures = 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.code === 'LOGIN_REQUIRED') return pause(describe(error));
      // Another task holding the account is expected; only the overall wait bounds that.
      if (error?.code !== 'ACCOUNT_BUSY' && ++failures >= 10) return pause('连续多次未能读取生成进度。');
      continue;
    }
    progress();
    if (['completed', 'failed'].includes(latest.mediaState)) return latest;
    if (latest.mediaState === 'downloadFailed' && ++lost >= 3) return pause(latest.notice ?? '成片下载失败。');
  }
  return pause('仍在生成。');
}
