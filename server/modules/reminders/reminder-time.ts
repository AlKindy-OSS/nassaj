/**
 * ADR-281 §2 — when a reminder is due. The model names a delay or a wall-clock time; this
 * resolves it with the server's clock in the member's zone, so the model needs no clock.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_YEARS = 5;

export type ReminderTimeInput = { in_minutes?: unknown; time?: unknown; date?: unknown };
export type ResolvedReminderTime = { dueAt: number } | { problem: string };

/** The zone when it is an IANA name this runtime knows, else null. */
export function validTimeZone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z]/u.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

/** The zone the server itself runs in. */
export const serverTimeZone = (): string => validTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';

type Wall = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: string };

function wallAt(at: number, zone: string): Wall {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, calendar: 'gregory', numberingSystem: 'latn',
    hourCycle: 'h23', weekday: 'long', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    second: 'numeric' }).formatToParts(at).map(({ type, value }) => [type, value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour),
    minute: Number(parts.minute), second: Number(parts.second), weekday: parts.weekday };
}

/** How far the zone's wall clock is ahead of UTC at an instant. */
function offsetAt(at: number, zone: string): number {
  const wall = wallAt(at, zone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000;
}

/** The instant a wall-clock time stands for: the first of a repeated one; a skipped one moves forward. */
function instantOf(wallAsUtc: number, zone: string): number {
  const before = offsetAt(wallAsUtc - DAY_MS, zone);
  const after = offsetAt(wallAsUtc + DAY_MS, zone);
  const real = [wallAsUtc - before, wallAsUtc - after].filter((at) => at + offsetAt(at, zone) === wallAsUtc);
  return real.length > 0 ? Math.min(...real) : wallAsUtc - before;
}

const two = (value: number) => String(value).padStart(2, '0');

/** `Thursday 2026-12-24 09:00`, in the zone. */
export function formatLocal(at: number, zone: string): string {
  const { weekday, year, month, day, hour, minute } = wallAt(at, zone);
  return `${weekday} ${year}-${two(month)}-${two(day)} ${two(hour)}:${two(minute)}`;
}

/** `in 45 min`, `in 19 h`, `in 1 h 30 min` or `in 3 days`. */
export function formatDelay(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
  if (minutes < 60) return `in ${minutes} min`;
  if (ms >= 2 * DAY_MS) return `in ${Math.round(ms / DAY_MS)} days`;
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

/** Midnight of the named local day, as if that wall clock were UTC; null when it names no day. */
function dayOf(date: unknown, now: number, zone: string): number | null {
  if (date === undefined || date === 'today' || date === 'tomorrow') {
    const { year, month, day } = wallAt(now, zone);
    return Date.UTC(year, month - 1, day + (date === 'tomorrow' ? 1 : 0));
  }
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return null;
  const at = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== date ? null : at;
}

function atWallTime(time: unknown, date: unknown, now: number, zone: string): ResolvedReminderTime {
  const clock = typeof time === 'string' ? /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(time.trim()) : null;
  if (!clock) return { problem: '"time" must be HH:MM on the 24-hour clock' };
  const day = dayOf(date, now, zone);
  if (day === null) return { problem: '"date" must be today, tomorrow or a real YYYY-MM-DD' };
  return { dueAt: instantOf(day + Number(clock[1]) * HOUR_MS + Number(clock[2]) * MINUTE_MS, zone) };
}

function afterMinutes(minutes: unknown, now: number): ResolvedReminderTime {
  return typeof minutes === 'number' && Number.isFinite(minutes)
    ? { dueAt: Math.round(now + minutes * MINUTE_MS) } : { problem: '"in_minutes" must be a number' };
}

/** A field the model left out: some models fill every optional one with null or "". */
const given = (value: unknown) => (value === null || value === '' ? undefined : value);

/** The instant the input names, or what is wrong with it. */
export function resolveReminderTime(input: ReminderTimeInput, now: number, zone: string): ResolvedReminderTime {
  const minutes = given(input.in_minutes);
  const time = given(input.time);
  const date = given(input.date);
  if ((minutes === undefined) === (time === undefined)) return { problem: 'give either "in_minutes" or "time", not both and not neither' };
  if (minutes !== undefined && date !== undefined) return { problem: '"date" goes with "time", not with "in_minutes"' };
  const resolved = minutes === undefined ? atWallTime(time, date, now, zone) : afterMinutes(minutes, now);
  if ('problem' in resolved) return resolved;
  if (resolved.dueAt <= now) return { problem: 'that time has passed' };
  return resolved.dueAt > new Date(now).setUTCFullYear(new Date(now).getUTCFullYear() + MAX_YEARS)
    ? { problem: `that is more than ${MAX_YEARS} years away` } : resolved;
}
