import type { ChatMessage } from '../../types/types';

import { ALWAYS_VISIBLE_TOOL_NAMES } from './hideToolCalls';

type HideErrorInput = Pick<
  ChatMessage,
  'type' | 'isToolUse' | 'toolName' | 'toolResult' | 'isNotice' | 'errorCode' | 'staleSessionId' | 'actionableError'
>;

/**
 * Error codes the user must act on (start a new chat, resume recovery, sign in
 * again, wait for quota, change the attachment). "Hide errors" never hides them.
 */
export const ACTIONABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'conversation_not_found',
  'stream_recovery_gap',
  'authentication_required',
  'provider_auth_failed',
  'oidc_reauth_required',
  'credential_revoked',
  'usage_limit',
  'rate_limited',
  'attachment_rejected',
  'agy_policy_unchecked_subagent',
  'agy_policy_update_required',
  'agy_policy_check_unavailable',
  'agy_policy_rules_unavailable',
  'agy_policy_no_capacity',
  'agy_policy_breach',
]);

const isErroredToolCard = (message: HideErrorInput): boolean =>
  Boolean(message.isToolUse && message.toolResult?.isError)
  && !ALWAYS_VISIBLE_TOOL_NAMES.has(String(message.toolName || ''));

const isActionableErrorRow = (message: HideErrorInput): boolean =>
  Boolean(message.actionableError || message.staleSessionId)
  || ACTIONABLE_ERROR_CODES.has(String(message.errorCode || ''));

const isHideableErrorRow = (message: HideErrorInput): boolean =>
  message.type === 'error' && !message.isNotice && !isActionableErrorRow(message);

/**
 * Indexes of messages suppressed by the "Hide errors" preference (default OFF).
 * When on, errored tool cards and error rows with nothing to act on are hidden;
 * actionable failures, notices and interactive tool prompts always stay.
 */
export function getHiddenErrorIndexes(
  messages: HideErrorInput[],
  hideErrors: boolean | undefined,
): Set<number> {
  const hidden = new Set<number>();
  if (hideErrors !== true) return hidden;
  messages.forEach((message, index) => {
    if (isErroredToolCard(message) || isHideableErrorRow(message)) hidden.add(index);
  });
  return hidden;
}
