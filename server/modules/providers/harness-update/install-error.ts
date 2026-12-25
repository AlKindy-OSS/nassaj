import type { HarnessInstallJobErrorCode } from '../../../../shared/harness-install.contract.js';

/** Typed failure of one install job, mapped onto the job error codes. */
export class InstallError extends Error {
  constructor(readonly jobCode: HarnessInstallJobErrorCode,
    readonly cause: string, readonly exitCode: number | null = null,
    /** The installer group could not be proven dead after the timeout kill. */
    readonly unquiesced = false) {
    super(cause);
  }
}
