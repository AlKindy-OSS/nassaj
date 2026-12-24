/** ADR-281 §2 — the instant a delay or a wall-clock time stands for, in the member's zone. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatDelay, formatLocal, resolveReminderTime, validTimeZone, type ReminderTimeInput } from '../reminder-time.js';

/** Wednesday 2026-12-23, 22:30 UTC: already Thursday 01:30 in Riyadh. */
const NOW = Date.parse('2026-12-23T22:30:00Z');
const RIYADH = 'Asia/Riyadh';

const due = (input: ReminderTimeInput, zone = RIYADH, now = NOW): string => {
  const result = resolveReminderTime(input, now, zone);
  return 'dueAt' in result ? new Date(result.dueAt).toISOString() : result.problem;
};

test('a delay counts from now', () => {
  assert.equal(due({ in_minutes: 1 }), '2026-12-23T22:31:00.000Z');
  assert.equal(due({ in_minutes: 90, time: null, date: '' }), '2026-12-24T00:00:00.000Z', 'fields a model filled with nothing');
});

test('a day is the member\'s day, not the server\'s', () => {
  assert.equal(due({ time: '09:00' }), '2026-12-24T06:00:00.000Z');
  assert.equal(due({ time: '9:00', date: 'today' }), '2026-12-24T06:00:00.000Z');
  assert.equal(due({ time: '09:00', date: 'tomorrow' }), '2026-12-25T06:00:00.000Z');
  assert.equal(due({ time: '09:00', date: 'tomorrow' }, 'America/New_York'), '2026-12-24T14:00:00.000Z');
  assert.equal(due({ time: '00:05', date: '2027-01-01' }), '2026-12-31T21:05:00.000Z');
});

test('a time the clocks skip moves forward; a repeated one is the first', () => {
  const before = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(due({ time: '02:30', date: '2027-03-14' }, 'America/New_York', before), '2027-03-14T07:30:00.000Z');
  assert.equal(formatLocal(Date.parse('2027-03-14T07:30:00Z'), 'America/New_York'), 'Sunday 2027-03-14 03:30');
  assert.equal(due({ time: '01:30', date: '2027-11-07' }, 'America/New_York', before), '2027-11-07T05:30:00.000Z');
  assert.equal(due({ time: '03:30', date: '2027-11-07' }, 'America/New_York', before), '2027-11-07T08:30:00.000Z');
  assert.equal(due({ time: '02:30', date: '2027-03-28' }, 'Europe/Berlin', before), '2027-03-28T01:30:00.000Z');
});

test('the past and more than five years are refused', () => {
  assert.match(due({ time: '01:30' }), /has passed/u, 'this very minute');
  assert.match(due({ time: '01:00' }), /has passed/u);
  assert.match(due({ in_minutes: 0 }), /has passed/u);
  assert.match(due({ in_minutes: -5 }), /has passed/u);
  assert.equal(due({ time: '01:30', date: '2031-12-24' }), '2031-12-23T22:30:00.000Z', 'five years to the minute');
  assert.match(due({ time: '01:31', date: '2031-12-24' }), /more than 5 years/u);
  assert.match(due({ in_minutes: 1e300 }), /more than 5 years/u);
});

test('exactly one form, and each well formed', () => {
  for (const input of [{}, { date: 'tomorrow' }, { in_minutes: 5, time: '09:00' }]) assert.match(due(input), /either "in_minutes" or "time"/u);
  assert.match(due({ in_minutes: 5, date: 'tomorrow' }), /"date" goes with "time"/u);
  for (const in_minutes of ['5', Number.NaN, Number.POSITIVE_INFINITY, true]) assert.match(due({ in_minutes }), /"in_minutes" must be/u);
  for (const time of ['24:00', '9', '09:60', '9am', 900]) assert.match(due({ time }), /"time" must be/u);
  for (const date of ['2027-02-30', '24/12/2026', 'friday', 5]) assert.match(due({ time: '09:00', date }), /"date" must be/u);
});

test('only a zone this runtime knows is one', () => {
  assert.equal(validTimeZone('Asia/Riyadh'), 'Asia/Riyadh');
  for (const zone of [undefined, null, '', 'Mars/Base', '+03:00', 3, 'A'.repeat(65)]) assert.equal(validTimeZone(zone), null);
});

test('a delay reads in the largest fitting unit', () => {
  const minute = 60_000;
  assert.deepEqual([1, 45, 60, 90, 19 * 60, 47 * 60, 72 * 60].map((minutes) => formatDelay(minutes * minute)),
    ['in 1 min', 'in 45 min', 'in 1 h', 'in 1 h 30 min', 'in 19 h', 'in 47 h', 'in 3 days']);
});
