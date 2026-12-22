import { z } from 'zod';
import { BrowserError } from '../browser/session.js';
import { definitions } from '../contracts.js';

const schema = definitions.find(tool => tool.name === 'gemini.schedule').schemaFor(['create']);
const instant = z.iso.datetime({ offset: true });

// For a future native details reader: verify the observed planned occurrence,
// not an actual execution timestamp (Google documents approximate run times).
// No default timezone, inferred recurrence, or fabricated next occurrence.
export function verifyScheduleTiming(timing, state, nextRunAt) {
  const valid = schema.safeParse({
    operation: 'create', accountId: 'validation', requestId: 'validation',
    kind: 'chat', prompt: 'validation', timing,
  });
  if (!valid.success || !['active', 'paused', 'completed', 'deleted'].includes(state)
      || (state === 'active' ? !instant.safeParse(nextRunAt).success : nextRunAt !== null)) {
    throw new BrowserError('Unverifiable native schedule timing or state.', 409);
  }
  if (state !== 'active') return;
  const date = new Date(nextRunAt);
  if (timing.mode === 'once') {
    if (Date.parse(timing.runAt) === +date) return;
    throw new BrowserError('Single occurrence disagrees with schedule.', 409);
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timing.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date).map(part => [part.type, part.value]));
  const day = parts.year + '-' + parts.month + '-' + parts.day;
  const time = parts.hour + ':' + parts.minute;
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) + 1;
  if (time !== timing.localTime || day < timing.startDate || (timing.endDate && day > timing.endDate)
      || (timing.mode === 'weekly' && !timing.weekdays.includes(weekday))
      || (timing.mode === 'monthly' && timing.dayOfMonth !== Number(parts.day))) {
    throw new BrowserError('Next occurrence disagrees with the native schedule timezone or rule.', 409);
  }
}
