/**
 * ADR-281 §1 — the three reminder tools an agent gets, for whoever serves them: definitions,
 * the text that tells a model when to use them, and one call for one member. The member comes
 * from the run, never from the input. Times are answered in the member's zone.
 */

import { projectsDb, sessionsDb, uiPreferencesDb } from '@/modules/database/index.js';

import { formatDelay, formatLocal, resolveReminderTime, serverTimeZone, validTimeZone } from './reminder-time.js';
import { remindersDb } from './reminders.repository.js';

export const SET_REMINDER_TOOL = 'set_reminder';
export const LIST_REMINDERS_TOOL = 'list_reminders';
export const CANCEL_REMINDER_TOOL = 'cancel_reminder';

export const REMINDER_TEXT_MAX = 1000;
export const REMINDERS_PENDING_MAX = 100;
const LISTED_TEXT_MAX = 200;

/** Told to the model beside the tools: harnesses ship schedulers of their own that also claim "remind me". */
export const REMINDER_INSTRUCTIONS = `Any request to be reminded of something ("remind me ...", in any language, however short the delay) uses ${SET_REMINDER_TOOL}: `
  + 'it notifies the user in nassaj, even when this chat is closed. Never use CronCreate, ScheduleWakeup, a schedule skill, a scheduled task or a '
  + 'shell timer for a reminder: those wake an agent and never notify the user.';

export const REMINDER_TOOLS = [
  {
    name: SET_REMINDER_TOOL,
    description: 'Remind the user of something at a time they name: "remind me ...", in any language. nassaj notifies them then, and '
      + 'opens a new chat with the text ready to send. Use it only when the user asks for a reminder. It fires once and cannot repeat: if they asked for a '
      + 'repeated one, set the first and tell them plainly that it comes one time only. It never wakes you or runs '
      + `anything. Give in_minutes, or time with date. For another day than today or tomorrow, call ${LIST_REMINDERS_TOOL} first: it `
      + 'states the current local date. Afterwards tell the user the time this tool returned.',
    inputSchema: { type: 'object' as const, additionalProperties: false, required: ['text'],
      properties: {
        text: { type: 'string', description: `What to remind them of, in the user's language, at most ${REMINDER_TEXT_MAX} characters. `
          + 'Make it self-contained: the new chat knows nothing of this one.' },
        in_minutes: { type: 'number', description: 'Minutes from now, for "in an hour" and the like.' },
        time: { type: 'string', description: 'The user\'s local time, HH:MM on the 24-hour clock.' },
        date: { type: 'string', description: 'The day for "time": today (default), tomorrow or YYYY-MM-DD.' },
      } },
    // The model must see it without searching: the schedulers it ships with are always in view.
    _meta: { 'anthropic/alwaysLoad': true },
  },
  {
    name: LIST_REMINDERS_TOOL,
    description: 'The user\'s reminders that are not due yet, after a first line with their current local date, weekday, time and zone.',
    inputSchema: { type: 'object' as const, additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: CANCEL_REMINDER_TOOL,
    description: `Cancel one reminder that is not due yet. To correct one, cancel it and set it again with ${SET_REMINDER_TOOL}.`,
    inputSchema: { type: 'object' as const, additionalProperties: false, required: ['id'],
      properties: { id: { type: 'integer', description: `The number ${SET_REMINDER_TOOL} or ${LIST_REMINDERS_TOOL} gave.` } } },
  },
];

/** Whose reminders a call reaches, and the chat it comes from. */
export type ReminderCaller = { readonly userId: number; readonly sessionId: string | null; readonly cwd: string | null };
export type ReminderToolResult = { text: string; isError: boolean };

type Clock = { now: number; zone: string; known: boolean };

const ok = (text: string): ReminderToolResult => ({ text, isError: false });
const localNow = ({ now, zone }: Clock) => `${formatLocal(now, zone)} (${zone})`;
const refused = (reason: string, clock: Clock): ReminderToolResult => (
  { text: `refused: ${reason}. It is now ${localNow(clock)}.`, isError: true });
const zoneNote = ({ known }: Clock) => (known ? '' : ' The user\'s own time zone is not known yet, so this is the server\'s; tell them that.');

/** The zone the member's browser last reported, or null. */
export const memberTimeZone = (userId: number): string | null => validTimeZone(uiPreferencesDb.getUiPreferences(userId).timeZone);

/** The project of the chat that asks: its session's, else the one registered at the run's folder. */
function originProject({ sessionId, cwd }: ReminderCaller): string | null {
  const paths = [sessionId ? sessionsDb.getSessionById(sessionId)?.project_path : null, cwd];
  for (const path of paths) {
    const project = path ? projectsDb.getProjectPath(path) : null;
    if (project) return project.project_id;
  }
  return null;
}

function setReminder(caller: ReminderCaller, input: Record<string, unknown>, clock: Clock): ReminderToolResult {
  // SQLite ends a text at NUL when it measures it.
  const body = typeof input.text === 'string' ? input.text.replaceAll('\0', '').trim() : '';
  const length = [...body].length;
  if (length < 1 || length > REMINDER_TEXT_MAX) return refused(`"text" must be 1 to ${REMINDER_TEXT_MAX} characters`, clock);
  const time = resolveReminderTime(input, clock.now, clock.zone);
  if ('problem' in time) return refused(time.problem, clock);
  const row = remindersDb.add({ userId: caller.userId, originProject: originProject(caller), body, dueAt: time.dueAt },
    clock.now, REMINDERS_PENDING_MAX);
  if (!row) return refused(`the user already has ${REMINDERS_PENDING_MAX} reminders waiting; cancel one first`, clock);
  return ok(`Reminder ${row.id} set for ${formatLocal(row.due_at, clock.zone)} (${clock.zone}), ${formatDelay(row.due_at - clock.now)}. `
    + `Tell the user this time.${zoneNote(clock)}`);
}

/** One line of a reminder's text, cut where a list would grow out of hand. */
function listedText(body: string): string {
  const text = [...body.replace(/\s+/gu, ' ')];
  return text.length > LISTED_TEXT_MAX ? `${text.slice(0, LISTED_TEXT_MAX).join('')}…` : text.join('');
}

function listReminders({ userId }: ReminderCaller, _input: Record<string, unknown>, clock: Clock): ReminderToolResult {
  const rows = remindersDb.listPending(userId);
  return ok([
    `It is now ${localNow(clock)}.${zoneNote(clock)}`,
    rows.length > 0 ? `${rows.length} waiting:` : 'No reminder is waiting.',
    ...rows.map((row) => `${row.id} | ${formatLocal(row.due_at, clock.zone)} | ${JSON.stringify(listedText(row.body))}`),
  ].join('\n'));
}

function cancelReminder({ userId }: ReminderCaller, input: Record<string, unknown>, clock: Clock): ReminderToolResult {
  const id = Number(input.id);
  const row = Number.isSafeInteger(id) && id > 0 ? remindersDb.cancelPending(userId, id) : null;
  return row ? ok(`Reminder ${row.id} cancelled. Its text was: ${JSON.stringify(row.body)}`)
    : refused(`no reminder with that number is waiting; use ${LIST_REMINDERS_TOOL}`, clock);
}

const HANDLERS: Record<string, typeof setReminder> = {
  [SET_REMINDER_TOOL]: setReminder,
  [LIST_REMINDERS_TOOL]: listReminders,
  [CANCEL_REMINDER_TOOL]: cancelReminder,
};

/** What is wrong with a call that carries a field its tool does not have, or null: an ignored one would mislead the user. */
function unknownField(name: string, input: Record<string, unknown>): string | null {
  const allowed = Object.keys(REMINDER_TOOLS.find((tool) => tool.name === name)!.inputSchema.properties);
  if (Object.keys(input).every((key) => allowed.includes(key))) return null;
  const fields = allowed.length > 0 ? `only ${allowed.join(', ')}` : 'no fields';
  return `${name} takes ${fields}${name === SET_REMINDER_TOOL ? '; a reminder fires once and cannot repeat' : ''}`;
}

/** One call of a reminder tool for one member. */
export function callReminderTool(name: string, caller: ReminderCaller, input: Record<string, unknown>, now = Date.now()): ReminderToolResult {
  const known = memberTimeZone(caller.userId);
  const clock = { now, zone: known ?? serverTimeZone(), known: known !== null };
  const problem = unknownField(name, input);
  return problem ? refused(problem, clock) : HANDLERS[name]!(caller, input, clock);
}
