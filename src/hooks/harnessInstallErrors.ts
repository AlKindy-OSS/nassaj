import type { HarnessInstallJobErrorCode, HarnessInstallOffers, HarnessInstallRefusalCode } from '../../shared/harness-install.contract';

/** Codes the page can meet that the install contract does not list itself. */
type ClientInstallErrorCode = 'network' | 'HARNESS_ACTION_RATE_LIMITED';

/**
 * Every code with its own sentence under `harnessInstall.error.<code>`. The
 * record is exhaustive: a new contract code does not compile without a line
 * here, and the locale test then asks for its text in both languages.
 */
const SENTENCES: Record<HarnessInstallRefusalCode | HarnessInstallJobErrorCode | ClientInstallErrorCode, true> = {
  UNKNOWN_HARNESS: true,
  HARNESS_NOT_INSTALLABLE: true,
  HARNESS_INSTALL_UNAVAILABLE: true,
  PLATFORM_MODE_UNSUPPORTED: true,
  HARNESS_ALREADY_INSTALLED: true,
  HARNESS_INSTALL_INVALID: true,
  HARNESS_OVERRIDE_SET: true,
  HARNESS_UPDATE_IN_PROGRESS: true,
  HARNESS_INSTALL_SLOT_BUSY: true,
  HARNESS_INSTALL_STUCK: true,
  HARNESS_ACTION_RATE_LIMITED: true,
  network: true,
  install_failed: true,
  install_timeout: true,
  verify_failed: true,
  script_rejected: true,
  insufficient_space: true,
  verifier_unavailable: true,
  node_unsupported: true,
  pin_invalid: true,
  recovery_failed: true,
  application_closing: true,
  installer_still_running: true,
  download_failed: true,
  digest_mismatch: true,
  signature_rejected: true,
  file_held: true,
  version_too_old: true,
  program_blocked: true,
  processor_unsupported: true,
};

export const HARNESS_INSTALL_ERROR_CODES = Object.keys(SENTENCES);

/** The server's sentence adds a fact the page cannot know: the host and port of the proxy. */
const SERVER_WORDED: ReadonlySet<string> = new Set(['download_failed']);

/** On Windows only the server names the cause (PowerShell, not gpgv) or the fact (1.5 GB, AVX2) of these codes. */
const SERVER_WORDED_ON_WINDOWS: ReadonlySet<string> = new Set([
  'verifier_unavailable', 'script_rejected', 'verify_failed', 'insufficient_space', 'processor_unsupported',
]);

type InstallError = { errorCode?: string; errorMessage?: string; errorMessageAr?: string };

/** A generic server text only repeats the code: "Harness install failed (install_failed)." */
const readable = (text: string | undefined, code: string) => (text && !text.includes(code) ? text : undefined);

/** Picks the one sentence for a failed install in the reader's language. */
export function harnessInstallErrorText(
  error: InstallError,
  isArabic: boolean,
  t: (key: string) => string,
  system?: HarnessInstallOffers['system'],
): string {
  const code = error.errorCode ?? 'install_failed';
  const known = Object.prototype.hasOwnProperty.call(SENTENCES, code);
  const fromServer = readable(isArabic ? error.errorMessageAr : error.errorMessage, code);
  const isServerWorded = SERVER_WORDED.has(code) || (system === 'windows' && SERVER_WORDED_ON_WINDOWS.has(code));
  if (fromServer && (!known || isServerWorded)) return fromServer;
  return t(`harnessInstall.error.${known ? code : 'generic'}`);
}
