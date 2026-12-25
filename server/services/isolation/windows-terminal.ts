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

/** The folder of an installed `<id>.exe`, or null. */
function programFolder(id: 'claude' | 'opencode'): string | null {
  try {
    const program = resolveHarnessBinary(id);
    const isInstalled = path.win32.isAbsolute(program) && path.win32.basename(program).toLowerCase() === `${id}.exe`;
    return isInstalled ? path.win32.dirname(program) : null;
  } catch {
    return null;
  }
}

/**
 * Put the installed `claude.exe` and `opencode.exe` first on PATH: neither vendor changes PATH, and an npm
 * install also ships `claude.ps1`, which PowerShell prefers and its default policy blocks. Unchanged until
 * one of them is installed.
 */
function withInstalledPrograms(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const folders = [programFolder('claude'), programFolder('opencode')].filter(Boolean);
  if (folders.length === 0) return env;
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'Path';
  return { ...env, [key]: [...folders, env[key]].filter(Boolean).join(path.win32.delimiter) };
}

/** PowerShell by its system path; `command` stays one argument and is never joined into a line here. */
export function windowsTerminalLaunch(env: NodeJS.ProcessEnv, command: string | null): WindowsTerminalLaunch {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return {
    cmd: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    args: ['-NoLogo', '-NoProfile', ...(command === null ? [] : ['-Command', command])],
    env: withInstalledPrograms(env),
  };
}
