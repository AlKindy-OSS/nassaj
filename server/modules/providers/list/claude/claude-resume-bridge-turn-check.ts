/**
 * ADR-269 G1: the run-time guard of a shared-writer turn, replacing the CLI version list.
 *
 * Risk: a CLI that writes the transcript by rename replaces the writer's `<sid>.jsonl`
 * link with a private file, so the turn never reaches the conversation's one recorded
 * transcript. After each bridged turn the link must still be a link to the recorded file,
 * and the recorded file must keep its inode and not shrink. On a violation the stray node
 * is kept (renamed aside, never deleted), the link is restored, the event is audited as
 * `shared_write_link_replaced`, and the writer alone is told the turn was not saved in the
 * shared conversation.
 *
 * A stray left by a crash or a drain before that check is repaired at the next turn start
 * ({@link repairStrayBeforeTurn}), the same way, but only when it is a copy of the intact
 * recorded transcript (its bytes begin with all of the recorded file); anything else stays
 * a `shared_write_transcript_conflict`.
 */

import fs from 'node:fs';

import * as database from '@/modules/database/index.js';

import type { BridgeLinkSnapshot, ResumeBridgeResult } from './claude-resume-bridge.js';

export const SHARED_WRITE_LINK_REPLACED = 'shared_write_link_replaced';

export type BridgeTurnCheck =
  | { state: 'not_checked' }
  | { state: 'intact'; grew: boolean }
  | { state: 'replaced'; strayPath: string | null; linkRestored: boolean; recordedKept: boolean };

/** The chat notice for the writer (`kind: 'notice'`, translated on the client by its code). */
export type SharedWriteLinkNotice = {
  kind: 'notice';
  noticeCode: typeof SHARED_WRITE_LINK_REPLACED;
  noticeLevel: 'warning';
  content: string;
  audienceUserId: number | string | null;
  sessionId: string;
  provider: 'claude';
};

export type LinkRepairAudit = {
  userId: number | string | null;
  sessionId: string;
  strayKept: boolean;
  linkRestored: boolean;
  recordedKept: boolean;
  /** Set when the repair ran at the next turn start (qa item 4), not after the turn. */
  phase?: 'turn_start';
};
type AuditPayload = LinkRepairAudit;

export type BridgeTurnCheckDeps = {
  audit: (payload: AuditPayload) => void;
  now: () => number;
};

export type BridgeTurnContext = {
  userId: number | string | null;
  sessionId: string;
  notify: (notice: SharedWriteLinkNotice) => void;
};

type LinkState = 'link' | 'absent' | 'stray' | 'unreadable';

function readLinkState(snapshot: BridgeLinkSnapshot): LinkState {
  try {
    const stat = fs.lstatSync(snapshot.link);
    return stat.isSymbolicLink() && fs.readlinkSync(snapshot.link) === snapshot.file ? 'link' : 'stray';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/** True when the recorded file is the same inode and did not shrink. */
function recordedKept(snapshot: BridgeLinkSnapshot): { kept: boolean; grew: boolean } {
  try {
    const { ino, size } = fs.statSync(snapshot.file);
    return { kept: ino === snapshot.ino && size >= snapshot.size, grew: size > snapshot.size };
  } catch {
    return { kept: false, grew: false };
  }
}

/** Renames the stray node aside under a fresh name (never deleted); null when it could not move. */
function preserveStray(link: string, now: number): string | null {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const target = `${link}.stray-${now}${attempt ? `-${attempt}` : ''}`;
    if (fs.existsSync(target)) continue;
    try {
      fs.renameSync(link, target);
      return target;
    } catch {
      return null;
    }
  }
  return null;
}

function restoreLink(snapshot: Pick<BridgeLinkSnapshot, 'link' | 'file'>): boolean {
  try {
    fs.symlinkSync(snapshot.file, snapshot.link);
    return true;
  } catch {
    return false;
  }
}

/** Records `shared_write_link_replaced` (ids and flags only). Never throws. */
export function auditLinkReplaced(payload: AuditPayload): void {
  const { userId, ...metadata } = payload;
  try {
    database.auditLogDb.record(SHARED_WRITE_LINK_REPLACED, {
      userId: typeof userId === 'number' ? userId : Number(userId) || null, metadata,
    });
  } catch (error) {
    console.warn('[ADR-269] shared_write_link_replaced audit not recorded', {
      sessionId: payload.sessionId, error: (error as NodeJS.ErrnoException | null)?.code ?? 'error',
    });
  }
}

const DEFAULT_DEPS: BridgeTurnCheckDeps = { audit: auditLinkReplaced, now: Date.now };

/**
 * After a bridged shared-writer turn (`file_link` mode): verifies the writer's link and the
 * recorded file, and repairs a replaced link without deleting anything. Any other result
 * (not bridged, same tree, refused) is `not_checked`. Never throws.
 */
export function checkClaudeResumeBridgeAfterTurn(
  result: ResumeBridgeResult | null | undefined,
  context: BridgeTurnContext,
  overrides: Partial<BridgeTurnCheckDeps> = {},
): BridgeTurnCheck {
  const snapshot = result?.link;
  if (!snapshot) return { state: 'not_checked' };
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const linkState = readLinkState(snapshot);
  if (linkState === 'unreadable') return { state: 'not_checked' };
  const recorded = recordedKept(snapshot);
  if (linkState === 'link' && recorded.kept) return { state: 'intact', grew: recorded.grew };
  const strayPath = linkState === 'stray' ? preserveStray(snapshot.link, deps.now()) : null;
  const linkFree = linkState === 'absent' || strayPath !== null;
  const linkRestored = linkState !== 'link' && linkFree && recorded.kept && restoreLink(snapshot);
  deps.audit({
    userId: context.userId, sessionId: context.sessionId,
    strayKept: strayPath !== null, linkRestored, recordedKept: recorded.kept,
  });
  try {
    context.notify({
      kind: 'notice', noticeCode: SHARED_WRITE_LINK_REPLACED, noticeLevel: 'warning',
      content: 'This turn was not saved in the shared conversation; its copy was kept aside.',
      audienceUserId: context.userId, sessionId: context.sessionId, provider: 'claude',
    });
  } catch {
    /* the audit row stands; a closed socket must not fail the run's cleanup */
  }
  return { state: 'replaced', strayPath, linkRestored, recordedKept: recorded.kept };
}

const COMPARE_CHUNK = 1 << 20;

/** True when `stray` is a single-link regular file whose bytes begin with all of `recorded`. */
function isCopyOfRecorded(stray: string, recorded: string): boolean {
  let strayFd: number | null = null;
  let recordedFd: number | null = null;
  try {
    const strayStat = fs.lstatSync(stray);
    const recordedSize = fs.statSync(recorded).size;
    if (!strayStat.isFile() || strayStat.nlink !== 1 || strayStat.size < recordedSize) return false;
    strayFd = fs.openSync(stray, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    recordedFd = fs.openSync(recorded, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    return samePrefix(strayFd, recordedFd, recordedSize);
  } catch {
    return false;
  } finally {
    if (strayFd !== null) fs.closeSync(strayFd);
    if (recordedFd !== null) fs.closeSync(recordedFd);
  }
}

function samePrefix(aFd: number, bFd: number, length: number): boolean {
  const a = Buffer.alloc(COMPARE_CHUNK);
  const b = Buffer.alloc(COMPARE_CHUNK);
  for (let offset = 0; offset < length; offset += COMPARE_CHUNK) {
    const want = Math.min(COMPARE_CHUNK, length - offset);
    if (fs.readSync(aFd, a, 0, want, offset) !== want || fs.readSync(bFd, b, 0, want, offset) !== want) return false;
    if (!a.subarray(0, want).equals(b.subarray(0, want))) return false;
  }
  return true;
}

/**
 * Turn start (qa item 4): when a regular file sits where the writer's link to the
 * recorded transcript should be and it is a copy of that (intact, already verified by
 * the caller) transcript, keeps it aside (never deleted), restores the link and audits.
 * Returns false (nothing touched) for anything else; the caller then refuses as before.
 * Never throws.
 */
export function repairStrayBeforeTurn(
  link: string,
  recordedFile: string,
  context: { userId: number | string | null; sessionId: string },
  overrides: Partial<BridgeTurnCheckDeps> = {},
): boolean {
  if (!isCopyOfRecorded(link, recordedFile)) return false;
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const strayPath = preserveStray(link, deps.now());
  if (strayPath === null) return false;
  const linkRestored = restoreLink({ link, file: recordedFile });
  deps.audit({
    userId: context.userId, sessionId: context.sessionId,
    strayKept: true, linkRestored, recordedKept: true, phase: 'turn_start',
  });
  return linkRestored;
}
