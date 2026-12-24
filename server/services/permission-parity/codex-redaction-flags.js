// eslint-disable-next-line boundaries/no-unknown -- ADR-236 bridge to the pinned hook verifier.
import { prepareCodexRedaction } from '../model-redaction/codex-redaction-probe.js';
// eslint-disable-next-line boundaries/no-unknown -- report a failed check to the existing badge.
import { recordCodexRedaction } from '../model-redaction/codex-redaction-status.js';

/**
 * Terminal and supervised launches cannot ask their own process to list trusted
 * hooks. Give them only the flags this binary has proved, preserving all policy
 * flags on failure. A failed check cannot raise any session's coverage.
 * @param {Parameters<typeof prepareCodexRedaction>[0] & {sessionId?: string | null}} input
 * @returns {Promise<string[]>}
 */
export async function codexRedactionArgs({ sessionId = null, ...input }) {
  const redaction = await prepareCodexRedaction(input);
  if (redaction?.failed) recordCodexRedaction(input.userId, sessionId, false);
  return (redaction?.lines ?? input.lines ?? []).flatMap(line => ['--config', line]);
}
