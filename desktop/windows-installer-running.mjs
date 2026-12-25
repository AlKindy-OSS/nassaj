/** Acceptance A8 (ADR-276 D8): an installer or uninstaller that meets a running Nassaj ends and changes nothing. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

/** The exit codes of installer.nsh. */
export const EXIT_CODES = { cancelled: 1, oldVersionKept: 2, running: 3, notUnpacked: 4 };
/** The installer itself waits 60 seconds for Nassaj before it gives up or asks. */
const ANSWER_TIMEOUT_MS = 180_000;

/** Press Cancel in the question of one program, which alone has both a Retry (4) and a Cancel (2) button. */
const PRESS_CANCEL = `
Add-Type -Namespace Nassaj -Name Dialog -MemberDefinition '
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string type, string title);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr dialog, int id);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr first, IntPtr second);'
$none = [IntPtr]::Zero
while (Get-Process -Id $env:NASSAJ_ASKING -ErrorAction SilentlyContinue) {
  $window = $none
  while (($window = [Nassaj.Dialog]::FindWindowEx($none, $window, '#32770', [NullString]::Value)) -ne $none) {
    $owner = [uint32]0
    [void][Nassaj.Dialog]::GetWindowThreadProcessId($window, [ref]$owner)
    $cancel = [Nassaj.Dialog]::GetDlgItem($window, 2)
    if ($owner -eq $env:NASSAJ_ASKING -and $cancel -ne $none -and [Nassaj.Dialog]::GetDlgItem($window, 4) -ne $none) {
      [void][Nassaj.Dialog]::PostMessage($window, 0x111, [IntPtr]2, $cancel)
      'pressed'
      exit
    }
  }
  Start-Sleep -Milliseconds 500
}`;

export const exitCode = (child) => new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', resolve);
});

/** What Windows noted about programs that crashed or hung since `from` (ms). */
const crashes = async (from) => {
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-WinEvent -ErrorAction SilentlyContinue -FilterHashtable '
    + '@{ LogName = "Application"; Id = 1000, 1001, 1002, 1026; StartTime = [datetime]$env:NASSAJ_FROM } | ForEach-Object { $_.Message }';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', script], { env: { ...process.env, NASSAJ_FROM: new Date(from).toISOString() } });
  return stdout.trim() || 'none';
};

/** Run an installer to its end; anything but success fails with what Windows knows about it. */
export async function runInstaller(installer, options, timeout) {
  const from = Date.now();
  const child = spawn(installer, options, { stdio: 'ignore', timeout });
  const code = await exitCode(child);
  if (code === 0) return;
  throw new Error(`The installer (${options.join(' ')}) ended with ${code ?? child.signalCode} after ${Math.round((Date.now() - from) / 1000)} s; crashes: ${await crashes(from).catch(({ message }) => message)}`);
}

/** Every file of the folder with its size and time. */
export function fingerprint(folder) {
  return new Map(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    const { size, mtimeMs } = fs.statSync(file);
    return [path.relative(folder, file), `${size} ${mtimeMs}`];
  }));
}

export function assertUnchanged(before, after) {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file));
  assert.deepEqual(changed.slice(0, 10), [], `${changed.length} installed files changed`);
}

async function refusedSilently(program, args) {
  const child = spawn(program, args, { stdio: 'ignore', timeout: ANSWER_TIMEOUT_MS });
  assert.equal(await exitCode(child), EXIT_CODES.running, `${path.basename(program)} did not leave a running Nassaj alone`);
}

async function cancelled(installer) {
  const child = spawn(installer, [], { stdio: 'ignore', timeout: ANSWER_TIMEOUT_MS });
  const ended = exitCode(child);
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', PRESS_CANCEL],
    { env: { ...process.env, NASSAJ_ASKING: String(child.pid) } });
  assert.equal(stdout.trim(), 'pressed', 'The installer never asked to close Nassaj');
  assert.equal(await ended, EXIT_CODES.cancelled);
}

/** `stillWorks` must prove that the same application and its server go on. */
export async function assertLeavesRunningAlone({ installer, folder, checks, stillWorks }) {
  const before = fingerprint(folder);
  const attempts = {
    'silent installer': () => refusedSilently(installer, ['/S']),
    'cancelled installer': () => cancelled(installer),
    // `_?=` keeps the uninstaller in its place, so that it returns its own exit code.
    'silent uninstaller': () => refusedSilently(path.join(folder, 'Uninstall Nassaj.exe'), ['/currentuser', '/S', `_?=${folder}`]),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    await checks.check(`${name} while Nassaj runs`, async () => {
      await attempt();
      assertUnchanged(before, fingerprint(folder));
      await stillWorks();
    });
  }
}
