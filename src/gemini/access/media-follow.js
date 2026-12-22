import { setTimeout as delay } from 'node:timers/promises';

// How long to wait before the next look: short at first, then a sixth of the time waited so far,
// up to `pollMs`. A result that takes 40 s is picked up within seconds, a long one costs few reads.
export function nextLook(begun, pollMs) {
  return Math.min(pollMs, Math.max(5000, (Date.now() - begun) / 6));
}

// Music, video, podcasts and agent tasks finish on Google's side after the request. Wait for
// them with free reads of the one object, holding neither the account queue nor a worker in between.
// Media ends as completed or failed; with `active`, any other state of `field` ends the wait.
export async function followMedia(started, key, { read, describe, onProgress, releaseAccount, signal, pollMs, waitMs,
  field = 'mediaState', active, failed = '连续多次未能读取生成进度。', pending = '仍在生成。', reads = 'get' }) {
  const id = started[key];
  const begun = Date.now();
  let latest = started;
  let failures = 0;
  let lost = 0;
  let gone = 0;
  const progress = () => onProgress?.({ [key]: id, externalConversationId: started.externalConversationId,
    [field]: latest[field], elapsedSeconds: Math.round((Date.now() - begun) / 1000),
    checkedAt: new Date().toISOString() });
  // Gemini's own words stay in the notice: they often explain why nothing arrived.
  const pause = notice => ({ ...latest, notice: notice
    + (latest.notice && latest.notice !== notice ? '（Gemini 回复：' + latest.notice.slice(0, 300) + '）' : '')
    + ' 稍后用 ' + key + ' 执行 ' + reads + ' 回读，不要重发。' });
  progress();
  releaseAccount?.();
  while (Date.now() - begun < waitMs) {
    // Anything unusual is counted in looks, so those keep their full spacing.
    await delay(failures || lost || gone ? pollMs : nextLook(begun, pollMs), null, { signal });
    try {
      latest = await read();
      failures = 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.code === 'LOGIN_REQUIRED') return pause(describe(error));
      // Another task holding the account is expected; only the overall wait bounds that.
      if (error?.code !== 'ACCOUNT_BUSY' && ++failures >= 10) return pause(failed);
      continue;
    }
    progress();
    if (active ? latest[field] !== active : latest[field] === 'completed') return latest;
    // A reply can be over moments before its file is attached, so a media failure needs a second look.
    gone = !active && latest[field] === 'failed' ? gone + 1 : 0;
    if (gone >= 2) return latest;
    if (latest.mediaState === 'downloadFailed' && ++lost >= 3) return pause(latest.notice ?? '成片下载失败。');
  }
  return gone ? latest : pause(pending);
}
