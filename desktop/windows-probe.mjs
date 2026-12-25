/**
 * ADR-276 S1 on the staged Windows folder, without its window. Run it with the bundled Node:
 *
 *   <stage>\resources\runtime\node.exe desktop\windows-probe.mjs modules|rare|server <stage>
 *
 * `modules` (S1a) uses each native module and loads every server module, and lists each failure.
 * `rare` uses the parts that no ordinary start touches (windows-rare-paths.mjs), and lists each failure.
 * `server` (S1b) starts the server the way the launcher does, loads every file of its page, prints
 * what it reports as unsupported and checks that a secret file is refused under its other names.
 * Importing server code writes to the user profile, so it runs only with a disposable one.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { installComponents } from './component.cjs';
import { buildEnvironment, logPath, packagedRuntime, startHost } from './host.cjs';
import { printable, readLog } from './windows-diagnostics.mjs';
import { assertSecretNamesRefused } from './windows-name-check.mjs';
import { rarePaths } from './windows-rare-paths.mjs';
import { assertClientLoads } from './windows-smoke.mjs';

/** Entries that start a process when loaded; `server` covers the application itself. */
const ENTRY_POINTS = /(^|\/)(index|application|bootstrap|cli)\.js$/;
const TESTS = /(^|\/)(__tests__|tests?|__fixtures__)\/|\.(test|fixture)\.[cm]?js$/;
const TERMINAL_TIMEOUT_MS = 30_000;

async function echoInTerminal(pty) {
  const shell = process.platform === 'win32'
    ? { file: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), args: ['-NoLogo', '-NoProfile', '-Command', 'Write-Output (40 + 2)'] }
    : { file: '/bin/sh', args: ['-c', 'echo $((40 + 2))'] };
  const terminal = pty.spawn(shell.file, shell.args, { cols: 80, rows: 24 });
  let output = '';
  terminal.onData((data) => { output += data; });
  await Promise.race([
    new Promise((resolve) => { terminal.onExit(resolve); }),
    new Promise((_, reject) => { setTimeout(reject, TERMINAL_TIMEOUT_MS, new Error('the terminal did not end')); }),
  ]);
  if (!output.includes('42')) throw new Error(`unexpected terminal output: ${output}`);
}

/** Use each native module once; loading alone does not prove that it works. */
function nativeChecks(load) {
  return {
    'better-sqlite3': () => { const db = new (load('better-sqlite3'))(':memory:'); db.prepare('SELECT 1').get(); db.close(); },
    bcrypt: () => load('bcrypt').hash('fixture', 4),
    argon2: () => load('argon2').hash('fixture'),
    'node-pty': () => echoInTerminal(load('node-pty')),
  };
}

function serverModules(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/'))
    .filter((file) => !ENTRY_POINTS.test(file) && !TESTS.test(file)).sort();
}

/** Several modules read the database while they load; the launcher always names one. */
function useDisposableData() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj probe '));
  Object.assign(process.env, buildEnvironment(userData, 0, process.env));
}

async function probeModules(runtime) {
  const failures = [];
  const programs = [];
  const { exit } = process;
  const attempt = async (name, work) => {
    // A command-line program ends its process when it is loaded without arguments; that is not a failure.
    process.exit = () => { programs.push(name); throw new Error('program_ended'); };
    try { await work(); } catch (error) { if (!programs.includes(name)) failures.push(`${name}: ${error?.stack ?? error}`); }
  };
  process.on('uncaughtException', (error) => failures.push(`later: ${error?.stack ?? error}`));
  process.on('unhandledRejection', (error) => failures.push(`later: ${error?.stack ?? error}`));
  const native = nativeChecks(createRequire(path.join(runtime, 'package.json')));
  for (const [name, check] of Object.entries(native)) await attempt(name, check);
  useDisposableData();
  const root = path.join(runtime, 'dist-server', 'server');
  const modules = serverModules(root);
  for (const file of modules) await attempt(file, () => import(pathToFileURL(path.join(root, file))));
  console.log(`${Object.keys(native).length} native and ${modules.length} server modules, ${failures.length} failed`);
  console.log(`Command-line programs, not loaded further: ${programs.join(', ')}`);
  for (const failure of failures) console.error(failure);
  exit(failures.length ? 1 : 0);
}

async function probeRarePaths(runtime) {
  useDisposableData();
  const { initializeDatabase } = await import(pathToFileURL(path.join(runtime, 'dist-server/server/modules/database/index.js')));
  await initializeDatabase();
  const failures = [];
  for (const [name, use] of Object.entries(rarePaths(runtime))) {
    try {
      await use();
      console.log(`${name}: works`);
    } catch (error) {
      failures.push(name);
      console.error(`${name}: ${error?.stack ?? error}`);
    }
  }
  process.exit(failures.length ? 1 : 0);
}

async function probeServer(runtime) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj probe '));
  const owner = { username: 'localtest', password: 'example-password-1' };
  let host;
  try {
    host = await startHost({ runtime: packagedRuntime(path.dirname(runtime)), userData, owner });
    const health = await (await fetch(`${host.origin}/health`)).json();
    if (health.updateMode !== 'desktop' || !health.platform?.unsupported?.length) throw new Error('not the Windows desktop profile');
    console.log(health.platform.unsupported.map(({ capability, reason }) => `${capability}: ${reason}`).join('\n'));
    await assertClientLoads(host.origin);
    await assertSecretNamesRefused({ origin: host.origin, owner, userData });
  } catch (error) {
    console.error(printable(readLog(logPath(userData)), [owner.password]));
    throw error;
  } finally {
    await host?.stop();
  }
}

const [what, stage] = process.argv.slice(2);
if (process.env.NASSAJ_DISPOSABLE_PROFILE !== '1') throw new Error('Set NASSAJ_DISPOSABLE_PROFILE=1 on a disposable machine');
const runtime = path.resolve(stage, 'resources', 'runtime');
await installComponents(runtime, { fetch });
await { modules: probeModules, rare: probeRarePaths, server: probeServer }[what](runtime);
