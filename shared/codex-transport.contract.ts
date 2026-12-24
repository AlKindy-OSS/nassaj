/**
 * codex-transport.contract — WIRE CONTRACT and pure rules for the owner's Codex
 * transport switch (B-2038 stage 3, ADR-222 D11 as amended by the owner on
 * 2026-12-17: «خليه مفعل افتراضيا», the App Server transport is ON by default).
 *
 * REST (behind authenticateToken):
 *   GET /api/providers/codex/transport                         → CodexTransportResponse
 *       Every signed-in user gets the same answer.
 *   PUT /api/providers/codex/transport  ← CodexTransportUpdate → CodexTransportResponse
 *       requireRole('owner') + rate limiter. A body other than exactly
 *       `{ transport: 'app-server' | 'sdk' }` answers 400 `invalid_codex_transport`.
 *       A success writes the audit row `codex_transport_changed` in the same
 *       transaction as the row.
 *
 * The value applies to the NEXT Codex run; a running turn keeps its transport.
 * `app-server` runs the main Codex turn on `codex app-server` (needed for steer);
 * `sdk` selects `codex exec` unless a signed interactive member turn needs
 * the relay and the installed App Server is verified (ADR-280). That exception
 * affects the current turn only and does not change the stored preference.
 *
 * This file holds types, constants and pure functions; it reads no storage.
 */

export const CODEX_TRANSPORT_VALUES = Object.freeze(['app-server', 'sdk'] as const);
export type CodexTransport = (typeof CODEX_TRANSPORT_VALUES)[number];

/** Owner decision 2026-12-17: a node with no stored value runs the App Server transport. */
export const CODEX_TRANSPORT_DEFAULT: CodexTransport = 'app-server';
/** A stored value that cannot be read falls back to the long-proven path (ADR-222 D11). */
export const CODEX_TRANSPORT_CORRUPT_FALLBACK: CodexTransport = 'sdk';

export const CODEX_TRANSPORT_PATH = '/api/providers/codex/transport';
/** app_config namespace that only the codex-transport repository may write. */
export const CODEX_TRANSPORT_RESERVED_PREFIX = 'codex_transport';
/** The one app_config row. */
export const CODEX_TRANSPORT_KEY = 'codex_transport';
/** PUT 400 code. */
export const INVALID_CODEX_TRANSPORT_CODE = 'invalid_codex_transport';
/** GET 503 code when the stored row cannot be read at all. */
export const CODEX_TRANSPORT_UNAVAILABLE_CODE = 'codex_transport_unavailable';
/** Audit action written in the same transaction as the row. */
export const CODEX_TRANSPORT_AUDIT_ACTION = 'codex_transport_changed';

export interface CodexTransportResponse {
  /** Stored preference. An eligible relay turn may use a verified App Server for this turn only. */
  transport: CodexTransport;
  /** The value a node with nothing stored uses. */
  default: CodexTransport;
  /** True when nothing is stored and `transport` is the default. */
  isDefault: boolean;
}

export interface CodexTransportUpdate {
  transport: CodexTransport;
}

/** True for one of the two transport names. */
export function isCodexTransport(value: unknown): value is CodexTransport {
  return typeof value === 'string' && (CODEX_TRANSPORT_VALUES as readonly string[]).includes(value);
}

/**
 * The transport a stored raw value means: null (never saved) is the default, a
 * known name is itself, anything else is the corrupt fallback.
 */
export function parseStoredCodexTransport(raw: string | null): CodexTransport {
  if (raw === null) return CODEX_TRANSPORT_DEFAULT;
  return isCodexTransport(raw) ? raw : CODEX_TRANSPORT_CORRUPT_FALLBACK;
}

/** The update a PUT body carries, or null when the body is not exactly `{ transport }`. */
export function parseCodexTransportUpdate(body: unknown): CodexTransportUpdate | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'transport') return null;
  const { transport } = body as { transport: unknown };
  return isCodexTransport(transport) ? { transport } : null;
}
