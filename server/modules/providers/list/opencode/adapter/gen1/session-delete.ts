/**
 * ADR-268 gen-1 session delete (ADR-241 D11): `session delete --pure <id>`, no plugins. Moved
 * unchanged from the delete service.
 */
import type { OpenCodeSessionDelete } from '../opencode-adapter.js';

/** Gen-1 delete argv and env. */
export const OPENCODE_GEN1_SESSION_DELETE: OpenCodeSessionDelete = Object.freeze({
  argv: (sessionId: string) => ['session', 'delete', '--pure', sessionId],
  env: () => ({}),
});
