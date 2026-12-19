/**
 * ADR-268 §6: the OpenCode 1 → 2 crossing, the owner's individual button only.
 *
 * It runs the shared snapshot state machine (snapshot-update.ts) with its own descriptor view:
 *   1. preflight: a pinned build for this platform, this release runs gen 2, nassaj-core has the
 *      bridge marker, still on gen 1 (crossing-deps.ts); the disk guard counts the install root
 *      and every member's store;
 *   2. lease and drain: no live OpenCode or GLM turn (the shared live-session gate);
 *   3. snapshot: the whole `~/.opencode` and, for the host and every member home, `opencode.db`
 *      through the SQLite backup API and `auth.json`; kept outside the age and count caps;
 *   4. install the pinned gen 2 over `~/.opencode/bin/opencode` (verified asset, as gen 1 is);
 *   5. verify: `--version` and digest equal the pin, then the parity self-test in a throwaway
 *      XDG tree, so no member store is migrated by the check;
 *   6. any failure in 4 or 5 restores the install root automatically; no store has changed.
 * Never part of "update all": the batch only runs the ordinary update, and this action needs
 * a single-use `crossing` acknowledgement the batch never carries.
 */
import { parseVersionOutput, getHarnessDescriptor, type HarnessDescriptor } from '../descriptors.js';
import { pinBreakFacts, verifyActionAcks } from '../acks.js';
import { snapshotError } from '../snapshot/errors.js';
import type { VersionFacts } from '../snapshot/manifest.js';
import { resolveDescriptorBinary, resolveSnapshotRuntime, type SnapshotRuntime } from '../snapshot-runtime.js';
import { startSnapshotJob, type SnapshotMutation, type SnapshotVerdict } from '../snapshot-update.js';
import type { RunResult } from '../update-jobs.js';
import type { HarnessUpdateJob } from '../../../../../shared/harness-update.contract.js';

import { crossingRefusal, resolveCrossingDeps, type CrossingDeps } from './crossing-deps.js';
import { crossingSnapshotView } from './install-root.js';

export { _setCrossingDepsOverrides, type CrossingDeps } from './crossing-deps.js';

/** The crossing snapshot stays restorable until gen 1 is retired (S10); a year bounds it. */
const KEEP_UNTIL_GEN1_RETIRED_MS = 365 * 24 * 60 * 60 * 1000;

function result(code: number): RunResult {
  return { code, stdout: '', stderr: '', timedOut: false, quiesced: true };
}

/** The installed version through the launch resolver, or null when none answers. */
async function installedVersion(rt: SnapshotRuntime, d: HarnessDescriptor): Promise<string | null> {
  try {
    return parseVersionOutput(await rt.runVersion(resolveDescriptorBinary(d), d.versionArgs));
  } catch {
    return null;
  }
}

/** Steps 4 and 5: the pinned install, then the parity self-test on the installed binary. */
function crossingMutation(rt: SnapshotRuntime, d: HarnessDescriptor, deps: CrossingDeps): SnapshotMutation {
  return {
    kind: 'crossing',
    keepForMs: KEEP_UNTIL_GEN1_RETIRED_MS,
    mutate: async (ctx) => {
      try {
        await deps.installAsset({
          jobId: ctx.job.jobId, spec: deps.asset, destPath: ctx.layout.binaryPath,
          readVersion: async (bin) => parseVersionOutput(await rt.runVersion(bin, d.versionArgs)),
        });
      } catch {
        return result(1);
      }
      const passed = await deps.selfTest(ctx.layout.binaryPath).catch(() => false);
      return result(passed ? 0 : 1);
    },
    judge: (_from: VersionFacts, to: VersionFacts | null, run: RunResult): SnapshotVerdict => {
      const pinned = to?.version === deps.asset.version && to.binarySha256 === deps.asset.binarySha256;
      return run.code === 0 && pinned ? 'succeeded' : 'rollback';
    },
  };
}

/**
 * POST /api/providers/opencode/cross. Refusals before any change: 409 CROSSING_UNAVAILABLE
 * (details `{reason}`), 409 CONFIRMATION_REQUIRED (the three-consequence warning), and the
 * shared snapshot preflight (409/423/507).
 */
export async function startOpenCodeCrossing(
  opts: { userId: number | null; acks: unknown },
  perCall: Partial<SnapshotRuntime> = {},
): Promise<HarnessUpdateJob> {
  const base = getHarnessDescriptor('opencode');
  if (!base?.snapshot) throw snapshotError('NOT_RESTORE_COMPATIBLE');
  const rt = resolveSnapshotRuntime(perCall);
  const deps = resolveCrossingDeps();
  const from = await installedVersion(rt, base);
  const reason = crossingRefusal(from, deps);
  if (reason || from === null) throw snapshotError('CROSSING_UNAVAILABLE', { reason: reason ?? 'not_installed' });
  verifyActionAcks(rt, base, {
    action: 'cross', userId: opts.userId, acks: opts.acks, dataLoss: null,
    pinBreak: pinBreakFacts(rt, base, deps.asset.version),
    crossing: { from, to: deps.asset.version },
  });
  return startSnapshotJob(crossingSnapshotView(base), {
    rt, userId: opts.userId, trigger: 'manual', mutation: crossingMutation(rt, base, deps),
  });
}
