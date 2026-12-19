/**
 * ADR-268 gen-2 session delete (ADR-241 D11). `--pure` is gone on 2.x (exit 1), so the delete
 * runs `--standalone` (a private server, never the background service or port 49374) with an
 * empty `plugins` list and the project config off; TMPDIR is the delete's own scratch dir.
 * Measured on 2.6.4: the parent and its child sessions leave `session_v2`, exit 0; an unknown
 * id prints "Session not found" and exits 1.
 */
import { OPENCODE_DISABLE_PROJECT_CONFIG_ENV } from '@/services/isolation/opencode-baseurl-guard.js';

import type { OpenCodeSessionDelete } from '../opencode-adapter.js';

import { assertGen2Argv, gen2StandaloneArgv } from './argv.js';

/** Gen-2 delete argv and env. */
export const OPENCODE_GEN2_SESSION_DELETE: OpenCodeSessionDelete = Object.freeze({
  argv(sessionId: string) {
    const argv = gen2StandaloneArgv(['session', 'delete'], [sessionId]);
    assertGen2Argv(argv);
    return argv;
  },
  env: (scratch: string) => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [] }),
    [OPENCODE_DISABLE_PROJECT_CONFIG_ENV]: '1',
    TMPDIR: scratch,
  }),
});
