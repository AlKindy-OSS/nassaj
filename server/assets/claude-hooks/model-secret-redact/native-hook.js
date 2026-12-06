/**
 * Codex / agy PostToolUse secret-redaction hook (T-1801 M7, ADR-236 §5). Usage:
 *   node native-hook.js --harness codex|agy --home <passwd home>
 * Reads the hook JSON on stdin and prints the allow token, followed by the harness's replacement
 * JSON when the output changes (native-engine.js). The K5 wrapper (native-entries.json) runs it
 * under `env -i` with a hard kill and strips the token; no token means the engine failed, and the
 * wrapper itself withholds on a provisioned node.
 *
 * `--home` is the account's passwd home, resolved by the wrapper: agy runs with HOME set to the
 * member's own tree, but the host set (M2) lives once per node under the account home.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { logHookEvents } from './hook-events.js';
import { createHookDeps, writeAll } from './hook.js';
import { defaultRedactionDir } from './lib/services/model-redaction/host-fingerprint-set.js';
import { processNativePostToolUse } from './native-engine.js';
import { ALLOW_TOKEN } from './redact-engine.js';

export const NATIVE_HARNESSES = Object.freeze(['codex', 'agy']);

/**
 * The real dependencies for one harness.
 * @param {{harness: string, home: string}} options `home` must be absolute
 */
export function createNativeHookDeps({ harness, home }) {
  if (!NATIVE_HARNESSES.includes(harness)) throw new Error(`unsupported harness: ${String(harness).slice(0, 40)}`);
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Error('--home must be an absolute path');
  return { ...createHookDeps({ redactionDir: defaultRedactionDir(home) }), harness };
}

/**
 * One hook run: stdin text in, stdout text out. Unparsable input is withheld on a provisioned node
 * and passes on an unprovisioned one (qa round 1 L1).
 * @param {string} stdinText
 * @param {ReturnType<typeof createNativeHookDeps>} deps
 */
export function runNativeHook(stdinText, deps) {
  let payload = null;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    /* null: the engine withholds it on a provisioned node */
  }
  const { output, events, session } = processNativePostToolUse(deps.harness, payload, deps);
  deps.events.push(...events);
  // hook-events.js stays byte-identical to the Claude bundle's (M6): the event's own `harness` key wins.
  logHookEvents(deps.redactionDir, events.map((event) => ({ ...event, harness: deps.harness })), { session });
  return output ? `${ALLOW_TOKEN}${JSON.stringify(output)}` : ALLOW_TOKEN;
}

/** The value after `flag` in argv, or ''. */
function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i < 0 ? '' : String(argv[i + 1] ?? '');
}

function main(argv) {
  const deps = createNativeHookDeps({ harness: argValue(argv, '--harness'), home: argValue(argv, '--home') });
  writeAll(runNativeHook(fs.readFileSync(0, 'utf8'), deps));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main(process.argv.slice(2));
