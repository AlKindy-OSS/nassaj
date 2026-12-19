/**
 * Proof diagnostics (ADR-269): the one place at run time that reads the proven-version
 * registries. For each feature a proof script covers, the status row shows the installed
 * version, the newest version the script recorded, and proven | unverified. It feeds no gate:
 * Nassaj runs every harness version; a missing proof is a line in Settings, not an outage.
 */
import {
  isLocalCliVersionProven,
  readProvenVersions,
} from '@/services/isolation/claude-local-cli-proof.js';
import {
  isRefreshLockVersionProven,
  readRefreshLockProvenVersions,
} from '@/services/isolation/claude-refresh-lock-proof.js';
import {
  isSharedResumeModeProven,
  readSharedResumeProven,
  SHARED_RESUME_MODES,
} from '@/services/isolation/claude-shared-resume-proof.js';
import { PINNED_VENDOR_DIGESTS } from '@/services/isolation/vendor-binary-integrity.js';

import type { HarnessProofDiagnostic } from '../../../../../shared/harness-update.contract.js';

import { compareVersions } from '../npm-lock/dsh-pipeline-update.js';

/** One proof source: the versions it recorded and whether `version` passed it. */
interface ProofSource {
  feature: string;
  recorded: () => string[];
  proven: (version: string) => boolean;
}

const localEngine = (body: string): ProofSource => ({
  feature: 'local_engine',
  recorded: () => Object.keys(readProvenVersions(undefined, body)),
  proven: (version) => isLocalCliVersionProven(body, version),
});

/** The proof sources per harness id; a harness absent here has no proofs. */
const PROOF_SOURCES: Readonly<Record<string, readonly ProofSource[]>> = Object.freeze({
  claude: [
    {
      feature: 'shared_writing',
      recorded: () => Object.keys(readSharedResumeProven()),
      proven: (version) => SHARED_RESUME_MODES.some((mode: string) => isSharedResumeModeProven(version, mode)),
    },
    localEngine('claude'),
    {
      feature: 'credential_refresh',
      recorded: () => Object.keys(readRefreshLockProvenVersions()),
      proven: (version) => isRefreshLockVersionProven(version),
    },
  ],
  codex: [localEngine('codex')],
  dsh: [localEngine('dsh')],
  opencode: [{
    feature: 'reviewed_build',
    recorded: () => [PINNED_VENDOR_DIGESTS.opencode.version],
    proven: (version) => version === PINNED_VENDOR_DIGESTS.opencode.version,
  }],
});

/** The newest of `versions` (semver order), or null. */
function newest(versions: string[]): string | null {
  return [...versions].sort(compareVersions).at(-1) ?? null;
}

/** Read-only proof lines of `provider` for its installed version. Never throws. */
export function harnessProofDiagnostics(provider: string, installedVersion: string | null): HarnessProofDiagnostic[] {
  const sources = PROOF_SOURCES[provider] ?? [];
  return sources.map((source) => {
    let lastProvenVersion: string | null = null;
    let proven = false;
    try {
      lastProvenVersion = newest(source.recorded());
      proven = installedVersion !== null && source.proven(installedVersion);
    } catch {
      /* an unreadable registry is shown as unverified */
    }
    return { feature: source.feature, installedVersion, lastProvenVersion, proofStatus: proven ? 'proven' : 'unverified' };
  });
}
