/**
 * session-excerpt.contract — WIRE CONTRACT for pasted session excerpts (ADR-249, T-2165).
 *
 * The composer detects pasted session ids/links, asks for a read-only preview,
 * shows one chip per source, and sends only the ids the user kept:
 *
 *   send:     options.excerptInclude: string[]   (≤ EXCERPT_MAX_SOURCES; also stored on scheduled messages)
 *   preview:  client → server `session-excerpt-preview`        SessionExcerptPreviewRequest
 *             server → sender `session-excerpt-preview-result` SessionExcerptPreviewResult (unicast)
 *   history:  a user text row matched to its ingress record carries `excerptRefs` and the typed `content`.
 *
 * A refused send is a `complete` frame with `notStarted: true` and one of
 * SESSION_EXCERPT_REFUSAL_CODES; nothing was claimed or sent.
 */

export const EXCERPT_INCLUDE_OPTION = 'excerptInclude';
export const EXCERPT_MAX_SOURCES = 3;

/** Refusals a retry of the same message can never cure (scheduled dispatch does not retry them). */
export const SESSION_EXCERPT_PERMANENT_REFUSAL_CODES = Object.freeze([
  'invalid_excerpt_include',
  'excerpt_sender_not_allowed',
  'excerpt_not_same_project',
  'excerpt_masking_disabled',
  'excerpt_too_large',
  'excerpt_access_revoked',
] as const);

/** Every excerpt refusal code; `excerpt_unavailable` is transient (a read or audit failed). */
export const SESSION_EXCERPT_REFUSAL_CODES = Object.freeze([
  ...SESSION_EXCERPT_PERMANENT_REFUSAL_CODES, 'excerpt_unavailable',
] as const);
export type SessionExcerptRefusalCode = typeof SESSION_EXCERPT_REFUSAL_CODES[number];

export type SessionExcerptPreviewRequest = {
  type: 'session-excerpt-preview';
  requestId: string;
  /** The requesting session; null for a new conversation (then `projectPath` names its project). */
  sessionId: string | null;
  projectPath?: string;
  command: string;
};

export type SessionExcerptPreviewItem = {
  sourceSessionId: string;
  title: string;
  provider: string;
  tokens: number;
  turns: number;
  omitted: number;
  status: 'will_attach' | 'too_large' | 'refused';
  code?: SessionExcerptRefusalCode;
};

export type SessionExcerptPreviewResult = {
  type: 'session-excerpt-preview-result';
  requestId: string;
  items: SessionExcerptPreviewItem[];
  /** Set when the whole request was refused (items is then empty). */
  code?: string;
};

/** One collapsed card on a history row (no content; expand fetches nothing new). */
export type SessionExcerptCardRef = {
  sourceSessionId: string;
  title: string;
  turns: number;
  omitted: number;
};
