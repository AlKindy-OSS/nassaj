/**
 * harnessOrder.ts — the ONE display order of agent harnesses (owner 2026-12-19:
 * «ترتيب الهارنسس لازم يكون موحد في كل مكان»).
 *
 * Every screen that lists harnesses (settings agent strip, harness
 * availability, harness updates, the new-conversation picker, onboarding,
 * backup) sorts through this file, so no two screens can disagree again.
 *
 * The order is the owner's settings-strip order (T-1760, 2026-09-12): by the
 * company's first generative-AI release, same-company tiles together.
 *
 *   antigravity  Google         Smart Reply (Inbox)    2015-11-04
 *   codex        OpenAI         GPT-1                  2018-06
 *   claude       Anthropic      Claude 1               2023-03-14
 *   deepseek     DeepSeek       DeepSeek-Coder         2023-11-02
 *   dsh          DeepSeek       (DeepSeek's own agent, sits with deepseek)
 *   opencode     SST/Anomaly    OpenCode               2025-06-19
 *   glm          hidden, undated, last
 *
 * Display only. `BODY_AXIS_IDS` keeps its own order because
 * `deriveDefaultHarness` falls back to its first enabled id; that is a
 * behaviour, not a listing, and must not move with this file.
 *
 * In `shared/` because both bundles compile it (server tsconfig includes
 * `../shared/**`), like `bodyEngineMatrix.ts`.
 */

export const HARNESS_DISPLAY_ORDER = Object.freeze([
  'antigravity', 'codex', 'claude',
  'deepseek', 'dsh', 'opencode', 'glm',
] as const);

/** Position of `id` in the display order; ids outside it sort after all known ones. */
export function harnessOrderIndex(id: string): number {
  const index = (HARNESS_DISPLAY_ORDER as readonly string[]).indexOf(id);
  return index === -1 ? HARNESS_DISPLAY_ORDER.length : index;
}

/**
 * A new array in display order. Unknown ids go last and keep their relative
 * order (Array.prototype.sort is stable).
 */
export function sortByHarnessOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string = (item) => String(item),
): T[] {
  return [...items].sort((a, b) => harnessOrderIndex(idOf(a)) - harnessOrderIndex(idOf(b)));
}
