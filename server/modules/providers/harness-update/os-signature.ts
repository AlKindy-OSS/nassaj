/**
 * Proof of origin on Windows (ADR-276 D10 point 3): Windows itself checks the Authenticode signature of a
 * program, and the certificate it found must name the expected company. This replaces `gpgv`, which Windows
 * does not have. Whether the certificate was revoked is not asked.
 */
import { X509Certificate } from 'node:crypto';
import path from 'node:path';

import type { RunCommandOptions } from './run-command.js';
import type { RunResult } from './update-jobs.js';

/** The variable that carries the path, so that no file name ever becomes command text. */
const FILE_VARIABLE = 'NASSAJ_SIGNED_FILE';
/** Three lines: status, kind of signature, the signer's certificate in base64. */
const COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  `$s = Get-AuthenticodeSignature -LiteralPath $env:${FILE_VARIABLE}`,
  '[string]$s.Status',
  '[string]$s.SignatureType',
  'if ($s.SignerCertificate) { [Convert]::ToBase64String($s.SignerCertificate.RawData) }',
].join('; ');
/** An antivirus reads the whole file first. */
const TIMEOUT_MS = 2 * 60 * 1000;

/** `valid`: signed by `publisher`. `rejected`: unsigned, damaged or signed by another. `unavailable`: no answer. */
export type SignatureVerdict = 'valid' | 'rejected' | 'unavailable';

/** True when organisation and name of the certificate are each exactly `publisher`. */
function namesPublisher(certificateBase64: string, publisher: string): boolean {
  try {
    // The parsed fields: a printed subject could hide another field inside one name.
    const { O, CN } = new X509Certificate(Buffer.from(certificateBase64, 'base64')).toLegacyObject().subject as unknown as
      Record<string, unknown>;
    return O === publisher && CN === publisher;
  } catch {
    return false;
  }
}

/** Judges what the command printed. A signature from a Windows catalogue does not count. */
export function judgeSignature(output: string, publisher: string): Exclude<SignatureVerdict, 'unavailable'> {
  const [status, type, ...certificate] = output.split(/\r?\n/u).map((line) => line.trim());
  const isValid = status === 'Valid' && type === 'Authenticode' && namesPublisher(certificate.join(''), publisher);
  return isValid ? 'valid' : 'rejected';
}

/** Asks the PowerShell of Windows, by its full path, who signed `file`. */
export async function readAuthenticode(file: string, publisher: string, { env, runCommand }: {
  env: NodeJS.ProcessEnv;
  runCommand: (cmd: string, args: string[], opts: RunCommandOptions) => Promise<RunResult>;
}): Promise<{ verdict: SignatureVerdict; result: RunResult }> {
  const powershell = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await runCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', COMMAND],
    { env: { ...env, [FILE_VARIABLE]: file }, timeoutMs: TIMEOUT_MS });
  if (result.code !== 0 || result.timedOut) return { verdict: 'unavailable', result };
  return { verdict: judgeSignature(result.stdout, publisher), result };
}
