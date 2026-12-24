/**
 * ADR-275 S9a (T-2261): Codex's built-in web search for one turn. The search fires no hook
 * (ADR-236), so it cannot be stopped or asked about once it is on. Codex's live search also opens
 * pages (`openPage(url)`), so it is on only when Claude would run both `WebSearch` and `WebFetch`,
 * on any site, in this turn without asking, by the same engine that decides the tools; anything
 * uncertain leaves it off.
 */
import type { UnaskedVerdict } from '@/services/permission-parity/claude-parity-engine.js';

/** The Claude tools Codex's search stands for. */
export const CODEX_WEB_TOOLS = Object.freeze(['WebSearch', 'WebFetch']);

export type CodexWebSearchOff = NonNullable<UnaskedVerdict['reason']> | 'unchecked';
type SearchPolicy = { webSearch(): UnaskedVerdict };
type WebSearchOptions = { webSearchEnabled: boolean; webSearchMode: 'live' | 'disabled' };

const ON: WebSearchOptions = Object.freeze({ webSearchEnabled: true, webSearchMode: 'live' });
const OFF: WebSearchOptions = Object.freeze({ webSearchEnabled: false, webSearchMode: 'disabled' });

/**
 * The thread options of the search, and why it is off (null: on, or a local model that has none).
 * @param policy the turn's run policy; null when this Codex cannot be guarded
 */
export function codexTurnWebSearch(policy: SearchPolicy | null, localModel: boolean): { options: WebSearchOptions; reason: CodexWebSearchOff | null } {
  if (localModel) return { options: OFF, reason: null };
  if (!policy) return { options: OFF, reason: 'unchecked' };
  try {
    const { unasked, reason } = policy.webSearch();
    return unasked ? { options: ON, reason: null } : { options: OFF, reason: reason ?? 'unchecked' };
  } catch {
    return { options: OFF, reason: 'unchecked' };
  }
}

const TEXT: Readonly<Record<CodexWebSearchOff, string>> = Object.freeze({
  asks: 'البحث في الويب مطفأ في Codex لأن Claude يستأذنك قبله. لتشغيله أضف WebSearch وWebFetch إلى الأدوات المسموحة في Claude.'
    + ' / Web search is off in Codex because Claude asks you before it. To turn it on, add WebSearch and WebFetch to the allowed tools in Claude.',
  denied: 'البحث في الويب مطفأ في Codex لأن Claude يمنعه في هذا الوضع أو بقاعدة منع لـ WebSearch أو WebFetch.'
    + ' / Web search is off in Codex because Claude blocks it in this mode or by a deny rule for WebSearch or WebFetch.',
  hook: 'البحث في الويب مطفأ في Codex لأن لديك خطّافًا في Claude يفحصه، وCodex لا يشغّل الخطّافات عند البحث.'
    + ' / Web search is off in Codex because one of your Claude hooks checks it, and Codex runs no hook for a search.',
  unchecked: 'البحث في الويب مطفأ في Codex لتعذّر التحقق من قواعد Claude فيه.'
    + ' / Web search is off in Codex because Claude\'s rules could not be checked for it.',
});

const MAX_TOLD = 2000;
/** conversation id → the last reason told; oldest dropped first. A server restart may tell it once more. */
const told = new Map<string, CodexWebSearchOff>();

/** The one-line notice for the member, or null when it was already said in this conversation. */
export function codexWebSearchNotice(sessionId: string | null, reason: CodexWebSearchOff | null): string | null {
  if (!sessionId || !reason || told.get(sessionId) === reason) return null;
  told.delete(sessionId);
  told.set(sessionId, reason);
  if (told.size > MAX_TOLD) told.delete(told.keys().next().value as string);
  return TEXT[reason];
}
