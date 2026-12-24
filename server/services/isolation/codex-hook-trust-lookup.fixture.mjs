/**
 * Runs one hook-trust lookup with the production code, for the sealed-namespace
 * proofs (T-2107 qa backlog, B-1790): argv[2] is a JSON spec
 *   { codexBin, codexHome, cwd, coreRoot?, home?, mode: 'read'|'ensure'|'launch' }
 * `read` prints the entries readCodexHookTrust returns; `ensure` applies
 * ensureCodexHomeHookTrust to the home and prints the entries it trusted; `launch` first
 * installs nassaj's hooks into the home as a launch does (materializeCodexHomeHooks, T-2128).
 */

import { materializeCodexHomeHooks } from './codex-home-hooks.js';
import { ensureCodexHomeHookTrust, readCodexHookTrust } from './codex-hook-trust.js';

const spec = JSON.parse(process.argv[2]);
const input = { codexBin: spec.codexBin, codexHome: spec.codexHome, cwd: spec.cwd, ...('coreRoot' in spec ? { coreRoot: spec.coreRoot } : {}) };
if (spec.mode === 'launch') input.requireBlocking = !materializeCodexHomeHooks(spec.codexHome, { home: spec.home, coreRoot: spec.coreRoot }).reason;
const entries = spec.mode !== 'read' ? await ensureCodexHomeHookTrust(input) : await readCodexHookTrust(input);
process.stdout.write(`${JSON.stringify({ entries })}\n`);
