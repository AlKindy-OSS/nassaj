/**
 * Which process a number means on Windows (T-2255, ADR-276 W4): the number with the moment the process started,
 * because Windows soon gives the number of an ended process to another one. Linux reads the same from /proc.
 */
import { execFile } from 'node:child_process';

import { windowsPowerShell } from './windows-opencode.js';

const OPTIONS = { windowsHide: true, timeout: 20_000, shell: false };

/** @returns {Promise<{pid: number, startTime: string}|null|undefined>} null for absent or invalid pid, undefined when lookup failed */
export function readWindowsProcessIdentity(pid) {
    if (!Number.isInteger(pid) || pid <= 4) return Promise.resolve(null);
    const command = `try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc() }
        catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId,*') { 'absent' } else { throw } }`;
    return new Promise((resolve) => {
        execFile(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', command], OPTIONS, (error, stdout) => {
            const startTime = String(stdout ?? '').trim();
            if (!error && startTime === 'absent') return resolve(null);
            resolve(!error && /^[1-9]\d*$/.test(startTime) ? { pid, startTime } : undefined);
        });
    });
}
