import type { ChatMessage } from '../../types/types';

import { ALWAYS_VISIBLE_TOOL_NAMES } from './hideToolCalls';

type HideErrorInput = Pick<
  ChatMessage,
  'type' | 'isToolUse' | 'toolName' | 'toolResult' | 'isNotice'
>;

const isErroredToolCard = (message: HideErrorInput): boolean =>
  Boolean(message.isToolUse && message.toolResult?.isError)
  && !ALWAYS_VISIBLE_TOOL_NAMES.has(String(message.toolName || ''));

const isErrorRow = (message: HideErrorInput): boolean =>
  message.type === 'error' && !message.isNotice;

/**
 * Whether error banners around the transcript (history read failure, send and
 * steer failures) may show. False only while "Hide errors" is on.
 */
export const showsErrorSurfaces = (hideErrors: boolean | undefined): boolean =>
  hideErrors !== true;

/**
 * Indexes of messages suppressed by the "Hide errors" preference (default OFF).
 * When on, every error row and errored tool card is hidden; only non-errors stay
 * (notices and interactive tool prompts such as AskUserQuestion).
 */
export function getHiddenErrorIndexes(
  messages: HideErrorInput[],
  hideErrors: boolean | undefined,
): Set<number> {
  const hidden = new Set<number>();
  if (showsErrorSurfaces(hideErrors)) return hidden;
  messages.forEach((message, index) => {
    if (isErroredToolCard(message) || isErrorRow(message)) hidden.add(index);
  });
  return hidden;
}
