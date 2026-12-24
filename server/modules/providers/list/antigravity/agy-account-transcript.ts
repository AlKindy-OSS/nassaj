/**
 * ADR-280 §5 — which record of an Antigravity conversation a member's own turns continue.
 *
 * Always the one in that member's own home, whatever path nassaj's session list has: many old
 * conversations exist twice, in the server's old shared folder (the listed copy) and in the
 * member's tree (the one agy opens and writes). A transcript alone is not a conversation: agy opens
 * its own `conversations/<id>.db`, and answers "not found" without it (measured, 1.6.1).
 */
import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

import { getAgyBrainDir } from './agy-brain-dir.js';
import { AGY_BRAIN_UNDER_HOME, AGY_FULL_TRANSCRIPT_FILE } from './agy-brain-layout.js';
import { agyBrainOfTranscript } from './agy-progress.js';
import { AGY_BRAIN_ID_PATTERN } from './agy-session-ids.js';

export type AgyAccountTranscript =
  | { state: 'held'; recordPath: string; ownAccount: true }
  | { state: 'absent' }
  /** The home could not be read now: not proof of absence. */
  | { state: 'unreadable' };

/** agy cuts the middle out of long texts in the short file; releases before the full one have only that. */
const TRANSCRIPT_FILES = [AGY_FULL_TRANSCRIPT_FILE, 'transcript.jsonl'];

/** The record is the full transcript, which replaces the short one here as soon as agy writes it. */
export const isFullAgyTranscript = (recordPath: string): boolean => path.basename(recordPath) === AGY_FULL_TRANSCRIPT_FILE;

/**
 * The conversation's folder name, which is its session id; null for a row that only points at
 * another one, such as a launch's temporary `agy_` id: a conversation has a single address.
 */
function brainIdOf(sessionId: string): string | null {
  const recorded = agyBrainOfTranscript(sessionsDb.getSessionById(sessionId)?.jsonl_path)?.brainUUID ?? sessionId;
  return AGY_BRAIN_ID_PATTERN.test(sessionId) && recorded === sessionId ? sessionId : null;
}

/** `file` when it is there and is no link; else null. Its folder is a real path already. */
const own = (file: string): string | null => (fs.existsSync(file) && fs.realpathSync(file) === file ? file : null);

/** Looks for `sessionId` in the member's own home only; a link out of it, or turns on a granted account, do not count. */
export function agyAccountTranscript(sessionId: string, userId: number): AgyAccountTranscript {
  const id = brainIdOf(sessionId);
  // ADR-273: the account this conversation keeps, which may not be the member's current choice.
  if (resolveCredentialChoice({ user: userId, unit: 'agy', sessionId })?.grantedBy) return { state: 'absent' };
  const home = userConfigDir(userId, '');
  if (!id || path.resolve(getAgyBrainDir(userId)) !== path.resolve(home, AGY_BRAIN_UNDER_HOME)) return { state: 'absent' };
  try {
    const brains = path.join(fs.realpathSync(home), AGY_BRAIN_UNDER_HOME);
    const logs = path.join(brains, id, '.system_generated', 'logs');
    const conversations = path.join(brains, '..', 'conversations');
    // `existsSync` reads an unreadable folder as an empty one: these throw instead.
    fs.accessSync(logs, fs.constants.X_OK);
    fs.accessSync(conversations, fs.constants.X_OK);
    const transcript = TRANSCRIPT_FILES.map((name) => path.join(logs, name)).find((file) => fs.existsSync(file));
    const recordPath = transcript && own(path.join(conversations, `${id}.db`)) ? own(transcript) : null;
    return recordPath ? { state: 'held', recordPath, ownAccount: true } : { state: 'absent' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable' };
  }
}
