import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyScheduleTiming } from '../src/gemini/features/automation-timing.js';

test('native planned occurrence agrees with one-time offset and timezone', () => {
  const timing = { mode: 'once', timeZone: 'Asia/Shanghai', runAt: '2027-01-04T08:15:00+08:00' };
  assert.doesNotThrow(() => verifyScheduleTiming(timing, 'active', '2027-01-04T00:15:00Z'));
  assert.throws(() => verifyScheduleTiming(timing, 'active', '2027-01-04T08:15:00Z'));
  assert.throws(() => verifyScheduleTiming({ ...timing, runAt: '2027-01-04T08:15:00Z' }, 'active', '2027-01-04T08:15:00Z'));
  assert.throws(() => verifyScheduleTiming(timing, 'paused', '2027-01-04T00:15:00Z'));
  assert.doesNotThrow(() => verifyScheduleTiming(timing, 'paused', null));
});

test('weekly/monthly rules use the fixed schedule timezone across DST', () => {
  const weekly = {
    mode: 'weekly', timeZone: 'America/New_York', startDate: '2027-01-01', localTime: '08:00', weekdays: [1],
  };
  assert.doesNotThrow(() => verifyScheduleTiming(weekly, 'active', '2027-01-04T13:00:00Z'));
  assert.doesNotThrow(() => verifyScheduleTiming(weekly, 'active', '2027-07-05T12:00:00Z'));
  assert.throws(() => verifyScheduleTiming(weekly, 'active', '2027-07-05T13:00:00Z'));
  assert.throws(() => verifyScheduleTiming(weekly, 'active', '2027-07-06T12:00:00Z'));
  const monthly = { mode: 'monthly', timeZone: 'Asia/Shanghai', startDate: '2027-01-01', localTime: '08:00', dayOfMonth: 31 };
  assert.doesNotThrow(() => verifyScheduleTiming(monthly, 'active', '2027-03-31T00:00:00Z'));
  assert.throws(() => verifyScheduleTiming(monthly, 'active', '2027-02-28T00:00:00Z'));
});
