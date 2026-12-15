import type { ChatMessage } from '../types/types';

/**
 * T-2217 — which rows show a copyable id chip, and which id.
 * Only ids the server attested are shown; nothing is invented on the client.
 */

/** Client-only ids of an unconfirmed send; replaced once the saved row arrives. */
const LOCAL_ID_PREFIXES = ['cmid_', 'local_'];
/** Claude splits a user row into parts named `<uuid>_text[_N]`; the uuid is the row id. */
const CLAUDE_USER_PART_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_text(?:_\d+)?$/i;

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Stable id of a saved user message, or null while it is only local. */
export function resolveUserMessageId(message: ChatMessage): string | null {
  const id = nonEmpty(message.transcriptMessageId) ?? nonEmpty(message.id);
  if (!id || LOCAL_ID_PREFIXES.some((prefix) => id.startsWith(prefix))) return null;
  return CLAUDE_USER_PART_ID.exec(id)?.[1] ?? id;
}

/** `#` plus the first 8 characters, dropping a provider prefix such as `codex_`. */
export function shortMessageId(id: string): string {
  return `#${id.replace(/^[a-z]+_/i, '').slice(0, 8)}`;
}

const isTurnStart = (message: ChatMessage) => message.type === 'user' && !message.injected;

const isReplyText = (message: ChatMessage) => message.type === 'assistant'
  && !message.isThinking && !message.isToolUse && !message.isInteractivePrompt
  && !message.isTaskNotification && !message.isNotice && !message.isSkillLoad
  && !message.isCompactSummary && Boolean(String(message.content ?? '').trim());

/** Tool rows end a reply: a turn whose last content row is a tool call has no final text yet. */
const endsReply = (message: ChatMessage) => message.type === 'tool' || Boolean(message.isToolUse);

/**
 * The display id per row index: user messages with a stable id, and the last
 * assistant text of each finished turn (its `transcriptMessageId`). The open
 * turn at the end gets nothing while `turnActive` is true.
 */
export function collectMessageDisplayIds(messages: ChatMessage[], turnActive: boolean): Map<number, string> {
  const ids = new Map<number, string>();
  let finalReply = -1;
  const closeTurn = () => {
    const id = finalReply >= 0 ? nonEmpty(messages[finalReply].transcriptMessageId) : null;
    if (id && !messages[finalReply].isStreaming) ids.set(finalReply, id);
    finalReply = -1;
  };
  messages.forEach((message, index) => {
    if (isTurnStart(message)) {
      closeTurn();
      const userId = resolveUserMessageId(message);
      if (userId) ids.set(index, userId);
    } else if (isReplyText(message)) {
      finalReply = index;
    } else if (endsReply(message)) {
      finalReply = -1;
    }
  });
  if (!turnActive) closeTurn();
  return ids;
}
