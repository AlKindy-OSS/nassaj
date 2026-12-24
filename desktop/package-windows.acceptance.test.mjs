/**
 * T-2255 S4: the staged Windows folder, checked file by file, then its server started on Linux with
 * this host's native modules in place of the Windows ones.
 *
 *   NASSAJ_WINDOWS_STAGE=desktop/release/user/win-unpacked node --import tsx --test <this file>
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';

import { loadExclusionPolicy } from '../scripts/lib/release-generation/production-closure.mjs';
import { isPublicExportPath } from '../scripts/operator-gate/export-allow-paths.mjs';
import {
  createProfile, freePort, launcherEnvironment, linkHostPackages, sandboxUnavailable, startPackagedServer, waitForHealth,
} from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

import { missingComponents } from './component.cjs';
import { allowFile, assertWindowsBinary, sourceNotice } from './package-windows.mjs';
import { assertClientLoads, stagedExecutable } from './windows-smoke.mjs';

const stage = process.env.NASSAJ_WINDOWS_STAGE && path.resolve(process.env.NASSAJ_WINDOWS_STAGE);
const skip = stage ? false : 'set NASSAJ_WINDOWS_STAGE to a staged win-unpacked folder';
const runtime = stage && path.join(stage, 'resources', 'runtime');
const ON = '1'.charCodeAt(0);

test('the folder holds the application, its own Node and nothing private', { skip }, async () => {
  await stagedExecutable(stage);
  const native = [];
  for (const entry of fs.readdirSync(stage, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    assert.ok(allowFile(entry.name, entry.isSymbolicLink()), file);
    if (entry.name.endsWith('.node') || entry.name.endsWith('.exe')) {
      if (entry.name.endsWith('.node') || path.dirname(file) === runtime || path.dirname(file) === stage) {
        assertWindowsBinary(file, fs.readFileSync(file));
      }
      native.push(entry.name);
    }
  }
  for (const name of ['better_sqlite3.node', 'conpty.node', 'node.exe', 'Nassaj.exe']) assert.ok(native.includes(name), name);
  for (const file of ['LICENSE', 'NOTICE', 'SOURCE.txt', 'LICENSE.node.txt', 'dist/nassaj-logo-on-dark.svg',
    'node_modules/@fontsource/ibm-plex-sans-arabic/files']) assert.ok(fs.existsSync(path.join(runtime, file)), file);
});

test('no package whose licence forbids it is shipped, and the launcher knows what to fetch', { skip }, () => {
  const policy = loadExclusionPolicy(JSON.parse(fs.readFileSync(path.join(runtime, 'scripts/release-excluded-packages.json'), 'utf8')));
  for (const name of policy.names) assert.ok(!fs.existsSync(path.join(runtime, 'node_modules', name)), name);
  const shipped = Object.keys(JSON.parse(fs.readFileSync(path.join(runtime, 'package-lock.json'), 'utf8')).packages)
    .filter((entry) => policy.isExcluded(entry.split('node_modules/').at(-1)) && fs.existsSync(path.join(runtime, entry)));
  assert.deepEqual(shipped, []);
  const [sdk, ...others] = missingComponents(runtime);
  assert.deepEqual(others, []);
  assert.equal(sdk.name, '@anthropic-ai/claude-agent-sdk');
  assert.equal(new URL(sdk.tarballUrl).origin, 'https://registry.npmjs.org');
  assert.match(sdk.integrity, /^sha512-/);
});

test('only public files are staged, with the address of their source', { skip }, async (t) => {
  const { version } = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
  const { commit } = JSON.parse(fs.readFileSync(path.join(runtime, 'dist-server/BUILD_PROVENANCE.json'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(runtime, 'SOURCE.txt'), 'utf8'), sourceNotice({ version, commit }));
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-own-files-'));
  t.after(() => fs.rmSync(own, { recursive: true, force: true }));
  for (const folder of ['server', 'shared', 'scripts', 'public']) {
    for (const entry of fs.readdirSync(path.join(runtime, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.relative(runtime, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/');
      assert.ok(isPublicExportPath(file), file);
      fs.cpSync(path.join(runtime, file), path.join(own, file));
    }
  }
  // The gate itself is private, so a public checkout stages without it.
  const gate = await import('../scripts/operator-gate/leak-rules.mjs').catch(() => null);
  if (!gate) return t.diagnostic('leak gate not in this checkout');
  assert.deepEqual(gate.scanTree(own), []);
});

test('Electron cannot act as Node and a user build cannot be inspected', { skip }, async () => {
  const fuses = await getCurrentFuseWire(path.join(stage, 'Nassaj.exe'));
  assert.notEqual(fuses[FuseV1Options.RunAsNode], ON);
  assert.notEqual(fuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable], ON);
  assert.equal(fuses[FuseV1Options.EnableNodeCliInspectArguments] === ON, stage.includes(`${path.sep}test${path.sep}`));
});

test('the staged server starts as the desktop profile and serves every file its page needs', { skip: skip || sandboxUnavailable() || false }, async (t) => {
  const scratch = fs.mkdtempSync('/var/tmp/nassaj-desktop-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const app = path.join(scratch, 'app');
  fs.cpSync(runtime, app, { recursive: true, filter: (file) => file !== path.join(runtime, 'node_modules') });
  linkHostPackages(app);
  const profile = createProfile(scratch);
  const server = startPackagedServer({ scratch, app }, launcherEnvironment(profile, await freePort()));
  t.after(() => server.kill());
  const health = await waitForHealth(server);
  assert.equal(health.updateMode, 'desktop');
  assert.ok('desktopIdentitySha256' in health, 'the build constant must select the desktop profile');
  await assertClientLoads(`http://127.0.0.1:${server.port}`);
});
