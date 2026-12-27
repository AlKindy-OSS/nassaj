/**
 * ADR-268 §1 step 4: the gen-2 hello check. On top of the ADR-226 triple (per-turn nonce,
 * plugin digest, protocol) the hello must list exactly the hooks the V2 plugin registers
 * (sent only after every registration returned) and name the turn's own directory and a
 * project id: a hello for any other directory is refused and ends the turn.
 */
import { isSamePath, realPathSync } from '@/platform/windows-paths.js';
import { BROKER_CODES } from '@/services/permission-parity/parity-broker.js';

import type { OpenCodeRelay } from '../../opencode-relay.js';

/** The protocol literal; the same string is in server/assets/opencode/v2/index.js. */
export const OPENCODE2_PARITY_PROTOCOL = 'nassaj-opencode-parity/2';

/** The hooks the V2 plugin registers, sorted (the hello carries them sorted). */
export const OPENCODE2_PLUGIN_HOOKS = Object.freeze([
  'session.compaction', 'session.context', 'session.generate', 'session.title', 'shell.create.before', 'tool.execute.after', 'tool.execute.before',
]);

type HelloFrame = { nonce?: unknown; pluginDigest?: unknown; protocol?: unknown; hooks?: unknown; directory?: unknown; projectID?: unknown };
type Verdict = { ok: true; reply?: object; acknowledgeRelay?: (attached: boolean) => void } | { ok: false; code: string; detail: { reason: string } };

const refused = (reason: string): Verdict => ({ ok: false, code: BROKER_CODES.helloRefused, detail: { reason } });

function sameDirectory(reported: unknown, cwd: string): boolean {
  if (typeof reported !== 'string' || reported === '') return false;
  if (reported === cwd) return true;
  try {
    return isSamePath(realPathSync(reported), realPathSync(cwd));
  } catch {
    return false;
  }
}

/** The broker hello policy of one gen-2 turn. */
export function gen2HelloPolicy(expected: { nonce: string; pluginDigest: string; cwd: string; relay?: OpenCodeRelay | null }) {
  return {
    check(frame: HelloFrame): Verdict {
      if (frame?.nonce !== expected.nonce) return refused('hello nonce mismatch');
      if (frame.pluginDigest !== expected.pluginDigest) return refused('hello pluginDigest mismatch');
      if (frame.protocol !== OPENCODE2_PARITY_PROTOCOL) return refused('hello protocol mismatch');
      const hooks = Array.isArray(frame.hooks) ? frame.hooks : [];
      if (hooks.length !== OPENCODE2_PLUGIN_HOOKS.length || hooks.some((hook, i) => hook !== OPENCODE2_PLUGIN_HOOKS[i])) {
        return refused('hello hook list mismatch');
      }
      if (!sameDirectory(frame.directory, expected.cwd)) return refused('hello directory is not the turn\'s cwd');
      if (typeof frame.projectID !== 'string' || frame.projectID === '') return refused('hello carries no project id');
      if (!expected.relay?.gate) return { ok: true };
      const { server, url, token, gate } = expected.relay;
      return { ok: true, reply: { relay: { server, url, token } }, acknowledgeRelay: gate.acknowledge };
    },
  };
}
