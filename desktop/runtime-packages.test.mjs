/** T-2255 S11: which Node packages the Windows runtime gets, on small trees made here. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  importedPackages, keepPackages, missingImports, missingPackages, namedPackages, runtimePackages,
} from './runtime-packages.mjs';

const WINDOWS = { os: 'win32', cpu: 'x64' };
const isExcluded = (name) => name === 'licensed';

/** Write `files` (path to content) below a disposable folder. */
function tree(t, files) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-packages-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), content);
  }
  return folder;
}

const LOCK = {
  packages: {
    '': { dependencies: { app: '1', native: '1', licensed: '1', unused: '1' } },
    'node_modules/app': { dependencies: { shared: '1' }, peerDependencies: { peer: '1', nice: '1' }, peerDependenciesMeta: { nice: { optional: true } } },
    'node_modules/app/node_modules/shared': { version: '2' },
    'node_modules/shared': { version: '1' },
    'node_modules/peer': { version: '1' },
    'node_modules/nice': { version: '1' },
    'node_modules/native': { optionalDependencies: { 'native-win': '1', 'native-linux': '1', gone: '1' } },
    'node_modules/native-win': { os: ['win32'], optional: true },
    'node_modules/native-linux': { os: ['linux'], optional: true },
    'node_modules/licensed': { peerDependencies: { 'licensed-peer': '1' } },
    'node_modules/licensed-peer': { version: '1' },
    'node_modules/unused': { version: '1' },
    'node_modules/tool': { version: '1', dev: true },
  },
};

const PROGRAM = {
  'package.json': '{"type":"module"}',
  'server/index.js': "import app from 'app/part';\nimport fs from 'node:fs';\nimport { x } from './lib/x.js';\nconst image = await import('image').catch(() => null);\nexport { app, fs, x, image };\n",
  'server/lib/x.js': "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const x = [require('native'), import.meta.resolve('licensed')];\n",
  'server/lib/names.js': "export const name = version('named');\n",
  'node_modules/app/package.json': '{"name":"app","exports":{"./part":"./part.js"}}',
  'node_modules/app/part.js': "module.exports = require('shared');\ntry { require('nice'); } catch {}\n",
  'node_modules/shared/package.json': '{"name":"shared"}',
  'node_modules/shared/index.js': 'module.exports = 1;\n',
  'node_modules/native/package.json': '{"name":"native"}',
  'node_modules/native/index.js': 'module.exports = 1;\n',
};

test('every form of import in the compiled server names its package', async (t) => {
  const folder = tree(t, PROGRAM);
  assert.deepEqual([...(await importedPackages(folder, ['server'])).keys()].sort(), ['app', 'image', 'licensed', 'native']);
});

test('a package is followed to what it needs on Windows, required peers included', () => {
  const paths = runtimePackages(LOCK, ['app', 'native', 'licensed'], { isExcluded, platform: WINDOWS });
  assert.deepEqual(paths, ['node_modules/app', 'node_modules/app/node_modules/shared', 'node_modules/licensed-peer',
    'node_modules/native', 'node_modules/native-win', 'node_modules/peer']);
});

test('an import that is no production dependency stops the stager', () => {
  for (const name of ['tool', 'nowhere']) {
    assert.throws(() => runtimePackages(LOCK, [name], { isExcluded, platform: WINDOWS }), new RegExp(name));
  }
});

test('a missing package is reported, a missing optional one is not', async (t) => {
  const folder = tree(t, PROGRAM);
  const check = () => missingImports(folder, ['server'], { allowed: ['image', 'licensed'] });
  assert.deepEqual(await check(), []);
  assert.deepEqual(await missingImports(folder, ['server']), ['image (server/index.js)', 'licensed (server/lib/x.js)']);
  for (const [name, importer] of [['app', 'server/index.js'], ['native', 'server/lib/x.js'], ['shared', 'node_modules/app/part.js']]) {
    fs.renameSync(path.join(folder, 'node_modules', name), path.join(folder, 'away'));
    assert.ok((await check()).some((line) => line.startsWith(name) && line.endsWith(`(${importer})`)), name);
    fs.renameSync(path.join(folder, 'away'), path.join(folder, 'node_modules', name));
  }
});

test('a package found only in a folder above the runtime counts as missing', async (t) => {
  const parent = tree(t, { 'node_modules/shared/package.json': '{"name":"shared"}', 'node_modules/shared/index.js': 'module.exports = 1;\n' });
  const folder = path.join(parent, 'runtime');
  fs.cpSync(tree(t, PROGRAM), folder, { recursive: true });
  fs.rmSync(path.join(folder, 'node_modules/shared'), { recursive: true });
  assert.deepEqual(await missingImports(folder, ['server'], { allowed: ['image', 'licensed'] }), ['shared (node_modules/app/part.js)']);
});

test('an optional package that lies only above the runtime is not needed', async (t) => {
  const parent = tree(t, { 'node_modules/nice/package.json': '{"name":"nice"}', 'node_modules/nice/index.js': 'module.exports = 1;\n' });
  fs.cpSync(tree(t, PROGRAM), path.join(parent, 'runtime'), { recursive: true });
  assert.deepEqual(await missingImports(path.join(parent, 'runtime'), ['server'], { allowed: ['image', 'licensed'] }), []);
});

test('a missing own file is reported as well', async (t) => {
  const folder = tree(t, PROGRAM);
  fs.rmSync(path.join(folder, 'server/lib/x.js'));
  assert.deepEqual(await missingImports(folder, ['server'], { allowed: ['image', 'licensed'] }), ['./lib/x.js (server/index.js)']);
});

test('a package named only in a text is found by its name', (t) => {
  const folder = tree(t, { ...PROGRAM, 'server/list.json': '{"run":"unused"}', 'server/other.js': 'const a = `peer/package.json`; const b = "not unused here";\n' });
  assert.deepEqual([...namedPackages(folder, ['server'], ['named', 'unused', 'peer', 'tool'])],
    [['named', ['server/lib/names.js']], ['unused', ['server/list.json']], ['peer', ['server/other.js']]]);
});

test('only the wanted packages stay, without debug files, types and C sources, but with every licence', (t) => {
  const folder = tree(t, {
    'node_modules/.package-lock.json': '{}', 'node_modules/.bin/app': '',
    'node_modules/app/index.js': '', 'node_modules/app/index.js.map': '', 'node_modules/app/index.d.ts': '', 'node_modules/app/index.d.mts': '',
    'node_modules/app/src/index.js': '', 'node_modules/app/node_modules/shared/index.js': '', 'node_modules/shared/index.js': '',
    'node_modules/@scope/unused/index.js': '',
    'node_modules/better-sqlite3/lib/index.js': '', 'node_modules/better-sqlite3/deps/sqlite3/sqlite3.c': '', 'node_modules/better-sqlite3/src/a.cpp': '',
    'node_modules/node-pty/lib/index.js': '', 'node_modules/node-pty/deps/winpty/LICENSE': '', 'node_modules/node-pty/deps/winpty/a.cc': '',
    'node_modules/node-pty/prebuilds/win32-x64/pty.node': '', 'node_modules/node-pty/prebuilds/win32-x64/pty.pdb': '',
  });
  keepPackages(folder, ['node_modules/app', 'node_modules/app/node_modules/shared', 'node_modules/better-sqlite3', 'node_modules/node-pty']);
  const files = fs.readdirSync(path.join(folder, 'node_modules'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.relative(path.join(folder, 'node_modules'), path.join(entry.parentPath, entry.name))).sort();
  assert.deepEqual(files, ['app/index.js', 'app/node_modules/shared/index.js', 'app/src/index.js', 'better-sqlite3/lib/index.js',
    'node-pty/deps/winpty/LICENSE', 'node-pty/lib/index.js', 'node-pty/prebuilds/win32-x64/pty.node']);
  assert.ok(!fs.existsSync(path.join(folder, 'node_modules/@scope')), 'an empty scope folder');
});

test('a listed package that is not on the disk is reported', (t) => {
  const folder = tree(t, { 'node_modules/app/package.json': '{}' });
  assert.deepEqual(missingPackages(folder, ['node_modules/app', 'node_modules/peer']), ['node_modules/peer']);
});
