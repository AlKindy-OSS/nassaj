'use strict';

/** The launcher that Nassaj.exe starts with the bundled Node (ADR-276 D1): real places and programs, the rest is in application.cjs. */
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const { runApplication } = require('./application.cjs');
const { agreeToComponents, installComponents, isComponentAgreed, missingComponents } = require('./component.cjs');
const { packagedRuntime } = require('./host.cjs');
const { APP_ID, UPDATE_ADDRESS, dataPlaces } = require('./product.cjs');
const { readSettings } = require('./settings.cjs');
const { startDetached } = require('./updater.cjs');

const resources = path.dirname(__dirname);
const folders = { home: os.homedir(), roaming: process.env.APPDATA, local: process.env.LOCALAPPDATA };

/** The Claude component of this copy; its agreement and archive outlive the installation folder (ADR-276 D8). */
function componentActions() {
  const runtime = path.join(resources, 'runtime');
  const kept = path.join(dataPlaces(folders).application, 'component');
  return {
    componentMissing: () => missingComponents(runtime).length > 0,
    componentAgreed: () => isComponentAgreed(runtime, kept),
    agreeToComponent: () => agreeToComponents(runtime, kept),
    installComponent: (options) => installComponents(runtime, { fetch, kept, ...options }),
    describe: () => missingComponents(runtime).map(({ name, version, tarballUrl }) => ({ package: `${name} ${version}`, from: new URL(tarballUrl).host })),
  };
}

/** Start a program of Windows by its full path, with `line` exactly as its command line. */
function startWindowsProgram(place, line) {
  const child = spawn(path.join(process.env.SystemRoot, ...place), [line], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  child.once('error', (error) => console.error('[MAIN]', place.at(-1), error.message));
  child.unref();
}

// Standard output belongs to the messages; everything else goes to the log of the window.
console.log = console.info = console.debug = console.error;

runApplication({
  input: process.stdin, output: process.stdout, exit: () => process.exit(0),
  resources, folders, settings: readSettings(resources), component: componentActions(),
  pipe: `\\\\.\\pipe\\${APP_ID}.launcher.${process.env.USERNAME}`,
  runtime: () => packagedRuntime(resources),
  startInstaller: (file, { reopen }) => startDetached(file, ['--updated', ...(reopen ? ['--force-run'] : [])]),
  showFile: (file) => startWindowsProgram(['explorer.exe'], `/select,"${file}"`),
  openDownloads: (tag) => startWindowsProgram(['System32', 'rundll32.exe'], `url.dll,FileProtocolHandler ${UPDATE_ADDRESS}/releases/tag/${tag}`),
});
