/** ADR-249 (T-2165): attach a session excerpt by pasting its id or link — public surface. */
import { productionSessionExcerptPorts } from './session-excerpt.ports.js';
import { createSessionExcerptCore, type SessionExcerptPorts } from './session-excerpt.service.js';

export { detectSessionTokens, isSessionIdShape, SESSION_LINK, SESSION_UUID } from './session-excerpt.detect.js';
export type { SessionToken } from './session-excerpt.detect.js';
export {
  isExcerptSenderAllowed, joinDelivered, prepareExcerptDelivery, readExcerptInclude,
} from './session-excerpt.gate.js';
export type { ExcerptGateInput, ExcerptGateResult } from './session-excerpt.gate.js';
export { createSessionExcerptCore, isSameProject } from './session-excerpt.service.js';
export type {
  ExcerptPreviewItem, ExcerptRefusalCode, ExcerptResolution, SessionExcerptCore, SessionExcerptPorts,
} from './session-excerpt.service.js';
export {
  EXCERPT_MAX_SOURCES, EXCERPT_MESSAGE_TOKEN_CAP, EXCERPT_SOURCE_TOKEN_CAP, estimateExcerptTokens, selectExcerpt,
  textTurns,
} from './session-excerpt.text.js';
export { createExcerptPreviewQueue, handleSessionExcerptPreview } from './session-excerpt.preview.js';

/** The resolver over the production ports; any port may be replaced (tests, composition root). */
export function createSessionExcerptService(overrides: Partial<SessionExcerptPorts> = {}) {
  return createSessionExcerptCore({ ...productionSessionExcerptPorts(), ...overrides });
}

/** The shared read predicate the resolver uses, for the preview's requester check. */
export function canSenderReadSession(sessionId: string, projectPath: string | null, userId: number): boolean {
  return productionSessionExcerptPorts().canRead(sessionId, projectPath, userId);
}
