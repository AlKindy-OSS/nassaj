/**
 * title-redaction (T-1801 M3, owner decision after qa round 2): OpenCode's title agent is
 * disabled on parity spawns (it sends the first user message to the small model without
 * experimental.chat.messages.transform), so nassaj names those sessions itself from the first
 * user prompt (opencode-session-synchronizer, B-1668). This redacts that text with the model
 * profile before it becomes a name: known values (fingerprints and raw substrings), shapes, and
 * the assignment rule when the text holds env-shaped lines. Synchronous and bounded: only the
 * head of the prompt is scanned (a name is ~100 chars).
 * State table (ADR-236 §2): switch off or node not provisioned → unchanged; a provisioned node
 * without a set, a status error or a detector error → no name (the caller's fallback).
 */
// eslint-disable-next-line boundaries/no-unknown
import { redactForModel } from '../model-secret-redactor.js';

import { sourceHintForOutput } from './tool-output-source-hint.js';

/** Head of the prompt a name is taken from. */
export const TITLE_SCAN_CHARS = 4096;

/**
 * @param {{ status: () => object, matcher: { has(token: string): boolean },
 *   substrings: { findAll(text: string): Iterable<{start: number, end: number}> } }} known
 * @returns {(text: string | undefined) => string | undefined}
 */
export function createTitleRedactor(known) {
  return (text) => {
    if (typeof text !== 'string') return text;
    const head = text.slice(0, TITLE_SCAN_CHARS);
    let status;
    try { status = known.status(); } catch { return undefined; }
    if (!status || status.enabled === false || !status.provisioned) return status ? head : undefined;
    if (status.updatedAt === null || status.updatedAt === undefined) return undefined;
    try {
      return redactForModel(head, { source: sourceHintForOutput('title', undefined, head), knownFingerprints: known.matcher,
        knownSpans: known.substrings }).text;
    } catch {
      return undefined;
    }
  };
}
