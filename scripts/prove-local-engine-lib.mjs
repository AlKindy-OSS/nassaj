/**
 * Verdict of the local-engine header-echo proof (T-2098 qa item 3) and the leak
 * feed of its kill switch (ADR-269 G2), shared by scripts/prove-local-engine.mjs
 * and its tests.
 */

import fs from 'node:fs';

/**
 * Reads the node:test summary. Proven only when the run exited 0 with at least
 * one pass, no failure and NO skip (a skip means the proof did not run).
 * @param {string} output combined runner output
 * @param {number|null} status runner exit status
 * @returns {{ proven: boolean, pass: number }}
 */
export function evaluateProbeOutput(output, status) {
  const count = (label) => {
    const match = new RegExp(`^ℹ ${label} (\\d+)$`, 'mu').exec(output);
    return match ? Number(match[1]) : null;
  };
  const pass = count('pass');
  const fail = count('fail');
  const skipped = count('skipped');
  const proven = status === 0 && pass !== null && pass > 0 && fail === 0 && skipped === 0;
  return { proven, pass: pass ?? 0 };
}

/**
 * Leak markers of one body written by assertNoCredentialLeak during the proof run
 * (server/services/isolation/local-leak-assertion.fixture-helper.ts). Malformed
 * lines and other bodies are ignored; an absent file means no leak was observed.
 * @param {string} file
 * @param {string} bodyName
 * @returns {string[]} the distinct finding names
 */
export function observedLeakFindings(file, bodyName) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const findings = new Set();
  for (const line of text.split('\n')) {
    let marker = null;
    try { marker = JSON.parse(line); } catch { continue; }
    if (marker?.body !== bodyName || !Array.isArray(marker.findings)) continue;
    for (const finding of marker.findings) if (typeof finding === 'string') findings.add(finding);
  }
  return [...findings];
}

/**
 * Appends a `local_engine_leak_observed` row to the node's audit log (ids, names
 * and the digest only). Returns why it did not when the database or table is absent.
 * @param {string|undefined} databasePath
 * @param {Record<string, unknown>} metadata
 * @returns {Promise<'recorded'|'no-database'|'no-audit-table'>}
 */
export async function auditObservedLeak(databasePath, metadata) {
  if (!databasePath || !fs.existsSync(databasePath)) return 'no-database';
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get();
    if (!table) return 'no-audit-table';
    db.prepare("INSERT INTO audit_log (user_id, action, metadata) VALUES (NULL, 'local_engine_leak_observed', ?)")
      .run(JSON.stringify(metadata));
    return 'recorded';
  } finally {
    db.close();
  }
}

/**
 * ADR-269 G2: after a proof run that did NOT prove the version, feeds the kill
 * switch. Only a leak marker of this body records the leak, keyed by the binary's
 * fingerprint, and audits it; any other failure records nothing.
 * @param {{ bodyName: string, bin: string, version: string, probe: string, markerFile: string,
 *   recordFile?: string, databasePath?: string }} input
 * @returns {Promise<{ recorded: boolean, findings: string[], audit?: string, digest?: string }>}
 */
export async function settleFailedProof({ bodyName, bin, version, probe, markerFile, recordFile, databasePath }) {
  const findings = observedLeakFindings(markerFile, bodyName);
  if (findings.length === 0) return { recorded: false, findings };
  const watch = await import('../server/services/isolation/local-engine-leak-watch.js');
  const digest = await watch.binaryFingerprint(bin);
  if (!digest) throw new Error(`leak observed but the ${bodyName} binary cannot be fingerprinted`);
  watch.recordObservedLeak(bodyName, digest, { probe, version, findings }, recordFile ?? watch.leakObservationsFile());
  const audit = await auditObservedLeak(databasePath, { body: bodyName, version, digest, probe, findings });
  return { recorded: true, findings, audit, digest };
}
