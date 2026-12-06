/**
 * Fallback of the Claude redaction hook (T-1801 M4, ADR-236 §4, K5). The settings wrapper runs
 * it when hook.js failed: no allow token (crash, load error, broken library) or the hard kill
 * (exit 137 → code `deadline`). It imports no detector: only the shape adapters.
 *  - provisioned node (marker or host.fp present, D8) → WITHHELD in the tool's exact shape;
 *  - unprovisioned node → pass (R1: a fresh node does not freeze Claude);
 *  - an unhandled tool or shape → pass (nothing valid to write).
 * The switch is not read here: its MAC cannot be checked without the library, and §2 reads an
 * unverifiable switch as on. Prints the allow token, then the JSON when it withholds.
 * Usage: node fallback.js <code>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SHAPE, adapterFor, replacementOutput, withheldResponse, withheldText } from './claude-shapes.js';

const ALLOW_TOKEN = 'nassaj-model-redact:ok:v1';
const CODES = new Set(['deadline', 'engine_failed']);

function provisioned(dir) {
  return ['provisioned', 'host.fp'].some((name) => {
    try {
      fs.lstatSync(path.join(dir, name));
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The fallback stdout for one payload.
 * @param {string} stdinText
 * @param {string} code
 * @param {string} dir the redaction dir
 */
export function fallbackOutput(stdinText, code, dir) {
  let payload;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    return ALLOW_TOKEN;
  }
  if (payload?.hook_event_name !== 'PostToolUse' || !provisioned(dir)) return ALLOW_TOKEN;
  const adapter = adapterFor(payload.tool_name);
  if (!adapter || adapter.check(payload.tool_response) !== SHAPE.OK) return ALLOW_TOKEN;
  const text = withheldText(CODES.has(code) ? code : 'engine_failed', adapter.exitCode);
  return `${ALLOW_TOKEN}${JSON.stringify(replacementOutput(withheldResponse(adapter, payload.tool_response, text)))}`;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url));
if (isMain) {
  const dir = path.join(os.homedir(), '.config', 'nassaj', 'redaction');
  const out = Buffer.from(fallbackOutput(fs.readFileSync(0, 'utf8'), process.argv[2], dir), 'utf8');
  for (let at = 0; at < out.length;) at += fs.writeSync(1, out, at, out.length - at);
}
