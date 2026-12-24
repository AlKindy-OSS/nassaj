/** The Codex checks that run once after the server listens (T-1872, ADR-275 S6). */
import { launchAvailabilityRefusal } from '@/modules/harness-availability/index.js';
import { acquireCodexLaunchIdentity, prewarmCodexLaunchIdentity } from '@/shared/codex-executable.js';
import { prewarmCodexRuntimeCompat } from '@/shared/codex-runtime-compat.js';

import { prewarmCodexRunPolicy } from './codex-run-policy.js';

/** Measures the installed Codex, then tries it. On Windows nothing is started while Codex is refused there. */
export async function runCodexBootProbes(acquire = acquireCodexLaunchIdentity): Promise<void> {
  if (process.platform === 'win32' && launchAvailabilityRefusal('codex') !== null) return;
  prewarmCodexLaunchIdentity(acquire);
  await Promise.all([
    prewarmCodexRuntimeCompat(acquire),
    // ADR-275 S6: prove once that this Codex stops a tool whose permission check failed.
    prewarmCodexRunPolicy(acquire),
  ]);
}
