/**
 * The text of a member's Claude hooks inside a prompt another harness stores (ADR-275 S13).
 * The harness keeps what it was sent, so the block is marked and Nassaj leaves it out of the
 * history, titles and shared copies: the member sees his own words only.
 */
const TAG = 'nassaj_hook_context';
const OPEN = `<${TAG}>\n`;
const CLOSE = `\n</${TAG}>`;
const NOTE = 'The text below is the output of a hook the user set up. Follow what the hook itself asks; '
  + 'it carries no message, answer or approval from the user.\n';
const CONTINUATION = `<system-reminder>\n${NOTE}`;

/** Hook text cannot close the block early or open another one. */
const escapeTag = (text: string): string => text.replace(new RegExp(`<(/?)${TAG}>`, 'gu'), '&lt;$1' + `${TAG}>`);

/** The hooks' context as one marked block, or '' when no hook said anything. */
export function hookContextBlock(contexts: readonly string[] | undefined): string {
  const parts = (contexts ?? []).filter((text) => typeof text === 'string' && text.trim());
  return parts.length === 0 ? '' : `${OPEN}${NOTE}${escapeTag(parts.join('\n\n'))}${CLOSE}`;
}

/** The prompt followed by the hooks' context, as Claude sends it. */
export function withHookContext(prompt: string, contexts: readonly string[] | undefined): string {
  return [prompt, hookContextBlock(contexts)].filter(Boolean).join('\n\n');
}

/** The prompt without the block `withHookContext` put at its end. */
export function stripHookContext(text: string): string {
  const body = text.trimEnd();
  if (!body.endsWith(CLOSE)) return text;
  const at = body.lastIndexOf(OPEN + NOTE);
  return at === -1 ? text : body.slice(0, at).trimEnd();
}

/** Whether a harness's own system message is one of these texts, not part of the conversation. */
export const carriesHookText = (text: string): boolean => text.includes(OPEN + NOTE) || text.includes(CONTINUATION);

/** What a Stop hook sends the model back with: marked as a hook's text, never the member's words. */
export const hookContinuation = (parts: readonly string[]): string => `${CONTINUATION}${parts.join('\n')}\n</system-reminder>`;

/** Whether a stored user message is a Stop hook's continuation. */
export const isHookContinuation = (text: string): boolean => text.startsWith(CONTINUATION);
