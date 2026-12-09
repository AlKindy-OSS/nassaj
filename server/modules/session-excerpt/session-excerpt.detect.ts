/**
 * ADR-249 §1: server-side detection of pasted session ids and links. Bare ids
 * are UUIDs only; any other id form (OpenCode `ses_…`) is recognized only inside
 * a `/session/<id>` link, so ordinary words never match.
 */

export const SESSION_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
export const SESSION_LINK =
  /https?:\/\/[^\s/]+(?:\/[^\s?#]*)?\/session\/([A-Za-z0-9%][A-Za-z0-9_.:%-]{0,255})(?:[?#]\S*)?/giu;
const LINK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u;
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Bounds the work on an attacker-sized message. */
const MAX_TOKENS = 32;

export type SessionToken = { id: string; via: 'uuid' | 'link' };

/** A UUID is compared lower-case; any other id is kept exactly. */
export function normalizeSessionId(id: string): string {
  return UUID_ONLY.test(id) ? id.toLowerCase() : id;
}

/** True for a string that can name a session (UUID or link id form). */
export function isSessionIdShape(value: unknown): value is string {
  return typeof value === 'string' && LINK_ID.test(value);
}

function decodeLinkId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return LINK_ID.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Distinct session ids pasted in `command`, links first, then bare UUIDs; the
 * requesting session itself is never returned.
 */
export function detectSessionTokens(command: string, requesterSessionId: string | null): SessionToken[] {
  if (typeof command !== 'string' || !command) return [];
  const requester = requesterSessionId ? normalizeSessionId(requesterSessionId) : null;
  const found = new Map<string, SessionToken>();
  const add = (id: string, via: SessionToken['via']) => {
    const normalized = normalizeSessionId(id);
    if (normalized !== requester && !found.has(normalized) && found.size < MAX_TOKENS) {
      found.set(normalized, { id: normalized, via });
    }
  };
  for (const match of command.matchAll(SESSION_LINK)) {
    const id = decodeLinkId(match[1]);
    if (id) add(id, 'link');
  }
  for (const match of command.matchAll(SESSION_UUID)) add(match[0], 'uuid');
  return [...found.values()];
}
