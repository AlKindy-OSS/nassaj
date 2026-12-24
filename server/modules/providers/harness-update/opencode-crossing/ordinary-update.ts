/**
 * ADR-268 §6, ADR-275 §4: the ordinary OpenCode update never changes the generation.
 *
 * - Legacy installs require the dedicated migration with its full data backup.
 * - On gen 2 Nassaj installs the newest published release itself, verified by the vendor's sha512
 *   (gen2-release.ts), at the path the crossing uses, then self-tests it. No conversation store is
 *   read or copied.
 */
import { changesOpenCodeGeneration, openCodeGenerationOf } from '@/modules/providers/list/opencode/adapter/install-layout.js';

import { isVersionAdvance, parseVersionOutput, type HarnessDescriptor } from '../descriptors.js';
import { snapshotError } from '../snapshot/errors.js';
import type { HarnessSnapshotManifest, VersionFacts } from '../snapshot/manifest.js';
import { readInstalledVersion, type SnapshotRuntime } from '../snapshot-runtime.js';
import type { SnapshotJobContext, SnapshotMutation, SnapshotVerdict } from '../snapshot-update.js';
import { appendLog, type RunResult } from '../update-jobs.js';

import { type CrossingDeps, resolveCrossingDeps } from './crossing-deps.js';
import { mayHoldMigratedStore } from './crossing-rollback.js';

type Judge = (from: VersionFacts, to: VersionFacts | null, result: RunResult) => SnapshotVerdict;

type Mutate = SnapshotMutation['mutate'];

const done = (code: number): RunResult => ({ code, stdout: '', stderr: '', timedOut: false, quiesced: true });

/**
 * The self-test of the installed gen-2 binary. Only a check that ran and failed takes the version
 * out; one that could not run is no fact about it (ADR-269), and every turn repeats the hello.
 */
async function holdsSelfTest(ctx: SnapshotJobContext, deps: CrossingDeps): Promise<boolean> {
  const tested = await deps.selfTest(ctx.layout.binaryPath).catch(() => null);
  if (tested?.verdict === 'passed') return true;
  const failed = tested?.verdict === 'failed';
  appendLog(ctx.job, `OpenCode 2 self-test ${failed ? 'failed' : 'could not run'}: ${tested?.check ?? 'unknown'}`);
  return !failed;
}

/** Installs the newest gen-2 release and self-tests it; already on it (or past it): nothing is downloaded. */
async function installNewestGen2(ctx: SnapshotJobContext): Promise<RunResult> {
  const { rt, descriptor: d, job, layout, manifest } = ctx;
  const deps = resolveCrossingDeps();
  try {
    const spec = await deps.newestAsset();
    if (!spec) {
      appendLog(job, 'A new OpenCode generation is out; it is not installed automatically.');
      return done(0);
    }
    if (!isVersionAdvance(manifest.from.version ?? '', spec.version)) return done(0);
    await deps.installAsset({
      jobId: job.jobId, spec, destPath: layout.binaryPath,
      readVersion: async (bin) => parseVersionOutput(await rt.runVersion(bin, d.versionArgs)),
    });
    return done(await holdsSelfTest(ctx, deps) ? 0 : 1);
  } catch (error) {
    appendLog(job, `OpenCode 2 was not updated: ${error instanceof Error ? error.message : 'unknown error'}`);
    return done(1);
  }
}

/** Refuse direct legacy updates before any snapshot or vendor command. */
export function requireOpenCode2(from: VersionFacts): void {
  if (openCodeGenerationOf(from.version) !== 2) throw snapshotError('CROSSING_UNAVAILABLE', { reason: 'use_migration' });
}

/** OpenCode uses the verified installer. Other harnesses retain their vendor updater. */
export function openCodeUpdateFor(d: HarnessDescriptor, vendorUpdate: Mutate): Mutate {
  if (d.majorCrossing === null) return vendorUpdate;
  return installNewestGen2;
}

/**
 * ADR-275 I3: an ordinary snapshot belongs to the OpenCode generation it was taken on. Putting
 * its program back after the crossing would leave stores that program cannot open, so it is
 * refused; the way back is the crossing rollback, with its data rules. An install that answers no
 * version is judged by what OpenCode 2 leaves: a finished crossing (`crossed`) or a migrated store.
 */
export async function assertSameOpenCodeGeneration(
  rt: SnapshotRuntime, d: HarnessDescriptor, m: HarnessSnapshotManifest, crossed: boolean,
): Promise<void> {
  if (d.majorCrossing === null || m.kind === 'crossing') return;
  const installed = await readInstalledVersion(rt, d);
  const changed = installed === null ? crossed || mayHoldMigratedStore(m, rt.home) : changesOpenCodeGeneration(installed, m.from.version);
  if (changed) throw snapshotError('ROLLBACK_GENERATION_CHANGED');
}

/** `judge`, except that an OpenCode run which changed the generation is rolled back. */
export function keepsOpenCodeGeneration(d: HarnessDescriptor, judge: Judge): Judge {
  if (d.majorCrossing === null) return judge;
  return (from, to, result) => (changesOpenCodeGeneration(from.version, to?.version ?? null) ? 'rollback' : judge(from, to, result));
}
