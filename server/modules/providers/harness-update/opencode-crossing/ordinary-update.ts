/** ADR-269, ADR-275: ordinary updates are binary-only. A data migration is a separate action. */
import { isVersionAdvance, parseVersionOutput } from '../descriptors.js';
import { hashFile } from '../snapshot/durable-fs.js';
import { snapshotError } from '../snapshot/errors.js';
import type { SnapshotJobContext, SnapshotMutation } from '../snapshot-update.js';
import { appendLog, type RunResult } from '../update-jobs.js';

import { resolveCrossingDeps } from './crossing-deps.js';
import { installedReadsMigratedStores, storesReadyForOrdinaryUpdate } from './store-contract.js';

const done = (code: number): RunResult => ({ code, stdout: '', stderr: '', timedOut: false, quiesced: true });

/** Only an unavailable testing environment is inconclusive. Unexpected exceptions roll back. */
async function holdsSelfTest(ctx: SnapshotJobContext): Promise<boolean> {
  const tested = await resolveCrossingDeps().selfTest(ctx.layout.binaryPath);
  if (tested.verdict === 'passed') return true;
  const unavailable = tested.verdict === 'not_run' && tested.check === 'scratch';
  appendLog(ctx.job, `OpenCode self-test ${unavailable ? 'could not run' : 'failed'}: ${tested.check ?? 'unknown'}`);
  return unavailable;
}

/** Check the actual asset and version again after self-test, even for releases without a binary pin. */
export function ordinaryOpenCodeUpdate(judge: SnapshotMutation['judge']): SnapshotMutation {
  const deps = resolveCrossingDeps();
  let expected: { version: string; digest?: string } | undefined;
  return {
    kind: 'update',
    validateSource: async (from, binary, rt) => {
      if (!await installedReadsMigratedStores(binary) || !storesReadyForOrdinaryUpdate(rt)) {
        throw snapshotError('CROSSING_UNAVAILABLE', { reason: 'use_migration' });
      }
      from.openCodeContract = 'session_v2';
    },
    mutate: async (ctx) => {
      const { rt, descriptor: d, job, layout, manifest } = ctx;
      try {
        const spec = await deps.newestAsset();
        if (!isVersionAdvance(manifest.from.version ?? '', spec.version)) return done(0);
        expected = { version: spec.version, digest: spec.binarySha256 };
        await deps.installAsset({
          jobId: job.jobId, spec, destPath: layout.binaryPath,
          readVersion: async (bin) => {
            expected!.digest ??= hashFile(bin).sha256;
            return parseVersionOutput(await rt.runVersion(bin, d.versionArgs));
          },
        });
        return done(await holdsSelfTest(ctx) ? 0 : 1);
      } catch {
        appendLog(job, 'OpenCode installation or self-test failed.');
        return done(1);
      }
    },
    judge: (from, to, result) => {
      if (expected && (!expected.digest || to?.version !== expected.version || to.binarySha256 !== expected.digest)) return 'rollback';
      return judge(from, to, result);
    },
  };
}
