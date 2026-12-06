/**
 * server-tool-output-redactor (T-1801 M3, ADR-236 §3a): the process-wide in-server redactor of
 * the OpenCode member path and dsh, bound to the server's known-value service (the raw value
 * set in memory, its substring matcher and the switch/provisioning status).
 */
// The server's one known-value service (ADR-236 §2); same seam as server/index.js.
// eslint-disable-next-line boundaries/no-unknown
import { getKnownMatcher, getKnownSubstringMatcher, getModelRedactionStatus } from '@/services/model-redaction/known-value-runtime.js';

import { createTitleRedactor } from './title-redaction.js';
import { createToolOutputRedactor } from './tool-output-redaction.js';

type Redactor = ReturnType<typeof createToolOutputRedactor>;
/** The known-value service as the redactors read it. */
const runtimeKnown = () => ({ status: () => getModelRedactionStatus(), matcher: getKnownMatcher(), substrings: getKnownSubstringMatcher() });
let redactor: Redactor | null = null;

/** The redactor every parity broker passes as `redactOutput`. */
export function getServerToolOutputRedactor(): Redactor {
  redactor ??= createToolOutputRedactor({
    known: runtimeKnown(),
    warn: (entry: object) => console.warn('[model-redaction]', JSON.stringify({ ...entry, path: 'in-server' })),
  });
  return redactor;
}

/** `redactOutput` for createParityBroker. */
export const serverRedactOutput = (texts: string[], call: { tool?: string; args?: unknown; run?: string }) =>
  getServerToolOutputRedactor().redactTexts(texts, call as { tool?: string; args?: object; run?: string });

let titleRedactor: ((text: string | undefined) => string | undefined) | null = null;

/** The model redaction of a session name taken from a first prompt (title agent disabled, T-1801 M3). */
export function redactTitleText(text: string | undefined): string | undefined {
  titleRedactor ??= createTitleRedactor(runtimeKnown());
  return titleRedactor(text);
}
