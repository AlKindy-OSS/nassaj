/**
 * ADR-249 §5: the excerpt body — user and assistant text only, newest turns
 * first within a token cap — and the one shared token estimator.
 */
import { buildExcerptWrapper, escapeMarkup, type ExcerptTurn } from '@/modules/session-steer/index.js';

export const EXCERPT_SOURCE_TOKEN_CAP = 6000;
export const EXCERPT_MESSAGE_TOKEN_CAP = 12000;
export { EXCERPT_MAX_SOURCES } from '../../../shared/session-excerpt.contract.js';

/**
 * Conservative estimate shared by the preview and the send: one token per three
 * UTF-8 bytes (Arabic letters are two bytes, so this over-counts English and
 * stays close for Arabic).
 */
export function estimateExcerptTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/** User and assistant text rows only; tool calls, tool output and thinking are excluded. */
export function textTurns(messages: readonly unknown[]): ExcerptTurn[] {
  const turns: ExcerptTurn[] = [];
  for (const raw of messages) {
    const message = raw as { kind?: unknown; role?: unknown; content?: unknown } | null;
    if (!message || message.kind !== 'text') continue;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (typeof message.content !== 'string' || !message.content.trim()) continue;
    turns.push({ role: message.role, text: message.content.trim() });
  }
  return turns;
}

export type ExcerptSelection = { wrapper: string; turns: number; omitted: number; tokens: number };

/**
 * Keeps the newest turns whose wrapper fits `budget` tokens, in chronological
 * order. Null when not even the newest turn fits (the source is too large).
 */
export function selectExcerpt(
  title: string, sourceId: string, all: readonly ExcerptTurn[], budget: number,
): ExcerptSelection | null {
  const build = (kept: number) => buildExcerptWrapper(title, sourceId, all.slice(all.length - kept), all.length - kept);
  // Linear walk on per-line estimates, then an exact check on the built wrapper.
  let used = estimateExcerptTokens(build(0));
  let kept = 0;
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const line = estimateExcerptTokens(`[${all[index].role}] ${escapeMarkup(all[index].text)}\n`);
    if (used + line > budget) break;
    used += line;
    kept += 1;
  }
  let wrapper = build(kept);
  while (kept > 0 && estimateExcerptTokens(wrapper) > budget) {
    kept -= 1;
    wrapper = build(kept);
  }
  if (kept === 0) return null;
  return { wrapper, turns: kept, omitted: all.length - kept, tokens: estimateExcerptTokens(wrapper) };
}
