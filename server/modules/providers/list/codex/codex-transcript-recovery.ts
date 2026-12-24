import path from 'node:path';

import { parseStoredTimestampMs, participantsDb, sessionsDb } from '@/modules/database/index.js';
import { listCodexCredentialHomes } from '@/services/isolation/credential-extras.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';

import { resolveCodexHomeForUser } from './codex-home.js';
import { locateCodexRollout } from './codex-rollout-tail.js';
import { CodexSessionSynchronizer } from './codex-session-synchronizer.provider.js';

/** The Codex homes a participant of `sessionId` may have written it in: the one their run uses, then their own. */
function participantHomes(userId: number, sessionId: string): string[] {
  const choice = resolveCredentialChoice({ user: userId, unit: 'codex', sessionId });
  return [
    resolveCodexHomeForUser(userId, choice),
    userConfigDir(userId, '.codex'),
    ...listCodexCredentialHomes(userId).map(({ home }) => home),
  ];
}

/**
 * T-2260: finds the rollout of a recorded Codex session that has no transcript path yet, in the
 * homes of its own participants, and records it through the ordinary discovery writer (which
 * refuses any other member's tree). A home made after the watchers started is found this way.
 * Codex files a rollout by the local day the thread began, so only that day and the one before
 * are read. Best-effort: a failure leaves the row as it was.
 * @returns true when the row now has a path it did not have (any other harness: false)
 */
export async function recoverCodexTranscriptPath(sessionId: string): Promise<boolean> {
  try {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row || row.provider !== 'codex' || row.jsonl_path) return false;
    const startedAt = new Date(parseStoredTimestampMs(row.created_at) ?? Date.now());
    const homes = new Set(participantsDb.listBySession(sessionId).flatMap(({ userId }) => participantHomes(userId, sessionId)));
    for (const home of homes) {
      const file = await locateCodexRollout(sessionId, path.join(home, 'sessions'), null, startedAt);
      if (!file) continue;
      await new CodexSessionSynchronizer().synchronizeFile(file);
      if (sessionsDb.getSessionById(sessionId)?.jsonl_path) return true;
    }
  } catch (error) {
    console.warn('Could not look up a Codex transcript', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
  }
  return false;
}
