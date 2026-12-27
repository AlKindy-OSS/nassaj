/** Start, watch and end Nassaj.exe on a disposable Windows computer. */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { printable } from '../../windows-diagnostics.mjs';

const run = promisify(execFile);
/** The one Node setting that must reach the launcher. */
export const EXTRA_CERTIFICATES = 'C:\\not-there.pem';
export const DEBUG_PORT = 9333; // As in TestBuild.cs.
/** A port that only a WEBVIEW2_ variable of the computer asks for; the program must not open it. */
export const FOREIGN_PORT = 9444;
const LOCAL = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), 'Nassaj');
export const LOG = path.join(LOCAL, 'window.log');
export const PROFILE = path.join(LOCAL, 'webview');

// The warning about raised rights would stand over every test that runs as administrator; the tests about it ask for the real rights with ''.
process.env.NASSAJ_TEST_RAISED ??= '0';

export const powershell = async (script, env = {}) => {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`],
    { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
};

/**
 * What Windows says of the rights of this process, which Nassaj started from here gets too: 1 ordinary or account control off,
 * 2 raised, 3 ordinary rights of an administrator (TOKEN_ELEVATION_TYPE).
 */
export const elevationType = async () => Number(await powershell(`Add-Type -Namespace Test -Name Token -MemberDefinition '[DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);'
  $value = 0; $needed = 0
  if (-not [Test.Token]::GetTokenInformation([Security.Principal.WindowsIdentity]::GetCurrent().Token, 18, [ref]$value, 4, [ref]$needed)) { throw 'the rights are unknown' }
  $value`));

/** Poll `look` until it returns something; `what` names it in the error. */
export async function until(what, look, timeoutMs = 60_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(100)) {
    const found = await look();
    if (found) return found;
  }
  throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
}

/** The notes of the program with this process id that began at `since` (ms) or later: Windows gives the id of an ended program to a new one. */
export const notesOfStart = (notes, { pid, since }) => notes.filter((note) => note.pid === pid && Date.parse(note.at) >= since);

/** Every process of Nassaj by its program folder and its browser profile: `{pid, since, name, command}`. */
export async function ours(folder) {
  const text = await powershell('Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, CreationDate | ConvertTo-Json -Compress');
  const marks = [folder.toLowerCase(), PROFILE.toLowerCase()];
  return JSON.parse(text).map((entry) => ({ pid: entry.ProcessId, since: Number(/\d+/.exec(entry.CreationDate)?.[0]), parent: entry.ParentProcessId, name: entry.Name, command: entry.CommandLine ?? '' }))
    .filter(({ name, command }) => /^(Nassaj|node|msedgewebview2)\.exe$/i.test(name) && marks.some((mark) => command.toLowerCase().includes(mark)));
}

export const kinds = (list) => ({
  window: list.filter(({ name }) => /^Nassaj/i.test(name)),
  launcher: list.filter(({ command }) => /launcher[\\/]main\.cjs/.test(command)),
  browser: list.filter(({ name, command }) => /webview2/i.test(name) && !command.includes('--type=')),
  renderer: list.filter(({ command }) => command.includes('--type=renderer')),
});

export const kill = (pid) => run('taskkill.exe', ['/PID', String(pid), '/F']);

/** End every process at once, as a power cut does. */
export async function cut(folder) {
  for (const { pid } of await ours(folder)) await kill(pid).catch(() => {}); // Ended with its parent.
  await until('all processes gone', async () => (await ours(folder)).length === 0, 20_000);
}

/** End a program and all that it started. `taskkill` also complains when one of them ends by itself meanwhile, so only the end counts. */
export async function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return; // Its process id may belong to another program by now.
  await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']).catch(() => {});
  await until(`the end of process ${child.pid}`, () => child.exitCode !== null || child.signalCode !== null, 20_000);
}

/** The pages of the window through its debugging port, which opens a moment after the first page can be there. */
export async function connect() {
  const { chromium } = await import('playwright');
  // Without the defaults of Playwright, which would redirect downloads and pretend that the window has the focus.
  return until('the debugging port', () => chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`, { noDefaults: true }).catch((error) => {
    if (error.message.includes('ECONNREFUSED')) return null;
    throw error;
  }), 30_000);
}

/** One Nassaj.exe. What it did is in the log of the window, under its process id. */
export class Program {
  constructor(folder, launchers, env = {}) {
    this.since = Date.now();
    this.child = spawn(path.join(folder, 'Nassaj.exe'), [], { stdio: 'ignore', env: { ...process.env, NASSAJ_STAND_IN_PORT: String(launchers.port),
      // Settings of the computer that the program must keep away from Node and WebView2.
      NODE_OPTIONS: '--require=C:/not-there.js', NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_EXTRA_CA_CERTS: EXTRA_CERTIFICATES, OPENSSL_CONF: 'C:\\not-there.cnf',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${FOREIGN_PORT}`, ...env } });
    this.pid = this.child.pid;
    this.ended = new Promise((resolve) => { this.child.once('exit', (code) => resolve(code)); });
    this.over = false;
    void this.ended.then(() => { this.over = true; });
  }

  notes(what) {
    if (!fs.existsSync(LOG)) return [];
    const all = notesOfStart(fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)), this);
    return what ? all.filter((note) => note.what === what) : all;
  }

  /** The `count`th note of this kind whose detail fits. */
  note(what, { count = 1, timeoutMs = 30_000, match = () => true } = {}) {
    return until(`note ${what}`, () => this.notes(what).filter(({ detail }) => match(detail))[count - 1], timeoutMs);
  }

  /** The page of this address, through the debugging port, once it was shown for the `count`th time. */
  async page(origin, { count = 1 } = {}) {
    await this.note('navigated', { count, timeoutMs: 90_000, match: (detail) => detail === origin });
    const browser = await connect();
    return until(`the page of ${origin}`, () => browser.contexts().flatMap((context) => context.pages()).find((page) => page.url().startsWith(origin)));
  }
}

/** Run each check even after a failure, and list all results at the end. */
export function createResults(secrets) {
  const results = [];
  const record = (name, state, detail) => {
    results.push({ name, state, detail });
    console.log(`WINDOW ${name} ${state.toUpperCase()} ${printable(String(detail ?? ''), secrets)}`);
  };
  return {
    unproven: (name, why) => record(name, 'unproven', why),
    /** `work` returns the evidence. */
    async check(name, work, describe) {
      try {
        record(name, 'pass', await work());
      } catch (error) {
        record(name, 'fail', error.stack ?? error);
        console.log(printable(await describe(), secrets));
      }
    },
    finish() {
      if (!results.length) throw new Error('No check ran');
      const lines = results.map(({ name, state, detail }) => `| ${name} | ${state} | ${printable(String(detail ?? ''), secrets).split('\n')[0].slice(0, 300).replaceAll('|', '/')} |`);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| Check | Result | Evidence |\n|---|---|---|\n${lines.join('\n')}\n`);
      const failed = results.filter(({ state }) => state === 'fail').map(({ name }) => name);
      if (failed.length) throw new Error(`Failed: ${failed.join(', ')}`);
    },
  };
}
