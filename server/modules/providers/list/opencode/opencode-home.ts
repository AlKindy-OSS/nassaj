import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { userDb } from '@/modules/database/index.js';
import { resolveCredentialChoice } from '@/services/isolation/credential-choice.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import { resolveProviderEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolvedKnob } from '@/services/isolation/resolved-knob.js';
import { readOptionalString } from '@/shared/utils.js';

import { withOpenCodeStore } from './opencode-store.js';

/**
 * opencode-home — OC-07: resolves WHICH opencode data dir(s) hold a user's
 * session database, credentials and config, honoring the per-user XDG_* env
 * isolation wired on the spawn path in resolveProviderEnv.
 *
 * resolveProviderEnv(userId, 'opencode') redirects XDG_DATA_HOME (and the other
 * three XDG base dirs) into ~/.nassaj-users/<userId>/, so an isolated user's
 * opencode.db lives under <userTree>/.local/share/opencode/. The session
 * synchronizer, the filesystem watcher and the read-side providers must resolve
 * the SAME dir(s) — otherwise an isolated user's sessions are written to their
 * tree yet never indexed, watched or surfaced (the exact codex B-152 bug).
 *
 * These helpers reuse the central resolver rather than re-deriving the isolated
 * path, so the admin sharing policy and the anonymous/shared fallback live in
 * exactly one place. In shared mode (the default) every helper collapses to the
 * single operator data dir, leaving the pre-OC-07 behavior byte-for-byte.
 */

/** The opencode.db filename inside an opencode data dir. */
const OPENCODE_DB_FILENAME = 'opencode.db';

/** The `opencode` subdir opencode creates under its XDG data home. */
const OPENCODE_DATA_SUBDIR = 'opencode';

/**
 * Operator (non-isolated / shared) opencode data dir: honors a server-level
 * XDG_DATA_HOME when present (opencode itself does), else ~/.local/share, then
 * appends the `opencode` subdir. This is the single dir used in shared mode.
 */
export function operatorOpenCodeDataHome(): string {
  const xdgDataHome = readOptionalString(process.env.XDG_DATA_HOME)
    ?? path.join(os.homedir(), '.local', 'share');
  return path.join(xdgDataHome, OPENCODE_DATA_SUBDIR);
}

const openCodeChoice = (userId: string | number | null, sessionId?: string) =>
  resolveCredentialChoice({ user: userId, unit: 'opencode', sessionId });

/**
 * Resolves one user's effective opencode data dir through the central resolver:
 * ~/.nassaj-users/<userId>/.local/share/opencode (or a grant home). A caller with
 * no member is refused (ADR-152 A1 §3.4), never given the operator dir.
 * `honorGrants: false` reads the member's OWN dir; otherwise the dir of the
 * member's current OpenCode choice (ADR-273: primary tree, own or shared), or of
 * the choice that conversation `sessionId` keeps.
 */
export function resolveOpenCodeDataHomeForUser(
  userId: string | number | null,
  options: { honorGrants?: boolean; sessionId?: string } = {},
): string {
  const credential = options.honorGrants === false ? null : openCodeChoice(userId, options.sessionId);
  const env = resolveProviderEnv(userId, 'opencode', process.env, 'chat', { credential });
  return path.join(resolvedKnob(env, 'XDG_DATA_HOME'), OPENCODE_DATA_SUBDIR);
}

/**
 * The DISTINCT set of opencode data dirs whose sessions must be indexed/watched:
 * the operator dir plus, when opencode is isolated, each registered user's
 * per-user opencode data dir. Deduped via a Set so that in shared mode every
 * user collapses back to the single operator dir (byte-for-byte the pre-OC-07
 * scan). Enumerating users is best-effort: any DB anomaly degrades to the
 * operator dir only rather than throwing, so a transient failure can never take
 * session indexing down.
 */
export function resolveOpenCodeDataHomes(): string[] {
  const homes = new Set<string>([operatorOpenCodeDataHome()]);

  try {
    for (const user of userDb.listUsers()) {
      homes.add(resolveOpenCodeDataHomeForUser(user.id));
      // T-1675: keep the member's OWN dir indexed while they run on a grant.
      homes.add(resolveOpenCodeDataHomeForUser(user.id, { honorGrants: false }));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to enumerate per-user opencode data dirs; using operator dir only', {
      error: message,
    });
  }

  return [...homes];
}

/**
 * The opencode.db path for one user (operator dir in shared mode). Callers with
 * an authenticated userId use this instead of the userId-less
 * getOpenCodeDatabasePath so isolated sessions read/write the right database.
 */
export function resolveOpenCodeDatabasePathForUser(
  userId: string | number | null,
  options: { honorGrants?: boolean; sessionId?: string } = {},
): string {
  return path.join(resolveOpenCodeDataHomeForUser(userId, options), OPENCODE_DB_FILENAME);
}

/**
 * Every opencode.db a session row may name, computed WITHOUT side effects (no
 * provisioning, no grant-home sweep): the operator DB, then each registered
 * member's own `<userTree>/.local/share/opencode/opencode.db`. A grant home only
 * links to its owner's tree, so the owner's entry covers it. Isolation policy is
 * not consulted: a DB written before a policy change still holds its sessions.
 * Readers must have authorised the session row (bound to a visible project)
 * before looking it up here by exact id.
 */
export function knownOpenCodeDatabasePaths(): string[] {
  try {
    return knownOpenCodeDatabasePathsStrict();
  } catch (error) {
    console.error('Failed to enumerate per-user opencode databases; using operator DB only', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [operatorOpenCodeDatabasePath()];
  }
}

/** Like knownOpenCodeDatabasePaths, but a failure to list member DBs throws (delete must not guess). */
function knownOpenCodeDatabasePathsStrict(): string[] {
  const paths = new Set<string>([operatorOpenCodeDatabasePath()]);
  for (const user of userDb.listUsers()) {
    paths.add(userConfigDir(user.id, path.join('.local', 'share', OPENCODE_DATA_SUBDIR, OPENCODE_DB_FILENAME)));
  }
  return [...paths];
}

/** ADR-241 D11 (qa round 2): where a session to be deleted lives, without ever guessing. */
export type OpenCodeDeleteLookup = { state: 'found'; dbPath: string } | { state: 'absent' } | { state: 'unknown'; reason: string };

/**
 * Delete-specific lookup: `found` in a readable opencode.db; `absent` only when every
 * known DB was read (a missing file or an unmigrated DB without a `session` table is
 * absent); `unknown` on any real read error (open failure, corrupt file, SQLITE_BUSY,
 * permission denied) or when the member DBs cannot be listed. Read-only.
 */
export function locateOpenCodeSessionForDelete(sessionId: string): OpenCodeDeleteLookup {
  let paths: string[];
  try {
    paths = knownOpenCodeDatabasePathsStrict();
  } catch {
    return { state: 'unknown', reason: 'member opencode databases could not be listed' };
  }
  let unknown: string | null = null;
  for (const dbPath of paths) {
    const presence = strictSessionPresence(dbPath, sessionId);
    if (presence === true) return { state: 'found', dbPath };
    if (presence === null) unknown = 'an opencode database could not be read';
  }
  return unknown ? { state: 'unknown', reason: unknown } : { state: 'absent' };
}

/** Whether the store at `dbPath` has the session row: true / false / null (refused store). Throws on a read error. */
function sessionRowPresence(dbPath: string, sessionId: string): boolean | null {
  return withOpenCodeStore(dbPath, (store) =>
    store.db.prepare(`SELECT 1 FROM ${store.relations.sessions} AS s WHERE id = ?`).get(sessionId) !== undefined);
}

/**
 * true / false (file missing, no session table, no row) / null (real read error, or a store
 * migrated by a newer OpenCode than the installed one: ADR-268 §5).
 */
function strictSessionPresence(dbPath: string, sessionId: string): boolean | null {
  if (!fsSync.existsSync(dbPath)) return false;
  try {
    return sessionRowPresence(dbPath, sessionId);
  } catch (error) {
    return error instanceof Error && /no such table: session$/.test(error.message) ? false : null;
  }
}

/** Whether `sessionId` is a row of `dbPath`: false when the file is absent, null when unreadable or refused. */
function openCodeSessionPresence(dbPath: string, sessionId: string): boolean | null {
  if (!fsSync.existsSync(dbPath)) return false;
  try {
    return sessionRowPresence(dbPath, sessionId);
  } catch {
    return null;
  }
}

/** The operator (shared) opencode.db, honoring a server-level XDG_DATA_HOME. */
export function operatorOpenCodeDatabasePath(): string {
  return path.join(operatorOpenCodeDataHome(), OPENCODE_DB_FILENAME);
}

/** Upper bound on remembered sessionId → opencode.db locations (oldest dropped first). */
const SESSION_DATABASE_MEMO_MAX = 512;

/** B-1669: sessionId → the opencode.db last found to hold it. Every hit is re-confirmed. */
const sessionDatabaseMemo = new Map<string, string>();

function rememberSessionDatabase(sessionId: string, dbPath: string): void {
  sessionDatabaseMemo.delete(sessionId);
  sessionDatabaseMemo.set(sessionId, dbPath);
  if (sessionDatabaseMemo.size > SESSION_DATABASE_MEMO_MAX) {
    const oldest = sessionDatabaseMemo.keys().next().value as string | undefined;
    if (oldest !== undefined) sessionDatabaseMemo.delete(oldest);
  }
}

/**
 * B-1669: the opencode.db that actually holds `sessionId`, or null when none does.
 *
 * The synchronizer indexes every member's own opencode.db, so a listed session
 * may live outside the operator DB. This walks knownOpenCodeDatabasePaths() in
 * its fixed order (operator DB first, then each member in listUsers order) and
 * returns the first DB whose `session` table has the exact id; an absent or
 * unreadable DB is skipped so it cannot hide a later match. Ids are unique in
 * practice; if one ever appeared twice, that fixed order decides.
 *
 * A remembered location costs one presence probe; a miss drops it and rescans.
 * Callers must already have authorised the session row (sessionsService runs
 * isSessionAccessibleByUser before any provider read) — the same contract as
 * knownOpenCodeDatabasePaths.
 */
export function findOpenCodeDatabaseForSession(sessionId: string): string | null {
  const remembered = sessionDatabaseMemo.get(sessionId);
  if (remembered !== undefined) {
    if (openCodeSessionPresence(remembered, sessionId) === true) return remembered;
    sessionDatabaseMemo.delete(sessionId);
  }
  for (const dbPath of knownOpenCodeDatabasePaths()) {
    if (dbPath === remembered) continue;
    if (openCodeSessionPresence(dbPath, sessionId) === true) {
      rememberSessionDatabase(sessionId, dbPath);
      return dbPath;
    }
  }
  return null;
}

/**
 * B-1551 M1: true only when `sessionId` lives in the grantor's opencode data dir
 * this member runs on under a credential grant AND is positively absent from the
 * member's OWN data dir. A spawn-vendor turn (own dir) cannot resume it. Any
 * read failure answers false, so opencode keeps the final word.
 */
export function isOpenCodeSessionOnlyOnGrantTree(
  userId: string | number | null,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId || userId === null || userId === '') return false;
  const own = resolveOpenCodeDataHomeForUser(userId, { honorGrants: false });
  const granted = resolveOpenCodeDataHomeForUser(userId);
  if (path.resolve(own) === path.resolve(granted)) return false;
  return openCodeSessionPresence(path.join(own, OPENCODE_DB_FILENAME), sessionId) === false
    && openCodeSessionPresence(path.join(granted, OPENCODE_DB_FILENAME), sessionId) === true;
}

/** ADR-280 §5: whether a member's own OpenCode turns can open a conversation, and where it is. */
export type OpenCodeAccountStore =
  | { state: 'held'; dbPath: string; /** False while they run on another member's account (a grant). */ ownAccount: boolean }
  | { state: 'absent' }
  /** The store could not be read now: not proof of absence. */
  | { state: 'unreadable' };

/**
 * Looks for `sessionId` only in the stores a turn of `userId` can run on; never in the old shared one.
 * The account is this conversation's (ADR-273: its pin, else the member's choice), as at its launch.
 */
export function openCodeAccountStore(sessionId: string, userId: number): OpenCodeAccountStore {
  const used = resolveOpenCodeDatabasePathForUser(userId, { sessionId });
  const own = resolveOpenCodeDatabasePathForUser(userId, { honorGrants: false });
  const presence = [...new Set([used, own])].map((dbPath) => ({ dbPath, held: openCodeSessionPresence(dbPath, sessionId) }));
  const found = presence.find(({ held }) => held === true);
  if (found) return { state: 'held', dbPath: found.dbPath, ownAccount: !openCodeChoice(userId, sessionId)?.grantedBy };
  return { state: presence.some(({ held }) => held === null) ? 'unreadable' : 'absent' };
}

/** False only when the store in `dataHome` (an `XDG_DATA_HOME`) positively lacks the conversation. */
export function openCodeDataHomeMayHold(dataHome: string, sessionId: string): boolean {
  return openCodeSessionPresence(path.join(dataHome, OPENCODE_DATA_SUBDIR, OPENCODE_DB_FILENAME), sessionId) !== false;
}

/**
 * Derives the owning opencode data dir from a changed opencode.db path. opencode
 * writes its DB at <dataHome>/opencode.db, so the data dir is simply the parent
 * directory. Lets the single-file (watcher-triggered) sync build its lookup from
 * the SAME tree the changed file lives in, regardless of which user owns it.
 */
export function openCodeDataHomeForSessionFile(filePath: string): string {
  return path.dirname(filePath);
}

/**
 * The nassaj user id that OWNS an opencode data dir — the attribution target for
 * externally-created (TUI) sessions found in that dir (T-857, part ب).
 *
 * Data-provenance ownership, honoring the exact isolation map wired on the spawn
 * path (resolveProviderEnv → resolveOpenCodeDataHomeForUser):
 *   - The SHARED operator dir (~/.local/share/opencode, the only dir in shared
 *     mode) belongs to the PLATFORM OWNER (userDb.getPlatformOwnerId — the
 *     role='owner' account the whole server treats as super-user). Attributing
 *     the operator dir to a specific human keeps the visibility semantics of
 *     ADR-052 intact WITHOUT poking a hole in NATIVE_SESSION_PREDICATE.
 *   - A per-user isolated dir (~/.nassaj-users/<id>/.local/share/opencode, only
 *     when opencode is isolated) belongs to THAT user — matched by comparing the
 *     resolved isolated dir for each registered user against this dir.
 *
 * Comparison is on resolved absolute paths so a trailing-slash or relative form
 * can never mis-match. Best-effort: any DB/enumeration anomaly degrades to the
 * platform owner (or null when no user exists at all) rather than throwing —
 * attribution must never take session indexing down. Returns null only when the
 * install has no users yet, in which case the caller simply skips attribution.
 */
export function resolveOpenCodeDataHomeOwner(dataHome: string): number | null {
  const operatorDir = path.resolve(operatorOpenCodeDataHome());
  const target = path.resolve(dataHome);

  if (target !== operatorDir) {
    try {
      // T-1675: match each member's OWN dir, not the grantor's dir they may be
      // running on — a dir belongs to the member whose tree it is in.
      for (const user of userDb.listUsers()) {
        if (path.resolve(resolveOpenCodeDataHomeForUser(user.id, { honorGrants: false })) === target) {
          return Number(user.id);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('Failed to resolve per-user opencode data dir owner; using platform owner', {
        error: message,
      });
    }
  }

  try {
    return userDb.getPlatformOwnerId();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to resolve platform owner for opencode attribution', { error: message });
    return null;
  }
}
