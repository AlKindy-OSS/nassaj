/**
 * ADR-268 S3: gen-2 stderr. Measured on 2.6.4 (`__fixtures__/opencode-2.6.4/s3`): an L1 deny
 * prints nothing (the tool is withheld from the model), so gen 1's auto-rejected lines do not
 * exist; a refused argv prints `ERROR` and `Unrecognized flag: …` on stderr while the usage text
 * goes to stdout (dropped there, see `nonJsonStdout`).
 */
import {
  type OpenCodeStderrVerdict,
  openCodeArgsRejectedError,
} from '../../opencode-run-permissions.js';

const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/gu;
const ERROR_HEADER = /^\s*ERROR\s*$/u;
const ARGV_REFUSAL = /^\s*Unrecognized flag:/u;

/** Per turn: one error for a refused argv (the rest dropped); the bare `ERROR` header dropped. */
export function createOpenCode2StderrReader(): { read(line: string): OpenCodeStderrVerdict } {
  let refused = false;
  return {
    read(line) {
      if (refused) return { kind: 'drop' };
      const clean = line.replace(ANSI_ESCAPE, '');
      if (ERROR_HEADER.test(clean)) return { kind: 'drop' };
      if (!ARGV_REFUSAL.test(clean)) return { kind: 'plain' };
      refused = true;
      return { kind: 'error', error: openCodeArgsRejectedError() };
    },
  };
}
