/**
 * codex-policy-mode — a Codex run whose Claude rules use another mode than its sandbox
 * (ADR-275, T-2261). The external API runs Claude and OpenCode in bypassPermissions, where
 * deny and ask rules still apply; its Codex run keeps `acceptEdits` for the sandbox ceiling
 * (T-884) and must still be judged as Claude's is.
 *
 * The key is a symbol: options that come from a request body or a socket are parsed JSON, which
 * cannot hold one, so only server code can set it.
 */
export const CODEX_POLICY_MODE = Symbol('nassaj.codexPolicyMode');

/** The options Claude's mode is resolved from: the policy mode the server set, else the run's own. */
export function codexPolicyRequest(options, permissionMode) {
  return { ...options, permissionMode: options?.[CODEX_POLICY_MODE] ?? permissionMode };
}
