/**
 * ADR-268 §5: the store reads of a turn (token usage, stored fill), one implementation for
 * both generations. The installed generation and the database's tables pick the relations
 * (`store-generation.ts`); a refused store (ahead of the binary) reads as unknown.
 */
import fs from 'node:fs';

// eslint-disable-next-line boundaries/dependencies -- ADR-223: the read-only fill parser is a leaf; the context-guard barrel imports this module's tree.
import { lastOpenCodeFill } from '@/modules/context-guard/adapters/opencode.adapter.js';

import { resolveOpenCodeDatabasePathForUser } from '../opencode-home.js';

import type { OpenCodeStore, OpenCodeTokenUsage } from './opencode-adapter.js';
import { OPENCODE_STORE_AHEAD_CODE, type OpenCodeStoreHandle, isWritableLegacyStore, openOpenCodeStoreForMajor } from './store-generation.js';

type TokenRow = {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
};

/** The budget a session row reports, or null when it used nothing. */
function tokenUsageOf(row: TokenRow): OpenCodeTokenUsage | null {
  const inputTokens = Number(row.inputTokens || 0) + Number(row.cacheReadTokens || 0);
  const outputTokens = Number(row.outputTokens || 0);
  const used = Number(row.inputTokens || 0)
    + outputTokens
    + Number(row.reasoningTokens || 0)
    + Number(row.cacheReadTokens || 0)
    + Number(row.cacheWriteTokens || 0);
  if (used <= 0) {
    return null;
  }
  return { used, inputTokens, outputTokens, breakdown: { input: inputTokens, output: outputTokens } };
}

/** Runs `read` on the store at `dbPath`; null when it is missing, refused or unreadable. */
function readStore<T>(dbPath: string, generation: number, read: (store: OpenCodeStoreHandle) => T): T | null {
  if (!fs.existsSync(dbPath)) return null;
  let store: OpenCodeStoreHandle | null = null;
  try {
    const opened = openOpenCodeStoreForMajor(dbPath, generation);
    if (!opened.ok) return null;
    store = opened.store;
    return read(store);
  } catch {
    return null;
  } finally {
    store?.db.close();
  }
}

/** The session's token columns (an old schema without them reads as unknown). */
function readTokenRow(store: OpenCodeStoreHandle, sessionId: string): TokenRow | undefined {
  return store.db.prepare(`
    SELECT
      tokens_input AS inputTokens,
      tokens_output AS outputTokens,
      tokens_reasoning AS reasoningTokens,
      tokens_cache_read AS cacheReadTokens,
      tokens_cache_write AS cacheWriteTokens
    FROM ${store.relations.sessions} AS s
    WHERE id = ?
  `).get(sessionId) as TokenRow | undefined;
}

/** Server-side text (Arabic UI) of the turn refusal; the code is the contract. */
export const OPENCODE_STORE_AHEAD_TEXT =
  'تعذّر التحقق من مخزن محادثات OpenCode أو من نسخته الاحتياطية. لم تبدأ العملية.';

/** The refusal of a turn whose store is ahead of the installed binary. */
function storeAheadError(): Error & { code: string } {
  return Object.assign(new Error(OPENCODE_STORE_AHEAD_TEXT), { code: OPENCODE_STORE_AHEAD_CODE });
}

/** Only an absent file is safe to create. An existing legacy store needs an authorized backup. */
async function assertWritableStore(dbPath: string): Promise<void> {
  try {
    if (!fs.lstatSync(dbPath, { throwIfNoEntry: false })) return;
    const opened = openOpenCodeStoreForMajor(dbPath, null);
    if (!opened.ok) throw storeAheadError();
    const legacy = opened.store.generation === 1 && isWritableLegacyStore(opened.store.db);
    opened.store.db.close();
    if (opened.store.generation === 2) return;
    if (!legacy) throw storeAheadError();
    const { hasOpenCodeStoreBackup } = await import('../../../harness-update/opencode-crossing/store-contract.js');
    if (!hasOpenCodeStoreBackup(dbPath)) throw storeAheadError();
  } catch { throw storeAheadError(); }
}

/** The store reads of one installed generation. */
export function createOpenCodeStore(generation: number): OpenCodeStore {
  return Object.freeze({
    /**
     * OC-07: the token totals from the SPAWNING user's opencode.db (their isolated XDG data
     * dir). B-1551 M1: a spawn-vendor turn passes honorGrants:false — its own tree.
     */
    readTokenUsage(sessionId, userId = null, options = {}) {
      if (!sessionId) return null;
      const dbPath = resolveOpenCodeDatabasePathForUser(userId ?? null, options);
      const row = readStore(dbPath, generation, (store) => readTokenRow(store, sessionId));
      return row ? tokenUsageOf(row) : null;
    },
    /**
     * I8: the fill of a resumed session — input + cache-read tokens of its last assistant
     * message with usage, from the caller's own opencode.db. Null when unknown.
     */
    readStoredFill(callerId, sessionId) {
      const dbPath = resolveOpenCodeDatabasePathForUser(callerId);
      return readStore(dbPath, generation, (store) => {
        const rows = store.db.prepare(
          `SELECT data FROM ${store.relations.messages} AS m WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 50`,
        ).all(sessionId) as Array<{ data: string }>;
        return lastOpenCodeFill(rows).usedTokens;
      });
    },
    assertTurnStore: assertWritableStore,
  } satisfies OpenCodeStore);
}
