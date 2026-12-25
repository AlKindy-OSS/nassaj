/**
 * Harness CLI install contract (T-2062) — the ONE source of the install
 * command shown in Settings → Agents → Account and of the owner-only
 * `POST /api/providers/:id/install` wire shape. The server's install-sources
 * table is checked against these display commands by a parity test, so the
 * text the operator reads is the same source the server fetches.
 */

/** Harnesses the server can install for the owner. */
export type InstallableHarnessId = 'codex' | 'opencode' | 'antigravity' | 'claude' | 'dsh';

/** Display copy of one installable harness. */
export interface HarnessInstallInfo {
  /** Banner title when the CLI is missing. */
  label: string;
  /** The vendor's official command, shown verbatim for manual install. */
  command: string;
  /** Where the official installer puts the CLI. */
  note: string;
}

/** Frozen display table (UI and server share it). */
export const HARNESS_INSTALL_INFO: Readonly<Record<InstallableHarnessId, HarnessInstallInfo>> = Object.freeze({
  codex: Object.freeze({
    label: 'Codex CLI is not installed',
    command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    note: 'Official standalone installer → ~/.local/bin/codex. An npm -g copy is not detected.',
  }),
  opencode: Object.freeze({
    label: 'OpenCode CLI is not installed',
    command: 'curl -fsSL https://opencode.ai/install | bash',
    note: 'Official installer → ~/.opencode/bin/opencode. An npm -g copy is not detected.',
  }),
  // ADR-215 stage A. Measured 2026-10-20: the vendor's `agy install` appends a
  // PATH line to an existing ~/.bashrc and ~/.profile (official footprint).
  antigravity: Object.freeze({
    label: 'Antigravity CLI (agy) is not installed',
    command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    note: 'Official installer → ~/.local/bin/agy; it downloads from a Cloud Run manifest host and '
      + 'storage.googleapis.com, and adds a PATH line to ~/.bashrc and ~/.profile.',
  }),
  // ADR-215 stage B. Nassaj takes the same release path as this command
  // (latest → manifest → binary → `claude install <v>`) and also checks the
  // vendor's GPG signature on the manifest.
  claude: Object.freeze({
    label: 'Claude Code CLI is not installed',
    command: 'curl -fsSL https://claude.ai/install.sh | bash',
    note: 'Official native installer → ~/.local/bin/claude → ~/.local/share/claude/versions/<v>; '
      + 'Nassaj verifies the vendor-signed manifest first.',
  }),
  // T-2086 S4 (ADR-224). Nassaj installs the reviewed pin with `npm ci` of a
  // committed lockfile and checks the full tree against its sha256 manifest.
  dsh: Object.freeze({
    label: 'DeepSeek Harness (dsh) is not installed',
    command: 'npm install -g @deepseek-ai/dsh@0.2.2-rc.1',
    note: 'Nassaj installs the reviewed 0.2.2-rc.1 lockfile with npm ci → ~/.local/share/dsh/versions/<v>, '
      + 'linked at ~/.local/bin/dsh, and verifies every file. Needs node >= 24.9 and 3 GB free. '
      + 'A manual npm -g copy is not accepted for launches.',
  }),
});

/** True when `id` is a harness the install endpoint accepts. */
export function isInstallableHarness(id: string): id is InstallableHarnessId {
  return Object.prototype.hasOwnProperty.call(HARNESS_INSTALL_INFO, id);
}

/** Why a harness has no Install button on this computer (ADR-276 D10). */
export type HarnessUnavailableReason =
  | 'not_ready_on_windows'
  | 'not_supported_on_macos'
  | 'no_build_for_processor';

/** What this computer can do for a missing harness. Who may press it is decided elsewhere. */
export type HarnessInstallOffer =
  | {
    readonly state: 'button';
    /** The vendor's own command for this system, for a manual install. */
    readonly command: string;
    /** Fallback text; the page translates by harness and `system`. */
    readonly note: string;
    /** Shown after success, for a terminal outside Nassaj; null where none is needed. */
    readonly pathCommand: string | null;
  }
  | {
    readonly state: 'unavailable';
    readonly reason: HarnessUnavailableReason;
    /** The vendor's manual command, only where it works although Nassaj has no button. */
    readonly command?: string;
  };

/** How an installed harness is updated on this computer. */
export type HarnessUpdateOffer =
  | { readonly state: 'button' }
  | { readonly state: 'terminal'; readonly command: string }
  | { readonly state: 'unavailable' };

/** 200 body of GET /api/providers/install-offers (any signed-in member, `no-store`). */
export interface HarnessInstallOffers {
  readonly system: 'linux' | 'windows' | 'macos';
  readonly harnesses: Readonly<Record<InstallableHarnessId,
    { readonly install: HarnessInstallOffer; readonly update: HarnessUpdateOffer }>>;
}

/** POST /:id/install 202 body (the job is then polled at /update-jobs/:jobId). */
export interface HarnessInstallStarted {
  jobId: string;
  provider: InstallableHarnessId;
  status: 'running';
}

/** Refusal codes of POST /:id/install (body `{ code, message, activeJobId? }`). */
export type HarnessInstallRefusalCode =
  | 'UNKNOWN_HARNESS'
  | 'HARNESS_NOT_INSTALLABLE'
  /** ADR-276 D10: the offer of this computer is `unavailable`. */
  | 'HARNESS_INSTALL_UNAVAILABLE'
  | 'PLATFORM_MODE_UNSUPPORTED'
  | 'HARNESS_ALREADY_INSTALLED'
  | 'HARNESS_INSTALL_INVALID'
  | 'HARNESS_OVERRIDE_SET'
  | 'HARNESS_UPDATE_IN_PROGRESS'
  /** ADR-215 §3.6: one install at a time across all harnesses. */
  | 'HARNESS_INSTALL_SLOT_BUSY'
  /** An earlier installer could not be ended: every install waits until Nassaj is started again. */
  | 'HARNESS_INSTALL_STUCK';

/** Failure codes an install job can end with (`job.error.code`). */
export type HarnessInstallJobErrorCode =
  | 'install_failed'
  | 'install_timeout'
  | 'verify_failed'
  | 'script_rejected'
  /** ADR-215 ش4: free space in HOME is below the descriptor's minimum. */
  | 'insufficient_space'
  /** ADR-215 ش3: gpgv is missing, so the claude manifest cannot be verified. */
  | 'verifier_unavailable'
  /** T-2086 S4: the server's node is older than the harness's floor (dsh: 24.9.0). */
  | 'node_unsupported'
  /** T-2086 S4: the reviewed pin files are missing, inconsistent or for another platform. */
  | 'pin_invalid'
  /** T-2086 S4: the new version failed its check and the previous one could not be proven back. */
  | 'recovery_failed'
  // ADR-276 D10. The server sends these with a ready sentence in both languages.
  /** The application was closing when the job began; nothing was downloaded. */
  | 'application_closing'
  /** The installer could not be stopped, now or by an earlier run. */
  | 'installer_still_running'
  /** The same code as the refusal: the program was installed by hand while the job downloaded; it was not touched. */
  | 'HARNESS_ALREADY_INSTALLED'
  /** Windows: the vendor could not be reached or the download was cut. */
  | 'download_failed'
  /** Windows: the downloaded file is not the one the vendor published. */
  | 'digest_mismatch'
  /** Windows: the file is unsigned, or signed by someone else. */
  | 'signature_rejected'
  /** Windows: another program (often an antivirus) kept holding a file. */
  | 'file_held'
  /** Windows: the vendor's version is below the floor Nassaj can run safely. */
  | 'version_too_old'
  /** Windows: a policy or antivirus did not let the program start. */
  | 'program_blocked'
  /** The processor lacks an instruction set the vendor's build needs (AVX2). */
  | 'processor_unsupported';
