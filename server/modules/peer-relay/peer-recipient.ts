/**
 * ADR-219 م-3 — SendMessage recipient classification, grammar first.
 *
 *  1. Session-address grammar (`nassaj:<id>`, `uds:…`, `name [ref]`) → relay.
 *  2. `main`, or an agent id/name the ADR-218 registry knows for this session → allow (D4).
 *  3. An agentId-shaped value with no registry match → allow and audit (an agent
 *     born after the last registry write, or a post-restart gap).
 *  4. A bare name that exactly one listed session has as its title → relay; more than
 *     one → deny with the candidates (never a guess).
 *  5. Anything else → deny, fail closed.
 *
 * Pure: the registry lookup and the caller's session list are passed in.
 */

import { quotedSessionLabel } from './peer-wire.js';

/** Agent id shape measured on CLI 2.1.306 (`a` + 16 hex, e.g. `af6f1f72c47f9b6ff`). */
export const AGENT_ID_SHAPE = /^a[0-9a-f]{16}$/u;

const NASSAJ_ADDRESS = /^nassaj:([A-Za-z0-9_-]{1,64})$/u;
const UDS_ADDRESS = /^uds:/u;
/** `name [ref]` — a listed peer addressed with its bracketed reference. */
const NAME_REF_ADDRESS = /^.+?\s*\[([^\]\s]{1,128})\]$/u;

export type RecipientClass =
  | { kind: 'relay'; target: { sessionId: string } | { unresolved: string } }
  | { kind: 'allow' }
  | { kind: 'allow-audit' }
  | { kind: 'deny'; reason: 'unresolved_session_address' }
  | { kind: 'deny'; reason: 'ambiguous_title'; candidates: string[] };

export type ListedSession = { sessionId: string; title: string | null };

export type SessionMatcher = (session: ListedSession) => boolean;

export type ClassifyContext = {
  /** True when the ADR-218 registry knows `value` as an agent of the caller's session. */
  isKnownAgent: (value: string) => boolean;
  /** The sessions ListAgents would show the caller that also pass `matches` (tested before the write rule: cheap). */
  findSessions: (matches: SessionMatcher) => readonly ListedSession[];
};

/** The SendMessage recipient, from the current field or the legacy hook copy. */
export function readRecipient(toolInput: unknown): string | null {
  const input = toolInput && typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  const value = typeof input.to === 'string' ? input.to : typeof input.recipient === 'string' ? input.recipient : null;
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Is the session titled `name`, as stored or as the list prints it? */
const titled = (name: string): SessionMatcher => ({ title }) => title !== null
  && (title.trim() === name || quotedSessionLabel(title) === `"${name}"`);

/** One titled session → relay; several → ambiguous; none → null. */
function byTitle(name: string, ctx: ClassifyContext): RecipientClass | null {
  const ids = ctx.findSessions(titled(name)).map((s) => s.sessionId);
  if (ids.length > 1) return { kind: 'deny', reason: 'ambiguous_title', candidates: ids };
  return ids.length === 1 ? { kind: 'relay', target: { sessionId: ids[0]! } } : null;
}

/** Classifies one recipient string. */
export function classifyRecipient(recipient: string, ctx: ClassifyContext): RecipientClass {
  const nassaj = NASSAJ_ADDRESS.exec(recipient);
  if (nassaj) return { kind: 'relay', target: { sessionId: nassaj[1]! } };
  if (UDS_ADDRESS.test(recipient)) return { kind: 'relay', target: { unresolved: recipient } };
  const nameRef = NAME_REF_ADDRESS.exec(recipient);
  if (nameRef) {
    const ref = nameRef[1]!.replace(/^nassaj:/u, '');
    if (ctx.findSessions((s) => s.sessionId === ref).length > 0) return { kind: 'relay', target: { sessionId: ref } };
    // Not a reference: the brackets may belong to the title itself ("Fix login [P1]").
    return byTitle(recipient, ctx) ?? { kind: 'relay', target: { unresolved: recipient } };
  }
  if (recipient === 'main' || ctx.isKnownAgent(recipient)) return { kind: 'allow' };
  if (AGENT_ID_SHAPE.test(recipient)) return { kind: 'allow-audit' };
  return byTitle(recipient, ctx) ?? { kind: 'deny', reason: 'unresolved_session_address' };
}
