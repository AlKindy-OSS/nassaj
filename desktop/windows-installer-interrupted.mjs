/** Acceptance A3 and A3b (ADR-276 D8): an installation that fails or is cut off leaves a working Nassaj. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { killTree } from './window/test/session.mjs';
import { EXIT_CODES, assertUnchanged, exitCode, fingerprint } from './windows-installer-running.mjs';
import { closeLikeUser } from './windows-program.mjs';

const run = promisify(execFile);
const INSTALL_TIMEOUT_MS = 600_000;
const RECOVERY_ENTRY = "'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce' -Name '!NassajFinishInstall'";

const powershell = (script, env = {}, options = {}) => run('powershell.exe', ['-NoProfile', '-Command', script],
  { ...options, env: { ...process.env, ...env } });

/** Split a command line of the registry into its quoted program and its options. */
export function splitCommand(command) {
  const [, file, options] = /^"([^"]+)" (.+)$/.exec(command);
  return { file, args: options.split(' ') };
}

export const planRecovery = (command) => powershell(`New-ItemProperty -Path ${RECOVERY_ENTRY} -Value $env:NASSAJ_COMMAND -Force`,
  { NASSAJ_COMMAND: command });

/** Hold one file of the installed version open, as an antivirus program may, while `work` runs. */
async function whileHeld(file, work) {
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    "$file = [IO.File]::Open($env:NASSAJ_HELD, 'Open', 'Read', 'None'); 'held'; [void][Console]::In.ReadLine(); $file.Close()"],
  { env: { ...process.env, NASSAJ_HELD: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.once('data', resolve);
      holder.once('exit', () => reject(new Error('Could not hold ' + file)));
    });
    return await work();
  } finally {
    holder.kill();
    await new Promise((resolve) => { if (holder.exitCode === null && holder.signalCode === null) holder.once('exit', resolve); else resolve(); });
  }
}

/** A3b: the old version cannot be moved, so it stays complete and nothing waits for the next sign-in. */
export async function assertFailedUpdateKeepsOld({ installer, folder, inspect }) {
  const before = fingerprint(folder);
  const code = await whileHeld(path.join(folder, 'resources', 'nassaj.ico'),
    () => exitCode(spawn(installer, ['/S', '--updated'], { stdio: 'ignore', timeout: INSTALL_TIMEOUT_MS })));
  assert.equal(code, EXIT_CODES.oldVersionKept);
  assertUnchanged(before, fingerprint(folder));
  assert.equal((await inspect()).recovery, null, 'A failed update left its recovery behind');
}

/** Resolves once Nassaj has been opened and closed again. */
export const openedAndEnded = () => powershell('while (-not (Get-Process Nassaj -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 200 }; '
  + 'Get-Process Nassaj | Wait-Process', {}, { timeout: INSTALL_TIMEOUT_MS }).then(() => true, () => false);

/** A3: end the installer after the old files left, then run what Windows runs at the next sign-in. */
export async function assertInterruptedUpdateFinishes({ installer, folder, title, inspect }) {
  const program = path.join(folder, 'Nassaj.exe');
  const child = spawn(installer, ['/S', '--updated'], { stdio: 'ignore' });
  const cut = exitCode(child);
  for (const deadline = Date.now() + INSTALL_TIMEOUT_MS; fs.existsSync(program) && child.exitCode === null && Date.now() < deadline;) await delay(50);
  const code = child.exitCode;
  await killTree(child);
  await cut;
  assert.ok(!fs.existsSync(program), `The old version never left, so nothing was interrupted; the installer ended with ${code}`);
  const { recovery } = await inspect();
  assert.equal(recovery?.toLowerCase(), `"${installer}" --updated --force-run`.toLowerCase());
  const ended = openedAndEnded();
  const { file, args } = splitCommand(recovery);
  assert.equal(await exitCode(spawn(file, args, { stdio: 'ignore', timeout: INSTALL_TIMEOUT_MS })), 0);
  await closeLikeUser(title, ended);
}
