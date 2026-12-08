import type { ChatMessage } from '../../types/types';

import { ALWAYS_VISIBLE_TOOL_NAMES } from './hideToolCalls';

/**
 * Error codes that stay visible under "Hide errors": they carry an action the
 * user must take (retry, resume, sign in again) or report a broken connection.
 */
export const ALWAYS_VISIBLE_ERROR_CODES = new Set<string>([
  'conversation_not_found',
  'stream_recovery_gap',
  'oidc_reauth_required',
  'oidc_step_up_identity_mismatch',
  'step_up_unavailable',
  'credential_revoked',
  'actor_revoked',
  'session_write_revoked',
  'disconnected',
  'network',
]);

type HideErrorInput = Pick<
  ChatMessage,
  'type' | 'content' | 'isToolUse' | 'toolName' | 'toolResult' | 'isThinking' | 'isNotice'
> & { errorCode?: unknown };

const isErroredToolCard = (message: HideErrorInput): boolean =>
  Boolean(message.isToolUse && message.toolResult?.isError)
  && !ALWAYS_VISIBLE_TOOL_NAMES.has(String(message.toolName || ''));

const isHideableErrorRow = (message: HideErrorInput): boolean =>
  message.type === 'error'
  && !message.isNotice
  && !ALWAYS_VISIBLE_ERROR_CODES.has(String(message.errorCode || ''));

const isAssistantReply = (message: HideErrorInput): boolean =>
  message.type === 'assistant'
  && !message.isToolUse
  && !message.isThinking
  && !message.isNotice
  && String(message.content || '').trim().length > 0;

/** Whether each message index has an assistant text reply in its turn (user → next user). */
function turnHasReply(messages: HideErrorInput[]): boolean[] {
  const result = new Array<boolean>(messages.length).fill(false);
  let start = 0;
  for (let index = 0; index <= messages.length; index += 1) {
    if (index < messages.length && messages[index].type !== 'user') continue;
    const hasReply = messages.slice(start, index).some(isAssistantReply);
    for (let inner = start; inner < index; inner += 1) result[inner] = hasReply;
    start = index + 1;
  }
  return result;
}

/**
 * Indexes of messages suppressed by the "Hide errors" preference (default OFF).
 * Hides errored tool cards and error rows; keeps interactive tools, notices,
 * actionable/auth error codes, and an error row that is its turn's only outcome
 * (no assistant text reply in the same turn), so a failed turn never looks silent.
 */
export function getHiddenErrorIndexes(
  messages: HideErrorInput[],
  hideErrors: boolean | undefined,
): Set<number> {
  const hidden = new Set<number>();
  if (hideErrors !== true) return hidden;
  const replied = turnHasReply(messages);
  messages.forEach((message, index) => {
    if (isErroredToolCard(message) || (isHideableErrorRow(message) && replied[index])) {
      hidden.add(index);
    }
  });
  return hidden;
}
