/**
 * known-providers — the providers the credential-isolation seam governs.
 *
 * Covers both isolated launchers and isolated credential slots. Kimi is a
 * hosted API and a grantable key. The personal Qwen slot is consumed through
 * OpenCode only. Cost visibility and credential checks need both ids even
 * though neither is a standalone harness (ADR-229).
 */

/** @type {ReadonlyArray<'claude'|'codex'|'agy'|'opencode'|'kimi'|'deepseek'|'glm'|'qwen'|'dsh'>} */
export const KNOWN_PROVIDERS = Object.freeze([
  'claude',
  'codex',
  'agy',
  'opencode',
  'kimi',
  'deepseek',
  'glm',
  'qwen',
  // T-2086/ADR-224: the DeepSeek Harness body, on the member's OWN deepseek key.
  'dsh',
]);
