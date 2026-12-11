/**
 * T-2179 / ADR-251 — the pointer to the pinned design skill Nassaj ships under
 * server/assets/design-tools/impeccable. It rides the same runtime-instructions
 * prefix every launcher already sends (documentSharingInstructions.ts), so each
 * harness reads it in its own per-spawn channel; the text lives in the release,
 * never in NASSAJ.md.
 *
 * English on purpose: it is injected into the model prompt, not shown to the user.
 */

/** Env var naming the absolute vendored folder in every spawned child. */
export const DESIGN_SKILL_ENV_VAR = 'NASSAJ_DESIGN_SKILL';

/** Wrapper tag; history stripping anchors on it structurally (the path differs per host). */
export const DESIGN_SKILL_TAG = 'nassaj_design_skill';

/**
 * The pointer line for one host's folder.
 *
 * @param dir Absolute vendored folder on this host.
 */
export function buildDesignSkillInstructions(dir: string): string {
  return `Nassaj design skill: for UI or web design work, read $${DESIGN_SKILL_ENV_VAR}/SKILL.md`
    + ` (${dir}/SKILL.md) first and follow it. Run its detector via`
    + ` $${DESIGN_SKILL_ENV_VAR}/scripts/impeccable <verb> (pinned and offline; nothing to install).`
    + ` When the user asks «راجع أدوات التصميم», follow $${DESIGN_SKILL_ENV_VAR}/../REVIEW.md.`;
}

/** The tagged block as it is appended to the runtime-instructions prefix. */
export function buildDesignSkillBlock(dir: string): string {
  return `<${DESIGN_SKILL_TAG}>\n${buildDesignSkillInstructions(dir)}\n</${DESIGN_SKILL_TAG}>`;
}

/**
 * Strips a leading design-skill block (and the blank line after it) from `body`.
 * Anchored: only a block at the very start, closed by its own tag, is removed.
 *
 * @returns `body` without that block, or `body` unchanged.
 */
export function stripDesignSkillBlock(body: string): string {
  const open = `<${DESIGN_SKILL_TAG}>\n`;
  const close = `\n</${DESIGN_SKILL_TAG}>`;
  if (!body.startsWith(open)) return body;
  const end = body.indexOf(close, open.length);
  if (end === -1) return body;
  const after = body.slice(end + close.length);
  return after.startsWith('\n\n') ? after.slice(2) : after;
}
