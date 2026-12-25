/**
 * Loaded into the staged server by the test of the install button alone (ADR-276 D10, B6 to B8, B14), with
 * `node --import <this file>?control=<file>`. The shipped server knows nothing of it.
 *
 * The control file is read again at each use, so the test changes it while the server runs:
 *   environment  only at the start: variables that the launcher would not pass on
 *   vendor       address of the stand-in for both download servers
 *   freeBytes    free space that every disk reports
 *   held         {file, program, ms}: just before a file is renamed or linked to a path that ends with `file`, the real `program`
 *                opens it for `ms` milliseconds, as an antivirus does; what follows is the answer of Windows
 *   installer    program put in the place of the downloaded Claude Code just before its `install` starts
 *   hurry        time limits of 4 to 15 minutes end after this many milliseconds
 *   failTaskkill every taskkill fails
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

export const VENDOR_HOSTS = ['downloads.claude.ai', 'registry.npmjs.org'];
const MINUTE_MS = 60_000;

/** Puts every fault behind `control()`, which returns the settings of this moment. */
export function installFaults(control) {
  const { fetch, setTimeout } = globalThis;
  globalThis.fetch = (input, options) => {
    const { vendor } = control();
    const url = new URL(input?.url ?? input);
    return vendor && VENDOR_HOSTS.includes(url.hostname) ? fetch(`${vendor}/${url.hostname}${url.pathname}`, options) : fetch(input, options);
  };
  globalThis.setTimeout = Object.assign((work, ms, ...rest) => {
    const { hurry } = control();
    return setTimeout(work, hurry && ms >= 4 * MINUTE_MS && ms <= 15 * MINUTE_MS ? hurry : ms, ...rest);
  }, setTimeout);
  reportFreeSpace(control);
  holdFiles(control);
  replaceProcesses(control);
  syncBuiltinESMExports();
}

function reportFreeSpace(control) {
  const report = (facts) => {
    const { freeBytes } = control();
    if (freeBytes === undefined) return facts;
    const blocks = typeof facts.bavail === 'bigint' ? BigInt(freeBytes) / facts.bsize : Math.floor(freeBytes / facts.bsize);
    return Object.assign(facts, { bavail: blocks, bfree: blocks });
  };
  const { statfsSync, statfs } = fs;
  const { statfs: later } = fs.promises;
  fs.statfsSync = (...args) => report(statfsSync(...args));
  fs.statfs = (...args) => {
    const done = args.pop();
    statfs(...args, (error, facts) => done(error, facts && report(facts)));
  };
  fs.promises.statfs = async (...args) => report(await later(...args));
}

function holdFiles(control) {
  const { spawn } = childProcess;
  const met = new Set();
  const hold = (from, to) => {
    const { held } = control();
    if (held && String(to).endsWith(held.file) && !met.has(from)) {
      met.add(from);
      const mark = `${controlFile}.held`;
      fs.rmSync(mark, { force: true });
      spawn(held.program, [String(from), mark, String(held.ms)], { stdio: 'ignore' }).unref();
      const deadline = Date.now() + MINUTE_MS;
      while (!fs.existsSync(mark)) {
        if (Date.now() > deadline) throw new Error('The program of the test did not hold the file');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  };
  for (const name of ['renameSync', 'linkSync']) {
    const real = fs[name];
    fs[name] = (from, to) => {
      hold(from, to);
      return real(from, to);
    };
  }
}

function replaceProcesses(control) {
  const isTaskkill = (file) => path.win32.basename(String(file)).toLowerCase() === 'taskkill.exe' && control().failTaskkill;
  const failing = [process.execPath, ['-e', 'process.exit(1)']];
  const { spawn, spawnSync, execFile } = childProcess;
  childProcess.spawn = (file, args, options) => {
    if (isTaskkill(file)) return spawn(...failing, options);
    const { installer } = control();
    // After every check of the download, so that only the program itself is another one.
    if (installer && args?.[0] === 'install') fs.copyFileSync(installer, file);
    return spawn(file, args, options);
  };
  childProcess.spawnSync = (file, args, options) => (isTaskkill(file) ? spawnSync(...failing, options) : spawnSync(file, args, options));
  childProcess.execFile = (file, ...rest) => (isTaskkill(file) ? execFile(...failing, ...rest.slice(1)) : execFile(file, ...rest));
}

const controlFile = new URL(import.meta.url).searchParams.get('control');
if (controlFile) {
  const control = () => JSON.parse(fs.readFileSync(controlFile, 'utf8'));
  // <runtime>/dist-server/server/bootstrap.js. A child of the server loads this file too, with another program.
  const program = process.argv[1] ?? '';
  if (/^(bootstrap|index)\.js$/.test(path.basename(program))) {
    const { environment } = control();
    fs.writeFileSync(`${controlFile}.pid`, String(process.pid));
    Object.assign(process.env, environment);
  }
  installFaults(control);
}
