import fsSync from 'node:fs';
import path from 'node:path';

import { participantsDb, sessionsDb, sessionTombstonesDb } from '@/modules/database/index.js';
import { redactLiteralSecrets } from '@/services/isolation/opencode-qwen-plan.js';
import { redactTitleText } from '@/services/permission-parity/server-tool-output-redactor.js';
// eslint-disable-next-line boundaries/no-unknown -- B-1757: the same title cleaner session-title-source uses.
import { toTitleText } from '@/services/session-title-text.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import {
  normalizeProviderTimestamp,
  normalizeSessionName,
  readJsonRecord,
  readOptionalString,
} from '@/shared/utils.js';

import { stripRuntimeInstructionsPrefix } from '../../../../../shared/documentSharingInstructions.js';
import { stripHookContext } from '../../../../../shared/hookContext.js';
import {
  isPlaceholderSessionTitle,
  isReplaceableStoredTitle,
  promptTitleText,
} from '../../shared/session-title-source.js';

import { isDetachedAgentRun } from './adapter/bridge-run.js';
import {
  openCodeDataHomeForSessionFile,
  resolveOpenCodeDataHomeOwner,
  resolveOpenCodeDataHomes,
} from './opencode-home.js';
import { collectOpenCodeSessionSecrets } from './opencode-redaction-secrets.js';
import { type OpenCodeStoreHandle, type OpenCodeStoreOpening, openCodeRelationColumns, openOpenCodeStore } from './opencode-store.js';
import { unwrapOpenCodeRunArgument } from './opencode-run-argument.js';

type OpenCodeSessionRow = {
  id: string;
  parent_id: string | null;
  directory: string | null;
  title: string | null;
  time_created: number | null;
  time_updated: number | null;
  worktree: string | null;
  agent: string | null;
  permission: string | null;
};

type SynchronizeRowsResult = {
  processed: number;
  firstSessionId: string | null;
};

/** Opens the store; a database that cannot be read is warned about and skipped like a failed query. */
function openStoreOrWarn(dbPath: string): OpenCodeStoreOpening | null {
  try {
    return openOpenCodeStore(dbPath);
  } catch (error) {
    console.warn('[OpenCodeProvider] Failed to synchronize sessions:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Session indexer for OpenCode's SQLite-backed session store.
 *
 * Provider-agnostic within opencode: a GLM carrier turn (GL-8) writes to the SAME
 * per-user opencode.db as any other opencode session, so the OC-07 per-user scan
 * (resolveOpenCodeDataHomes) already indexes carrier sessions under the right owner
 * with no carrier-specific branch — the only GL-9 addition here is B-172 child-thread
 * dedup (see upsertSession).
 */
export class OpenCodeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'opencode' as const;

  /**
   * Scans every opencode.db (operator + each isolated user's, OC-07) and upserts
   * active sessions into DB. In shared mode resolveOpenCodeDataHomes collapses to
   * the single operator dir, so this is byte-for-byte the pre-OC-07 scan.
   */
  async synchronize(since?: Date): Promise<number> {
    let processed = 0;
    for (const dataHome of resolveOpenCodeDataHomes()) {
      const dbPath = path.join(dataHome, 'opencode.db');
      // Each data dir's owner (operator dir → platform owner, an isolated dir →
      // its user) is the attribution target for the externally-created sessions
      // it holds (T-857, part ب).
      const ownerUserId = resolveOpenCodeDataHomeOwner(dataHome);
      processed += this.synchronizeRows(dbPath, ownerUserId, since).processed;
    }
    return processed;
  }

  /**
   * Handles watcher changes for a specific opencode.db (its owning data dir is
   * the file's parent, so an isolated user's DB syncs from its own tree).
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (path.basename(filePath) !== 'opencode.db') {
      return null;
    }

    const dataHome = openCodeDataHomeForSessionFile(filePath);
    const dbPath = path.join(dataHome, 'opencode.db');
    const ownerUserId = resolveOpenCodeDataHomeOwner(dataHome);
    const result = this.synchronizeRows(dbPath, ownerUserId, undefined, 1);
    return result.firstSessionId;
  }

  private synchronizeRows(
    dbPath: string,
    ownerUserId: number | null,
    since?: Date,
    limit?: number,
  ): SynchronizeRowsResult {
    if (!fsSync.existsSync(dbPath)) {
      return { processed: 0, firstSessionId: null };
    }

    const opened = openStoreOrWarn(dbPath);
    if (!opened) {
      return { processed: 0, firstSessionId: null };
    }
    if (!opened.ok) {
      // ADR-268 §5: a store migrated by a newer OpenCode than the installed one is not listed.
      console.warn('[OpenCodeProvider] Skipped an OpenCode database:', opened.refusal);
      return { processed: 0, firstSessionId: null };
    }
    const { store } = opened;
    const { db, relations } = store;
    try {
      const sinceMillis = since?.getTime() ?? null;
      const limitClause = limit ? 'LIMIT ?' : '';
      const params = limit ? [sinceMillis, sinceMillis, limit] : [sinceMillis, sinceMillis];
      const columns = openCodeRelationColumns(store, relations.sessions);
      const rows = db.prepare(`
        SELECT
          s.id AS id,
          s.parent_id AS parent_id,
          s.directory AS directory,
          s.title AS title,
          s.time_created AS time_created,
          s.time_updated AS time_updated,
          p.worktree AS worktree,
          ${columns.includes('agent') ? 's.agent' : 'NULL'} AS agent,
          ${columns.includes('permission') ? 's.permission' : 'NULL'} AS permission
        FROM ${relations.sessions} AS s
        LEFT JOIN project p ON p.id = s.project_id
        WHERE s.time_archived IS NULL
          AND (? IS NULL OR COALESCE(s.time_updated, s.time_created, 0) >= ?)
        ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC, s.id DESC
        ${limitClause}
      `).all(...params) as OpenCodeSessionRow[];

      // B-172 dedup: opencode stamps a non-null `parent_id` on every CHILD session — a
      // subagent thread the carrier (or any opencode agent) spawns under a top-level
      // conversation. Each child carries the same directory + a near-identical
      // auto-title, so indexing each one as its own row reproduced the "one conversation
      // repeated dozens of times" sidebar bug (B-172, the codex-parity fix). Parents are
      // upserted FIRST, then children are folded — never registered as their own row,
      // only bumping the parent's freshness. The two-pass order guarantees the parent
      // row exists before its (newer, so scanned-first) children try to bump it, since
      // the query returns newest-first; bumpSessionUpdatedAt stays a safe no-op for any
      // orphan child whose parent is absent.
      const parentRows: OpenCodeSessionRow[] = [];
      const childRows: OpenCodeSessionRow[] = [];
      for (const row of rows) {
        if (readOptionalString(row.parent_id)) {
          childRows.push(row);
        } else {
          parentRows.push(row);
        }
      }

      let processed = 0;
      let firstSessionId: string | null = null;
      for (const row of parentRows) {
        // A Nassaj-spawned conversation stays visible even with a custom agent or bridge title.
        if (isDetachedAgentRun(row, store.generation) && !participantsDb.hasAnySpawn(row.id)) continue;
        const indexedSessionId = this.upsertSession(store, row, ownerUserId);
        if (!indexedSessionId) {
          continue;
        }

        if (!firstSessionId) {
          firstSessionId = indexedSessionId;
        }
        processed += 1;
      }

      for (const row of childRows) {
        this.foldChildSession(row);
      }

      return { processed, firstSessionId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[OpenCodeProvider] Failed to synchronize sessions:', message);
      return { processed: 0, firstSessionId: null };
    } finally {
      db.close();
    }
  }

  private upsertSession(
    store: OpenCodeStoreHandle,
    row: OpenCodeSessionRow,
    ownerUserId: number | null,
  ): string | null {
    const sessionId = readOptionalString(row.id);
    const projectPath = readOptionalString(row.directory) ?? readOptionalString(row.worktree);
    if (!sessionId || !projectPath) {
      return null;
    }
    // ADR-241 D11: a conversation the user hard-deleted is never re-indexed, even if
    // opencode.db still (or again) holds it.
    if (sessionTombstonesDb.isTombstoned(sessionId)) {
      return null;
    }

    const fallbackTitle = 'Untitled OpenCode Session';
    const existingName = sessionsDb.getSessionById(sessionId)?.custom_name;
    // T-1906 / ADR-200 §8: a title/first prompt read from opencode.db never
    // carries a key of any sender in the session or of the data dir's owner.
    // T-1801 M3: parity spawns run without OpenCode's title agent, so the name comes from the
    // first prompt; it is redacted with the model profile too (known values, shapes).
    const redact = (text: string | undefined) => redactTitleText(redactLiteralSecrets(
      text,
      collectOpenCodeSessionSecrets(sessionId, { dataHome: path.dirname(store.db.name), extraUserIds: [ownerUserId] }),
    ));
    const nextName = this.resolveSessionName(store, sessionId, row.title, existingName, redact);

    // OpenCode stores every session in one shared sqlite database, so jsonl_path
    // must stay null to avoid deleting opencode.db when one app session is removed.
    sessionsDb.recordDiscoveredSession({
      sessionId,
      provider: this.provider,
      projectPath,
      customName: normalizeSessionName(nextName, fallbackTitle),
      createdAt: normalizeProviderTimestamp(row.time_created),
      updatedAt: normalizeProviderTimestamp(row.time_updated ?? row.time_created),
      jsonlPath: null,
      origin: 'watcher',
    });

    // Data-provenance attribution (T-857, part ب): an opencode session created
    // outside this server (a TUI run, or any spawn that did not flow through the
    // web recordSpawn path) has no participant row, so it fails the "native
    // session" predicate and never appears in the conversations list. Attribute
    // it to the owner of the data dir it came from — WITHOUT touching the
    // predicate. Idempotent: skipped once the session already has an owner, so a
    // web-spawned session (already recorded) is never re-attributed and a repeat
    // rescan never inflates message_count. This also backfills the sessions that
    // were indexed before this fix shipped, on the first synchronize after
    // deploy. recordSpawn self-heals the parent row and never throws.
    //
    // B-477 — the row is written as attribution='provenance', which is the whole
    // point of this call: it NAMES the conversation without granting anyone
    // rights over it. In shared mode this resolves to the platform owner for
    // every member's session (the data dir is the operator's), and this write
    // BEATS the spawn path on every new session — opencode commits the row to
    // its own DB before it prints the id the spawn path is still waiting for, so
    // "synchronizer first" is the normal order, not a rare race. Marked as
    // inferred, that no longer matters: the real spawner takes the owner badge
    // when their id finally arrives, and until then nobody has gained anything.
    // B-1620: no row means discovery refused the path (temp/test/protected root),
    // and a row frozen under an unregistered temp root stays frozen: provenance
    // must neither resurrect nor attribute it.
    const recorded = sessionsDb.getSessionById(sessionId);
    if (!recorded || sessionsDb.isWatcherFrozenProjectPath(recorded.project_path)) return null;
    if (ownerUserId !== null && !participantsDb.hasParticipant(sessionId)) {
      participantsDb.recordSpawn(sessionId, ownerUserId, {
        provider: this.provider,
        projectPath,
        attribution: 'provenance',
      });
    }

    return sessionId;
  }

  /**
   * B-172: folds a CHILD session (non-null parent_id) under its parent instead of
   * indexing it as a standalone row. Best-effort bump of the parent's updated_at keeps
   * the conversation surfacing recent activity. bumpSessionUpdatedAt is a strict no-op
   * when the parent row is missing or the bump would rewind it, so a folded child can
   * NEVER create, resurrect or rewind a session row.
   */
  private foldChildSession(row: OpenCodeSessionRow): void {
    const parentId = readOptionalString(row.parent_id);
    if (!parentId) {
      return;
    }
    sessionsDb.bumpSessionUpdatedAt(
      parentId,
      normalizeProviderTimestamp(row.time_updated ?? row.time_created),
    );
  }

  /**
   * B-1668: the session's name. OpenCode's default `New session - <ISO>` title
   * is a placeholder, never a name. A stored name is kept — a rename included —
   * unless it is replaceable, or it is only the derived first prompt and
   * OpenCode has since generated a real title, which then wins.
   *
   * B-1757: OpenCode's title agent reads the whole first prompt, so when that
   * prompt opened with Nassaj's runtime prefix the title describes the prefix
   * ("Nassaj document sharing…"). Then the user's question names the session,
   * and a stored name that is only that title is replaced too.
   */
  private resolveSessionName(
    store: OpenCodeStoreHandle,
    sessionId: string,
    rawRowTitle: string | null,
    existingName: string | null | undefined,
    redact: (text: string | undefined) => string | undefined,
  ): string | undefined {
    const rowTitle = toTitleText(readOptionalString(rawRowTitle));
    const generatedTitle = rowTitle && !isPlaceholderSessionTitle(rowTitle) ? redact(rowTitle) : undefined;
    const prompt = this.readFirstPrompt(store, sessionId, redact);
    const realRowTitle = prompt.injectedPrefix ? undefined : generatedTitle;

    if (existingName && !isReplaceableStoredTitle(existingName)) {
      const derivedFromPrompt = existingName === normalizeSessionName(prompt.title, '');
      const fromPrefixTitle = prompt.injectedPrefix && existingName === generatedTitle;
      if (!fromPrefixTitle && (!realRowTitle || !derivedFromPrompt)) return existingName;
    }
    return realRowTitle ?? prompt.title;
  }

  /**
   * Title text of the first user text part that survives cleaning (bounded
   * scan), and whether the first user text carried the runtime prefix.
   */
  private readFirstPrompt(
    { db, relations }: OpenCodeStoreHandle,
    sessionId: string,
    redact: (text: string | undefined) => string | undefined,
  ): { title: string | undefined; injectedPrefix: boolean } {
    let injectedPrefix = false;
    try {
      const rows = db.prepare(`
        SELECT p.data AS data
        FROM ${relations.messages} AS m
        INNER JOIN ${relations.parts} AS p
          ON p.session_id = m.session_id
         AND p.message_id = m.id
        WHERE m.session_id = ?
          AND json_extract(m.data, '$.role') = 'user'
          AND json_extract(p.data, '$.type') = 'text'
        ORDER BY COALESCE(m.time_created, 0), COALESCE(p.time_created, 0)
        LIMIT 8
      `).all(sessionId) as Array<{ data: string | null }>;

      for (const [index, row] of rows.entries()) {
        const part = readJsonRecord(row.data);
        // B-1756: OpenCode's own continue prompt after a compaction is not a question.
        if (part?.synthetic === true) continue;
        const stored = readOptionalString(part?.text);
        const text = stored === undefined ? undefined : stripHookContext(unwrapOpenCodeRunArgument(stored));
        const body = text === undefined ? undefined : stripRuntimeInstructionsPrefix(text);
        if (index === 0) injectedPrefix = body !== text;
        const title = promptTitleText(redact(body));
        if (title) return { title, injectedPrefix };
      }
    } catch {
      // An unreadable opencode.db leaves the session untitled.
    }
    return { title: undefined, injectedPrefix };
  }
}
