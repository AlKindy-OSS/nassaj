/**
 * The terminal launch of the Windows desktop edition (ADR-276, B-2119), shared by the terminals tab
 * and the project shell. The managed Claude launcher is a shell script behind a Unix socket that
 * identifies its caller through /proc; Windows has none of these, so no terminal installs it there.
 * Accepted limit: `claude` typed by hand does not pass Nassaj's launch admission.
 */
import path from 'node:path';

import { resolveHarnessBinary } from '@/shared/harness-binaries.js';

export type WindowsTerminalLaunch = Readonly<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }>;

/** True where terminals start PowerShell instead of bash behind the managed launcher. */
export const usesWindowsTerminal = (): boolean => process.platform === 'win32';

/**
 * Put the installed `claude.exe` first on PATH: an npm install also ships `claude.ps1`, which
 * PowerShell prefers and its default policy blocks. Unchanged until Claude Code is installed.
 */
function withInstalledClaude(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const claude = resolveHarnessBinary('claude');
  if (!path.win32.isAbsolute(claude) || path.win32.basename(claude).toLowerCase() !== 'claude.exe') return env;
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'Path';
  return { ...env, [key]: [path.win32.dirname(claude), env[key]].filter(Boolean).join(path.win32.delimiter) };
}

/** PowerShell by its system path; `command` stays one argument and is never joined into a line here. */
export function windowsTerminalLaunch(env: NodeJS.ProcessEnv, command: string | null): WindowsTerminalLaunch {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return {
    cmd: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoLogo', '-NoProfile', ...(command === null ? [] : ['-Command', command])],
    env: withInstalledClaude(env),
  };
}
