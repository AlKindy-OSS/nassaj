/** T-2255 S1a: the module probe itself, on a small runtime with this host's native modules. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('windows-probe.mjs', import.meta.url));

function runProbe(t, modules) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-probe-'));
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const runtime = path.join(stage, 'resources', 'runtime');
  const server = path.join(runtime, 'dist-server', 'server');
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'), '[]');
  const packages = createRequire(import.meta.url).resolve('better-sqlite3/package.json');
  fs.symlinkSync(path.dirname(path.dirname(packages)), path.join(runtime, 'node_modules'));
  for (const [name, code] of Object.entries(modules)) fs.writeFileSync(path.join(server, name), code);
  const env = { ...process.env, HOME: stage, TMPDIR: stage, NASSAJ_DISPOSABLE_PROFILE: '1' };
  delete env.DATABASE_PATH;
  return spawnSync(process.execPath, [probe, 'modules', stage], { encoding: 'utf8', env });
}

test('modules load with the settings of the launcher, on a throwaway database', (t) => {
  const { status, stdout, stderr } = runProbe(t, {
    'needs-database.js': `import fs from 'node:fs'; import path from 'node:path';
      if (!process.env.DATABASE_PATH) throw new Error('DATABASE_PATH is not configured');
      if (process.env.NASSAJ_DESKTOP !== '1') throw new Error('not the desktop profile');
      if (!fs.statSync(path.dirname(path.dirname(process.env.DATABASE_PATH))).isDirectory()) throw new Error('no folder');`,
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /4 native and 1 server modules, 0 failed/);
});

test('a module that really fails still fails the probe', (t) => {
  const { status, stderr } = runProbe(t, { 'broken.js': "throw new Error('genuine failure');" });
  assert.equal(status, 1);
  assert.match(stderr, /broken\.js: Error: genuine failure/);
});
