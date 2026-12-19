/**
 * ADR-269 G2 qa item 1: the ONE assertion of the local-engine header-echo proofs
 * that feeds the leak kill switch. It fails only when a vendor credential (a dummy
 * login, key or token planted in the sandbox) reached the local server; on that
 * failure it appends a marker line to NASSAJ_TEST_LOCAL_LEAK_MARKER_FILE, which
 * scripts/prove-local-engine.mjs reads to record the leak for the exact binary.
 * Every other assertion of a proof (bearer missing, a hook, a stray DNS packet)
 * is an ordinary failure and records nothing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';

/** Set by scripts/prove-local-engine.mjs (NASSAJ_TEST_* survives the isolated runner). */
export const LEAK_MARKER_ENV = 'NASSAJ_TEST_LOCAL_LEAK_MARKER_FILE';

/** The credential-bearing fields of a request summary, as the echo fixtures report them. */
export type CredentialSignals = {
  authorization?: string;
  xApiKey?: string | boolean;
  leakedHeaders?: string[];
  bodyHasDummy?: boolean;
  [other: string]: unknown;
};

/**
 * Names (never values) of the vendor-credential signals in one request: a dummy
 * Authorization or x-api-key, any other header carrying a dummy, a dummy in the body.
 * @param {CredentialSignals} request
 * @returns {string[]}
 */
export function credentialLeakFindings(request: CredentialSignals): string[] {
  const findings: string[] = [];
  if (request.authorization === 'dummy') findings.push('authorization');
  if (request.xApiKey === 'dummy') findings.push('x-api-key');
  for (const name of request.leakedHeaders ?? []) findings.push(`header:${name}`);
  if (request.bodyHasDummy === true) findings.push('body');
  return findings;
}

/**
 * Fails (and marks the leak) when any request of a PROTECTED run carried a vendor
 * credential. Never call it on a baseline run, where the leak is the expectation.
 * @param {'claude'|'codex'|'dsh'} body
 * @param {string} probe the proof file name
 * @param {CredentialSignals[]} requests
 */
export function assertNoCredentialLeak(body: 'claude' | 'codex' | 'dsh', probe: string, requests: CredentialSignals[]): void {
  const findings = [...new Set(requests.flatMap(credentialLeakFindings))];
  if (findings.length === 0) return;
  const markerFile = process.env[LEAK_MARKER_ENV];
  if (markerFile) fs.appendFileSync(markerFile, `${JSON.stringify({ body, probe, findings })}\n`, { mode: 0o600 });
  assert.fail(`credential leak observed: ${findings.join(', ')}`);
}
