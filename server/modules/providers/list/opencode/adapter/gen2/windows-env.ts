/**
 * What OpenCode needs on Windows and nowhere else (T-2255, ADR-276 W4).
 */
import path from 'node:path';

const SYSTEM_VARIABLES = new Set(['systemroot', 'windir', 'systemdrive', 'comspec', 'pathext', 'os',
  'processor_architecture', 'number_of_processors']);

/**
 * The environment of a short OpenCode call that must see nothing of the member: the few variables a Windows program
 * needs to start, and `folder` as its home and temp folder.
 */
export function bareWindowsEnv(folder: string): NodeJS.ProcessEnv {
  const system = Object.entries(process.env).filter(([name]) => SYSTEM_VARIABLES.has(name.toLowerCase()));
  const own = Object.fromEntries(['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'].map((name) => [name, folder]));
  const root = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  return { ...Object.fromEntries(system), ...own, PATH: [path.win32.join(root, 'System32'), root, powershell].join(';') };
}
