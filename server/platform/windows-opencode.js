/**
 * What OpenCode needs on Windows and nowhere else (T-2255, ADR-276 W4).
 */
import path from 'node:path';

const systemRoot = () => process.env.SystemRoot || 'C:\\Windows';

/**
 * The shell of OpenCode's shell tool. OpenCode would take pwsh, PowerShell, Git Bash or cmd, whichever it finds,
 * and calls the tool the same in each case. The permission engine has to know what it reads, so it is always this one.
 */
export const windowsPowerShell = () => path.win32.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
