/**
 * claude-credential-keys — the Claude settings `env` keys that carry a credential
 * (ADR-248 Decision 2, AT17). Dependency-free so the gate, the grant bearer reader
 * and the grantee-side detection read ONE list and cannot drift.
 */

/** Claude settings.json env keys that make a Claude tree linked (claude-auth parity). */
export const CLAUDE_SETTINGS_KEYS = Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);

/**
 * The same keys in the CLI's precedence order (F2: ANTHROPIC_AUTH_TOKEN >
 * ANTHROPIC_API_KEY > apiKeyHelper > CLAUDE_CODE_OAUTH_TOKEN > /login). The
 * settings `apiKeyHelper` sits between the second and the third.
 */
export const CLAUDE_BEARER_PRECEDENCE = Object.freeze(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);

/** Keys that outrank a settings `apiKeyHelper` (F2). */
export const KEYS_ABOVE_API_KEY_HELPER = Object.freeze(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']);

/** The env name a `/login` access token is delivered under (F1). */
export const CLAUDE_OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

/** Env names that would hand a refresh right to a child; never set by Nassaj (F6). */
export const CLAUDE_REFRESH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN';
