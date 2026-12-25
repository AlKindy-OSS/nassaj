/**
 * The compiled window (window/build.ps1, on Windows) goes into a staged folder here, and nowhere else.
 *
 *   npm run window:win -- <staged folder> <folder of the compiled window> [--user-build]
 *
 * --user-build first turns the staged test folder into the one of the user build, so that both builds of a release hold
 * the same tested files: they differ only in `desktop.json` and in the window (ADR-276 D8).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { readSettings, writeSettings } from './settings.cjs';

/** Exactly what build.ps1 delivers; the licence of the WebView2 SDK must lie beside its files (ADR-276 R2). */
export const WINDOW_FILES = ['Nassaj.exe', 'Nassaj.exe.config', 'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'LICENSE.webview2.txt'];
/** Only a program compiled with -TestBuild contains this text (window/TestBuild.cs); .NET stores texts as UTF-16. */
const DEBUGGING_SWITCH = Buffer.from('--remote-debugging-port', 'utf16le');

/** Refuse a window that is incomplete or of the other kind of build than `testBuild` (A14). */
export function assertWindow(folder, testBuild) {
  const missing = WINDOW_FILES.filter((name) => !fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.size);
  if (missing.length) throw new Error(`The window lacks ${missing.join(', ')}`);
  const opensPort = fs.readFileSync(path.join(folder, 'Nassaj.exe')).includes(DEBUGGING_SWITCH);
  if (opensPort === testBuild) return;
  throw new Error(testBuild ? 'A test build needs the window with the debugging port' : 'The window of a user build must not open the debugging port');
}

/** Put the window beside the `resources` of a staged folder. */
export function addWindow(stage, window) {
  const { testBuild } = readSettings(path.join(stage, 'resources'));
  assertWindow(window, testBuild);
  const strange = fs.readdirSync(window).filter((name) => !WINDOW_FILES.includes(name));
  if (strange.length) throw new Error(`The folder of the window holds other files: ${strange.join(', ')}`);
  for (const name of WINDOW_FILES) fs.copyFileSync(path.join(window, name), path.join(stage, name));
}

/** The staged folder of a test build becomes a user build: the real feed, and no word of a test. Its window must follow. */
export function makeUserBuild(stage) {
  const resources = path.join(stage, 'resources');
  writeSettings(resources, { version: readSettings(resources).fourPartVersion, testBuild: false });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { positionals: [stage, window], values } = parseArgs({ allowPositionals: true, options: { 'user-build': { type: 'boolean' } } });
  if (!stage || !window) throw new Error('Name the staged folder and the folder of the compiled window');
  if (values['user-build']) makeUserBuild(path.resolve(stage));
  addWindow(path.resolve(stage), path.resolve(window));
}
