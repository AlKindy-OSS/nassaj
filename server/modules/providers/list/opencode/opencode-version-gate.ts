/** ADR-269: one supported protocol. Never run --version to decide whether a turn may start. */
import path from 'node:path';

import { OPENCODE_GEN2_ADAPTER } from './adapter/gen2/index.js';
import type { OpenCode2SelfTestResult } from './adapter/gen2/self-test.js';
import { openCodeFileIdentity, probeBinary } from './adapter/installed-version.js';
import type { OpenCodeAdapter } from './adapter/opencode-adapter.js';

type Probe = (binary: string) => Promise<OpenCode2SelfTestResult>;
const selfTest: Probe = async (binary) => (await import('./adapter/gen2/self-test.js')).runOpenCode2ParitySelfTest(binary);

/** Exercise the current executable once per digest, in a disposable home. */
export function probeOpenCodeRuntime(binary: string, probe: Probe = selfTest, fresh = false): Promise<OpenCode2SelfTestResult> {
  return probeBinary(binary, probe, fresh);
}

type Refusal = Error & { code: string };
export type OpenCodeAdmission = { current: () => boolean } & (
  | { adapter: OpenCodeAdapter; refusal: null }
  | { adapter: null; refusal: Refusal }
);

function refused(missing: boolean): OpenCodeAdmission {
  const message = missing ? 'لم يُعثر على برنامج OpenCode. تحقّق من تثبيته.'
    : 'تعذّر التحقّق من توافق OpenCode مع الأذونات وحفظ المحادثات. لم تبدأ العملية.';
  const code = missing ? 'opencode_not_found' : 'opencode_runtime_incompatible';
  return { adapter: null, refusal: Object.assign(new Error(message), { code }), current: () => false };
}

/** A writable launch needs a verified protocol and the same file at actual spawn. */
export async function resolveOpenCodeAdapter(deps: { resolveBinary: () => string; probe?: Probe }): Promise<OpenCodeAdmission> {
  let binary: string;
  try { binary = deps.resolveBinary(); } catch { return refused(true); }
  const identity = openCodeFileIdentity(binary);
  if (!identity) return refused(true);
  const current = () => {
    try { return deps.resolveBinary() === binary && openCodeFileIdentity(binary) === identity; }
    catch { return false; }
  };
  const result = await probeOpenCodeRuntime(binary, deps.probe);
  if (result.verdict === 'failed' || !current()) return refused(false);
  if (result.verdict === 'not_run' && !(result.check === 'scratch' && result.storeVerified)) {
    const refusal = Object.assign(new Error('تعذّر فحص مخزن OpenCode مؤقتًا. أعد المحاولة.'), { code: 'opencode_probe_unavailable' });
    return { adapter: null, refusal, current: () => false };
  }
  return { adapter: OPENCODE_GEN2_ADAPTER, refusal: null, current };
}

/** Check the member's own store and the registry binary again at final PTY admission. */
export async function admitOpenCodeTerminal() {
  const { resolveOpenCodeBinaryPath } = await import('@/shared/utils.js');
  const admission = await resolveOpenCodeAdapter({ resolveBinary: resolveOpenCodeBinaryPath });
  return {
    refusal: admission.refusal,
    current: admission.current,
    checkStore: async (env: NodeJS.ProcessEnv) => {
      if (!env.XDG_DATA_HOME || !admission.adapter) throw new Error('OpenCode data home unavailable');
      await admission.adapter.store.assertTurnStore(path.join(env.XDG_DATA_HOME, 'opencode', 'opencode.db'));
    },
  };
}
