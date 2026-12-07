/** Kill-switch values; compared after trim + lower-case. */
const INTERNAL_SESSION_CHAT_OFF_VALUES = new Set(['0', 'false']);

/**
 * ADR-187 server flag for the internal session team chat. Read per call so a
 * test or an operator toggle is observed without a module reload. ON by default
 * (owner decision 2026-10-18); only NASSAJ_INTERNAL_SESSION_CHAT_ENABLED set to
 * '0' or 'false' (case-insensitive, trimmed) turns it off.
 */
export function isInternalSessionChatFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NASSAJ_INTERNAL_SESSION_CHAT_ENABLED;
  if (raw === undefined) return true;
  return !INTERNAL_SESSION_CHAT_OFF_VALUES.has(raw.trim().toLowerCase());
}

/**
 * ADR-238 kill switch for mention notifications only. ON by default;
 * NASSAJ_MENTION_NOTIFICATIONS_ENABLED set to '0' or 'false' (case-insensitive,
 * trimmed) turns it off while the team chat keeps working: no notification row
 * is written, /api/notifications answers 404, no count frame is sent and the
 * capability omits `notifications`. Read per call, like the chat flag.
 */
export function isMentionNotificationsFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NASSAJ_MENTION_NOTIFICATIONS_ENABLED;
  if (raw === undefined) return true;
  return !INTERNAL_SESSION_CHAT_OFF_VALUES.has(raw.trim().toLowerCase());
}

/**
 * ADR-239 kill switch for mentions in the MAIN session chat, independent of
 * NASSAJ_MENTION_NOTIFICATIONS_ENABLED. ON by default; '0' or 'false'
 * (case-insensitive, trimmed) turns it off: nothing resolves, no chat row is
 * written or served, the mentionable routes answer 404 and the capability omits
 * `chatMentions`. `mention_origin` is still recorded. Read per call.
 */
export function isMainChatMentionsFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NASSAJ_MAIN_CHAT_MENTIONS_ENABLED;
  if (raw === undefined) return true;
  return !INTERNAL_SESSION_CHAT_OFF_VALUES.has(raw.trim().toLowerCase());
}

/**
 * ADR-243 §7 lever for person notes. ON by default; '0' or 'false'
 * (case-insensitive, trimmed) turns it off: the notes routes answer 404, the
 * dispatch guard is inert and person-addressed text reaches the model as in
 * ADR-239 Slice 1. Read per call.
 */
export function isChatPersonNotesFlagOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NASSAJ_CHAT_PERSON_NOTES_ENABLED;
  if (raw === undefined) return true;
  return !INTERNAL_SESSION_CHAT_OFF_VALUES.has(raw.trim().toLowerCase());
}

/**
 * Set by the startup migration when a populated legacy-shaped chat schema was
 * found and left untouched; the feature then stays unavailable for the process.
 */
let schemaBlocked = false;

export function setInternalSessionChatSchemaBlocked(blocked: boolean): void {
  schemaBlocked = blocked;
}

export function isInternalSessionChatSchemaBlocked(): boolean {
  return schemaBlocked;
}
