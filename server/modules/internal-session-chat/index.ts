/** Public surface of the internal session team chat module (ADR-187). */
export {
  canUseSession, configureInternalChatSessionAccess, isInternalChatReady, isMainChatMentionsReady,
  isMentionNotificationsReady,
} from './access.js';
export {
  cancelChatMentionRetries, installChatMentionHooks, sweepUnresolvedChatMentions,
} from './chat-mentions.js';
export { createMentionableRouter } from './mentionable.routes.js';
export type { MentionableRouterOptions } from './mentionable.routes.js';
export { handleInternalChatConnection } from './connection.js';
export type { InternalChatConnection } from './connection.js';
export type { InternalChatAccessMode, SessionAccessPredicate } from './access.js';
export { internalChatRealtime } from './realtime.js';
export type { InternalChatSocket } from './realtime.js';
export { MENTION_TOKEN_PATTERN, MAX_MENTIONS, mentionCandidates } from './mentions.js';
export { configureNotificationSockets, notificationRealtime } from './notification.realtime.js';
export type { NotificationSocket, NotificationSocketSources } from './notification.realtime.js';
export { createNotificationsRouter } from './notification.routes.js';
export type { NotificationsRouterOptions } from './notification.routes.js';
export { internalNotificationsDb } from './notifications.js';
export type { NotificationItem, NotificationPage } from './notifications.js';
export {
  configurePersonNoteBroadcast, createPersonNotesRouter, isPersonNotesReady, personNotePromptRefusal,
} from './person-notes.js';
export type { PersonNotesRouterOptions, PromptNoteRefusal } from './person-notes.js';
export type { NoteDto } from './person-notes.store.js';
export { internalSessionChatDb } from './repository.js';
export type { InternalMemberGrant, InternalMessageDto, InternalRole } from './repository.js';
export { createInternalSessionChatRouter } from './routes.js';
