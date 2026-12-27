/**
 * ADR-280 §4 — the credential of ONE run of a harness that reaches the relay over MCP.
 *
 * 256 random bits, held here only as a SHA-256 key and only in memory: a restart revokes
 * every token. The server maps it to the live run object, so the sender, member, mode and
 * hop of a call are read from that object and never from the call.
 *
 * A harness that can only hand its child an environment gets a one-time enrolment secret
 * instead (ADR-280 R4): the child exchanges it for the token, and a second presentation means
 * someone else read it, so the token it bought ends too.
 */

import { createHash, randomBytes } from 'node:crypto';

import type { PeerRunState } from './peer-run.js';

/** Marks the token in a log or a file scan. */
export const RELAY_TOKEN_PREFIX = 'nprt_';
const ENROLMENT_PREFIX = 'npre_';
/** Requests one token may make in a minute (each tool call is one). */
export const RELAY_REQUESTS_PER_MINUTE = 120;
const MINUTE_MS = 60_000;

/** How long an unused enrolment secret works. */
export const RELAY_ENROLMENT_TTL_MS = 60_000;

export type RelayMemberTool = {
  definition: { name: string; description: string; inputSchema: Record<string, unknown> };
  /** `meta` is the request's `_meta`: the harness writes it, the model's input cannot reach it. */
  call: (run: PeerRunState, input: Record<string, unknown>, meta: unknown) => Promise<{
    content: Array<{ type: string; text: string }>; isError: boolean;
  }>;
};

/** What a token stands for: the live run and the directory it works in. */
export type RelayRunGrant = {
  readonly run: PeerRunState;
  readonly cwd: string | null;
  readonly memberTools?: readonly RelayMemberTool[];
  /** First authenticated list for the active run. */
  readonly onReady?: () => void;
  /** A duplicate enrolment revoked the token of the currently served run. */
  readonly onLost?: () => void;
  /** Awaited before each tool call: a run whose session only becomes known while it works. */
  readonly beforeCall?: () => Promise<void>;
};

/** One harness process that reaches the relay with a credential of its own, for one turn at a time. */
export type RelayProcess = {
  readonly enrolmentSecret: string;
  /** Makes the process act for this run until `revoke`; between runs every call is refused. */
  serve: (grant: RelayRunGrant) => { token: string; revoke: () => void };
  /** The process is over: its secret and its token are refused from now on. */
  close: () => void;
};

type Holder = { grant: RelayRunGrant | null };
type Entry = { holder: Holder; windowStart: number; requests: number };
type Enrolment = { holder: Holder; expiresAt: number; tokenKey: string | null };

const entries = new Map<string, Entry>();
const enrolments = new Map<string, Enrolment>();

const keyOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function mintToken(holder: Holder): { token: string; key: string } {
  const token = RELAY_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const key = keyOf(token);
  entries.set(key, { holder, windowStart: 0, requests: 0 });
  return { token, key };
}

/** Mints the token of one run; `revoke` ends it (idempotent). */
export function issueRelayRunToken(grant: RelayRunGrant): { token: string; revoke: () => void } {
  const { token, key } = mintToken({ grant });
  return { token, revoke: () => { entries.delete(key); } };
}

/** Opens the credential of a harness process about to start. */
export function openRelayProcess(now = Date.now()): RelayProcess {
  const enrolmentSecret = ENROLMENT_PREFIX + randomBytes(32).toString('base64url');
  const key = keyOf(enrolmentSecret);
  const enrolment: Enrolment = { holder: { grant: null }, expiresAt: now + RELAY_ENROLMENT_TTL_MS, tokenKey: null };
  enrolments.set(key, enrolment);
  return {
    enrolmentSecret,
    serve: (grant) => {
      enrolment.holder.grant = grant;
      // The process holds its own token; the caller has none to pass on.
      return { token: '', revoke: () => { if (enrolment.holder.grant === grant) enrolment.holder.grant = null; } };
    },
    close: () => {
      enrolments.delete(key);
      if (enrolment.tokenKey) entries.delete(enrolment.tokenKey);
    },
  };
}

/** Exchanges an enrolment secret for its token, once; a second try ends that token and says for which run. */
export function redeemRelayEnrolment(secret: string, now = Date.now()):
{ token: string } | { replayedFor: RelayRunGrant | null } | null {
  const key = keyOf(secret);
  const enrolment = enrolments.get(key);
  if (!enrolment) return null;
  if (enrolment.tokenKey) {
    enrolments.delete(key);
    entries.delete(enrolment.tokenKey);
    return { replayedFor: enrolment.holder.grant };
  }
  if (now >= enrolment.expiresAt) {
    enrolments.delete(key);
    return null;
  }
  const minted = mintToken(enrolment.holder);
  enrolment.tokenKey = minted.key;
  return { token: minted.token };
}

/** The run behind a presented token, counted against its own rate limit. */
export function admitRelayRunToken(token: string, now = Date.now()): RelayRunGrant | 'unknown' | 'limited' {
  const entry = entries.get(keyOf(token));
  if (!entry?.holder.grant) return 'unknown';
  if (now - entry.windowStart >= MINUTE_MS) Object.assign(entry, { windowStart: now, requests: 0 });
  entry.requests += 1;
  return entry.requests > RELAY_REQUESTS_PER_MINUTE ? 'limited' : entry.holder.grant;
}
