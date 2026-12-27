/**
 * ADR-268 §6: the OpenCode 1 → 2 crossing, the owner's individual button only.
 *
 * It runs the shared snapshot state machine (snapshot-update.ts) with its own descriptor view:
 *   1. preflight: a supported build for this platform, this release runs gen 2, nassaj-core has the
 *      bridge marker, still on gen 1 (crossing-deps.ts); the disk guard counts the install root
 *      and every member's store;
 *   2. lease and drain: no live OpenCode or GLM turn (the shared live-session gate);
 *   3. snapshot: the whole `~/.opencode` and, for the host and every member home, `opencode.db`
 *      through the SQLite backup API and `auth.json`; kept outside the age and count caps;
 *   4. install the latest gen 2 over `~/.opencode/bin/opencode` (verified asset, as gen 1 is);
 *   5. verify: `--version` and digest match the verified release, then the parity self-test in a throwaway
 *      XDG tree, so no member store is migrated by the check;
 *   6. any failure in 4 or 5 restores the install root automatically and never touches a store. If
 *      a store was converted meanwhile, the snapshot is kept and the owner is offered its copy back
 *      (ADR-275 I2: the ordinary rollback with data, with its own acknowledgement).
 * Never part of "update all": the batch only runs the ordinary update, and this action needs
 * a single-use `crossing` acknowledgement the batch never carries.
 */
import { parseVersionOutput, getHarnessDescriptor, type HarnessDescriptor } from '../descriptors.js';
import { pinBreakFacts, verifyActionAcks } from '../acks.js';
import type { ReleaseAssetSpec } from '../opencode-asset.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { snapshotError } from '../snapshot/errors.js';
import type { VersionFacts } from '../snapshot/manifest.js';
import { readInstalledVersion, resolveDescriptorBinary, resolveSnapshotRuntime, type SnapshotRuntime } from '../snapshot-runtime.js';
import { startSnapshotJob, type SnapshotMutation, type SnapshotVerdict } from '../snapshot-update.js';
import type { RunResult } from '../update-jobs.js';
import type { HarnessUpdateJob } from '../../../../../shared/harness-update.contract.js';

import { crossingRefusal, resolveCrossingDeps, type CrossingDeps } from './crossing-deps.js';
import { mayHoldMigratedStore } from './crossing-rollback.js';
import { crossingSnapshotView } from './install-root.js';
import { installedReadsMigratedStores, storesReadyForOrdinaryUpdate } from './store-contract.js';

export { _setCrossingDepsOverrides, type CrossingDeps } from './crossing-deps.js';

/** The crossing snapshot stays restorable until gen 1 is retired (S10); a year bounds it. */
const KEEP_UNTIL_GEN1_RETIRED_MS = 365 * 24 * 60 * 60 * 1000;

function result(code: number): RunResult {
  return { code, stdout: '', stderr: '', timedOut: false, quiesced: true };
}

/** Steps 4 and 5: the verified install, then the parity self-test on the installed binary. */
function crossingMutation(rt: SnapshotRuntime, d: HarnessDescriptor, deps: CrossingDeps, asset: ReleaseAssetSpec, source: string): SnapshotMutation {
  let expectedDigest: string | undefined;
  return {
    kind: 'crossing',
    keepForMs: KEEP_UNTIL_GEN1_RETIRED_MS,
    validateSource: async (from, binary) => {
      if (from.version !== source) throw snapshotError('PREFLIGHT_CHANGED');
      const compatible = await installedReadsMigratedStores(binary);
      const reason = crossingRefusal(compatible && storesReadyForOrdinaryUpdate(rt), deps);
      if (reason) throw snapshotError('CROSSING_UNAVAILABLE', { reason });
      if (compatible) from.openCodeContract = 'session_v2';
    },
    mutate: async (ctx) => {
      try {
        await deps.installAsset({
          jobId: ctx.job.jobId, spec: asset, destPath: ctx.layout.binaryPath,
          readVersion: async (bin) => {
            expectedDigest = hashFile(bin).sha256;
            return parseVersionOutput(await rt.runVersion(bin, d.versionArgs));
          },
        });
        if (asset.binarySha256) expectedDigest = asset.binarySha256;
      } catch {
        return result(1);
      }
      const tested = await deps.selfTest(ctx.layout.binaryPath).catch(() => null);
      return result(tested?.verdict === 'passed' ? 0 : 1);
    },
    afterRollback: (ctx) => (mayHoldMigratedStore(ctx.manifest, rt.home) ? {
      code: 'CROSSING_DATA_RESTORE_OFFERED',
      message: 'OpenCode 1 is back, but a member store was already converted; roll back with data to return its copy.',
    } : null),
    judge: (_from: VersionFacts, to: VersionFacts | null, run: RunResult): SnapshotVerdict => {
      const verified = expectedDigest && to?.version === asset.version && to.binarySha256 === expectedDigest;
      return run.code === 0 && verified ? 'succeeded' : 'rollback';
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
  const from = await readInstalledVersion(rt, base);
  if (from === null) throw snapshotError('CROSSING_UNAVAILABLE', { reason: 'not_installed' });
  const compatible = await installedReadsMigratedStores(resolveDescriptorBinary(base));
  const reason = crossingRefusal(compatible && storesReadyForOrdinaryUpdate(rt), deps);
  if (reason) throw snapshotError('CROSSING_UNAVAILABLE', { reason });
  const asset = await deps.newestAsset().catch(() => { throw snapshotError('ASSET_HTTP_STATUS'); });
  verifyActionAcks(rt, base, {
    action: 'cross', userId: opts.userId, acks: opts.acks, dataLoss: null,
    pinBreak: pinBreakFacts(rt, base, asset.version),
    crossing: { from, to: asset.version },
  });
  return startSnapshotJob(crossingSnapshotView(base), {
    rt, userId: opts.userId, trigger: 'manual', mutation: crossingMutation(rt, base, deps, asset, from),
  });
}
