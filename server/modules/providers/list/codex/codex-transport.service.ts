/**
 * codex-transport.service (B-2038 stage 3, ADR-222 D11) — the owner's switch
 * between the two transports of the main Codex turn:
 *
 *   app-server  `codex app-server` over stdio (default, owner 2026-12-17)
 *   sdk         @openai/codex-sdk `codex exec` (the path before B-2038)
 *
 * The run reads it once at start (resolveCodexTransportSetting) and never
 * switches live. An unreadable row means `sdk` there, never a refusal: the
 * setting picks a transport, it is not an availability gate.
 */
// eslint-disable-next-line boundaries/dependencies -- the row and its strict audit commit in one transaction.
import { getConnection } from '@/modules/database/connection.js';
// eslint-disable-next-line boundaries/dependencies -- the one repository of the reserved codex_transport row.
import { codexTransportDb } from '@/modules/database/repositories/codex-transport.db.js';
// eslint-disable-next-line boundaries/dependencies -- the strict audit row commits in the same transaction as the row.
import { recordStrictAuditOnConnection } from '@/modules/database/repositories/audit-log.js';

import {
  CODEX_TRANSPORT_AUDIT_ACTION,
  isCodexTransport,
  CODEX_TRANSPORT_DEFAULT,
  parseCodexTransportUpdate,
  parseStoredCodexTransport,
  type CodexTransport,
  type CodexTransportResponse,
} from '../../../../../shared/codex-transport.contract.js';

/** Who saved the change; written to the audit row. */
export interface CodexTransportActor {
  userId: number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export type CodexTransportWriteResult =
  | { ok: true; response: CodexTransportResponse }
  | { ok: false; status: 400 };

function responseOf(raw: string | null): CodexTransportResponse {
  return { transport: parseStoredCodexTransport(raw), default: CODEX_TRANSPORT_DEFAULT, isDefault: raw === null };
}

/** The GET answer. Throws when the database cannot be read (the route answers 503). */
export function readCodexTransport(): CodexTransportResponse {
  return responseOf(codexTransportDb.readRaw());
}

/**
 * Null means a corrupt or unreadable preference. That forces SDK even for tool-bearing turns.
 */
export function resolveCodexTransportSetting(): CodexTransport | null {
  try {
    const raw = codexTransportDb.readRaw();
    if (raw === null) return CODEX_TRANSPORT_DEFAULT;
    return isCodexTransport(raw) ? raw : null;
  } catch (error) {
    console.warn('[Codex] transport setting unreadable; using the SDK transport', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function writeInTransaction(transport: CodexTransport, actor: CodexTransportActor): CodexTransportWriteResult {
  let from: CodexTransport | null;
  try { from = parseStoredCodexTransport(codexTransportDb.readRaw()); } catch { from = null; }
  codexTransportDb.writeRaw(transport);
  recordStrictAuditOnConnection(getConnection(), CODEX_TRANSPORT_AUDIT_ACTION, {
    userId: actor.userId,
    metadata: { from, to: transport },
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
  });
  return { ok: true, response: responseOf(transport) };
}

/**
 * The owner's save. The caller has checked the owner role. Row and audit
 * commit in one transaction; a body other than exactly `{ transport }` is 400.
 */
export function writeCodexTransport(body: unknown, actor: CodexTransportActor): CodexTransportWriteResult {
  const update = parseCodexTransportUpdate(body);
  if (!update) return { ok: false, status: 400 };
  return getConnection().transaction(() => writeInTransaction(update.transport, actor)).immediate();
}
