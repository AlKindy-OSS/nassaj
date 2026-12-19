/**
 * ADR-268 §6: the ordinary OpenCode update (`opencode upgrade`) never changes the generation.
 *
 * - From gen 1 it stays on gen 1: a run that lands on another generation is rolled back from
 *   its snapshot (`opencode upgrade` is not expected to cross; this keeps it so).
 * - On gen 2 it is refused: a gen-2 version moves only with a reviewed release that bumps the
 *   pin and re-runs the S0b kill criteria, never through the vendor's own updater.
 */
import { changesOpenCodeGeneration, isOpenCodeCrossed } from '@/modules/providers/list/opencode/adapter/install-layout.js';

import { parseVersionOutput, type HarnessDescriptor } from '../descriptors.js';
import { snapshotError } from '../snapshot/errors.js';
import type { VersionFacts } from '../snapshot/manifest.js';
import { resolveDescriptorBinary, type SnapshotRuntime } from '../snapshot-runtime.js';
import type { SnapshotVerdict } from '../snapshot-update.js';
import type { RunResult } from '../update-jobs.js';

const OPENCODE_ID = 'opencode';

type Judge = (from: VersionFacts, to: VersionFacts | null, result: RunResult) => SnapshotVerdict;

/** Throws OPENCODE_GEN2_UPDATE_PINNED when the installed OpenCode is already gen 2. */
export async function assertOrdinaryOpenCodeUpdate(rt: SnapshotRuntime, d: HarnessDescriptor): Promise<void> {
  if (d.id !== OPENCODE_ID) return;
  let version: string | null = null;
  try {
    version = parseVersionOutput(await rt.runVersion(resolveDescriptorBinary(d), d.versionArgs));
  } catch {
    return; // Not installed or unreadable: the snapshot preflight reports it.
  }
  if (isOpenCodeCrossed(version)) throw snapshotError('OPENCODE_GEN2_UPDATE_PINNED');
}

/** `judge`, except that an OpenCode run which changed the generation is rolled back. */
export function keepsOpenCodeGeneration(d: HarnessDescriptor, judge: Judge): Judge {
  if (d.id !== OPENCODE_ID) return judge;
  return (from, to, result) => (changesOpenCodeGeneration(from.version, to?.version ?? null) ? 'rollback' : judge(from, to, result));
}
