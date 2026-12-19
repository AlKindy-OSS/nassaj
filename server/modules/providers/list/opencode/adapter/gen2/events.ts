/**
 * ADR-268 S3: gen-2 events from `run --format json` (captured on 2.6.4, `__fixtures__/`). The
 * envelope and the whole text per part are gen 1's, so text, reasoning and `step_finish` (same
 * cost and token fields) go through gen 1's normalizer. What differs:
 *  - tool parts: renamed fields and tools, mapped to gen 1's shape (tool-part.ts);
 *  - errors: `{ type, message, status?, response? }`; the vendor's message is shown, the raw
 *    response body never; `provider.auth` is the auth code even without a status;
 *  - `retry` (attempt, nextRetryAt, error) and `background_wait` add nothing to the chat; the
 *    retry gate ends the turn at the 3rd consecutive retry. 2.6.4 has no retry setting in its
 *    config schema (`Config.Info`), and on its own retried 10 times over 81 s.
 * A non-JSON stdout line is dropped: with `--format json` only a usage dump prints one.
 */
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { PARITY_ERROR_TEXT, parityToolErrorCode } from '../../opencode-parity-launch.js';
import type { OpenCodeEvents, OpenCodeRetryGate } from '../opencode-adapter.js';

import { createOpenCode2StderrReader } from './stderr.js';
import { gen2ToolPartAsGen1 } from './tool-part.js';

/** gen 1's auth code (OPENCODE_AUTH_ERROR_CODE, B-1298); a parity test keeps the two equal. */
export const OPENCODE2_AUTH_ERROR_CODE = 'provider_auth_failed';
/** Consecutive `retry` events after which the turn ends with the vendor's error. */
export const OPENCODE2_RETRY_LIMIT = 3;
/** The error code of a turn ended by the retry cap (the vendor's message is the content). */
export const OPENCODE_RETRY_EXHAUSTED_CODE = 'provider_retry_exhausted';

type Event = Record<string, any>;

const gen1Normalize = (event: unknown, sessionId: string | null) => sessionsService.normalizeMessage('opencode', event, sessionId);

/** The OpenCode session id an event carries, or null. */
function sessionIdOf(event: unknown): string | null {
  if (!event || typeof event !== 'object') return null;
  const { sessionID } = event as { sessionID?: unknown };
  return typeof sessionID === 'string' && sessionID ? sessionID : null;
}

/** A gen-2 `error` (or a `retry` carrying one): the vendor's message and status only. */
function normalizeError(event: Event, sessionId: string | null): NormalizedMessage[] {
  const error = event.error && typeof event.error === 'object' ? event.error : {};
  const message = typeof error.message === 'string' && error.message ? error.message : error.type;
  const messages = gen1Normalize({ type: 'error', sessionID: event.sessionID, timestamp: event.timestamp,
    error: { message, status: error.status } }, sessionId);
  if (error.type === 'provider.auth') for (const frame of messages) frame.code ??= OPENCODE2_AUTH_ERROR_CODE;
  return messages;
}

function normalize(event: unknown, sessionId: string | null): NormalizedMessage[] {
  const record = (event && typeof event === 'object' ? event : {}) as Event;
  if (record.type === 'error') return normalizeError(record, sessionId);
  if (record.type === 'tool_use' && record.part && typeof record.part === 'object') {
    return gen1Normalize({ ...record, part: gen2ToolPartAsGen1(record.part) }, sessionId);
  }
  return gen1Normalize(event, sessionId);
}

/** Ends the turn at the OPENCODE2_RETRY_LIMIT-th consecutive `retry`, with that retry's error. */
function createRetryGate(): OpenCodeRetryGate {
  let streak = 0;
  return {
    observe(event, sessionId) {
      if ((event as Event | null)?.type !== 'retry') { streak = 0; return null; }
      streak += 1;
      if (streak < OPENCODE2_RETRY_LIMIT) return null;
      const [frame] = normalizeError(event as Event, sessionId);
      return { ...frame, code: frame.code ?? OPENCODE_RETRY_EXHAUSTED_CODE };
    },
  };
}

/** Gen-2 event reading. */
export const OPENCODE_GEN2_EVENTS: OpenCodeEvents = Object.freeze({
  sessionIdOf,
  normalize,
  createRetryGate,
  nonJsonStdout: 'drop',
  parityToolErrorCode,
  parityErrorText: PARITY_ERROR_TEXT,
  createStderrReader: createOpenCode2StderrReader,
});
