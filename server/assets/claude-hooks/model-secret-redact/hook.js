/**
 * Claude Code PostToolUse secret-redaction hook (T-1801 M4, ADR-236 §5). Reads the hook JSON on
 * stdin and prints the allow token, followed by the replacement JSON when the output changes:
 *   `nassaj-model-redact:ok:v1{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":…}}`
 * The settings wrapper (settings-entry.json, K5) runs this under `env -i` with a hard kill and
 * strips the token; no token means the engine failed, and the wrapper runs fallback.js.
 *
 * Inputs: the host set (`~/.config/nassaj/redaction/host.fp`, M2) and the bundled detector
 * library (lib/, byte-identical copies of nassaj-dev sources, §3c). Node built-ins only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { transcriptClaudeVersion } from './claude-version.js';
import { logHookEvents } from './hook-events.js';
import { computeLibDigest } from './lib-digest.js';
import { defaultRedactionDir, readHostSet } from './lib/services/model-redaction/host-fingerprint-set.js';
import { modelMarker, redactForModel } from './lib/services/model-secret-redactor.js';
import { sourceHintForOutput } from './lib/services/permission-parity/tool-output-source-hint.js';
import { readPersistedOutput } from './persisted-output.js';
import { ALLOW_TOKEN, INTERNAL_DEADLINE_MS, processPostToolUse } from './redact-engine.js';

const BUNDLE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * The real dependencies of the engine.
 * @param {{redactionDir?: string}} [options]
 */
export function createHookDeps({ redactionDir = defaultRedactionDir() } = {}) {
  return {
    redactionDir,
    events: [],
    hostSet: () => readHostSet(redactionDir, { now: Date.now() }),
    libDigest: computeLibDigest(BUNDLE_DIR),
    detector: { redactForModel, modelMarker, sourceHintForOutput },
    clock: () => performance.now(),
    deadlineMs: INTERNAL_DEADLINE_MS,
    readPersisted: readPersistedOutput,
    claudeVersion: (payload) => transcriptClaudeVersion(payload?.transcript_path),
  };
}

/**
 * One hook run: stdin text in, stdout text out. Unparsable input passes (allow token only).
 * @param {string} stdinText
 * @param {ReturnType<typeof createHookDeps>} deps
 * @returns {string}
 */
export function runHook(stdinText, deps) {
  let payload;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    return ALLOW_TOKEN;
  }
  const { output, events } = processPostToolUse(payload, deps);
  deps.events?.push(...events);
  logHookEvents(deps.redactionDir, events, { session: payload?.session_id });
  return output ? `${ALLOW_TOKEN}${JSON.stringify(output)}` : ALLOW_TOKEN;
}

/** Writes all of `text` to fd 1 (a pipe may take it in parts). */
export function writeAll(text, fd = 1) {
  const buffer = Buffer.from(text, 'utf8');
  for (let at = 0; at < buffer.length;) at += fs.writeSync(fd, buffer, at, buffer.length - at);
}

function main() {
  writeAll(runHook(fs.readFileSync(0, 'utf8'), createHookDeps()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
