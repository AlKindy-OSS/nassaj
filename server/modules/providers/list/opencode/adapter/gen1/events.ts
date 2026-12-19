/**
 * ADR-268 gen-1 events: the current `--format json` parser (the OpenCode sessions provider),
 * the parity plugin's tool refusals, and the stderr reader. Moved unchanged.
 */
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

import { PARITY_ERROR_TEXT, parityToolErrorCode } from '../../opencode-parity-launch.js';
import { createOpenCodeStderrReader } from '../../opencode-run-permissions.js';
import type { OpenCodeEvents } from '../opencode-adapter.js';

/** The OpenCode session id an event carries, or null. */
function sessionIdOf(event: unknown): string | null {
  if (!event || typeof event !== 'object') {
    return null;
  }
  const { sessionID, sessionId } = event as { sessionID?: string; sessionId?: string };
  return sessionID || sessionId || null;
}

/** Gen-1 event reading. */
export const OPENCODE_GEN1_EVENTS: OpenCodeEvents = Object.freeze({
  sessionIdOf,
  normalize: (event: unknown, sessionId: string | null) => sessionsService.normalizeMessage('opencode', event, sessionId),
  // Today's behaviour: no cap on the vendor's retries, non-JSON stdout shown as reply text.
  createRetryGate: () => ({ observe: () => null }),
  nonJsonStdout: 'reply',
  parityToolErrorCode,
  parityErrorText: PARITY_ERROR_TEXT,
  createStderrReader: createOpenCodeStderrReader,
});
