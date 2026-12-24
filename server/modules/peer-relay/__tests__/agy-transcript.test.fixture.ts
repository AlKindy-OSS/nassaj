/**
 * An Antigravity conversation in a member's own tree, with the lines agy 1.6.1 writes (measured
 * with the real binary, ADR-280): the full transcript, and beside it the one with long texts cut.
 */
import fs from 'node:fs';
import path from 'node:path';

import { getConnection, sessionsDb } from '@/modules/database/index.js';

type Line = Record<string, unknown>;
const CUT_AT = 3300;

/** The brain folder of `id` under a member's isolated tree, or the server's old shared one (null). */
export const agyBrain = (home: string, userId: number | null, id: string): string => path.join(
  userId === null ? home : path.join(home, '.nassaj-users', String(userId)), '.gemini', 'antigravity-cli', 'brain', id);
export const agyLogs = (brain: string): string => path.join(brain, '.system_generated', 'logs');
/** The conversation itself, which agy opens; without it a transcript is only a leftover (measured, 1.6.1). */
export const agyStore = (brain: string): string => path.resolve(brain, '../../conversations', `${path.basename(brain)}.db`);
const fullFile = (brain: string) => path.join(agyLogs(brain), 'transcript_full.jsonl');

export const agyLines = (brain: string): Line[] => (fs.existsSync(fullFile(brain))
  ? fs.readFileSync(fullFile(brain), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line) : []);

/** agy keeps both ends of a long text in `transcript.jsonl` and drops its middle. */
const cut = (text: string) => (text.length <= CUT_AT ? text : `${text.slice(0, CUT_AT / 2)}\n<truncated>\n${text.slice(-CUT_AT / 2)}`);

/** Appends one step to both files. */
export function agyStep(brain: string, line: Line): void {
  fs.mkdirSync(agyLogs(brain), { recursive: true });
  const step = { step_index: agyLines(brain).length, status: 'DONE', created_at: new Date().toISOString(), ...line };
  fs.appendFileSync(fullFile(brain), `${JSON.stringify(step)}\n`);
  fs.appendFileSync(path.join(agyLogs(brain), 'transcript.jsonl'), `${JSON.stringify({ ...step, content: cut(String(line.content ?? '')) })}\n`);
}

export const agyUser = (brain: string, prompt: string, extra: Line = {}) => agyStep(brain, { source: 'USER_EXPLICIT', type: 'USER_INPUT',
  content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>`, ...extra });
export const agyAnswer = (brain: string, content: string, extra: Line = {}) => agyStep(brain, { source: 'MODEL', type: 'PLANNER_RESPONSE', content, ...extra });
export const agyNotice = (brain: string) => agyStep(brain, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\nnotice\n</SYSTEM_MESSAGE>' });

/** An old conversation of `owner` as nassaj lists it. `listedAt`: the brain its recorded path names, when another one. */
export function addAgySession(brain: string, input: { owner: number; project: string; attribution?: string; listedAt?: string }): void {
  agyUser(brain, 'an old question');
  agyAnswer(brain, 'an old answer');
  fs.mkdirSync(path.dirname(agyStore(brain)), { recursive: true });
  fs.writeFileSync(agyStore(brain), '');
  const sessionId = path.basename(brain);
  sessionsDb.createSession(sessionId, 'antigravity', input.project, sessionId, undefined, undefined,
    path.join(agyLogs(input.listedAt ?? brain), 'transcript.jsonl'));
  getConnection().prepare(`INSERT INTO session_participants (session_id, user_id, role, attribution)
    VALUES (?, ?, 'owner', ?)`).run(sessionId, input.owner, input.attribution ?? 'spawn');
}
