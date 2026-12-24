import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker } from './host-fingerprint-set.js';
import { ensureRedactionBundle, pruneRedactionBundles, referencedBundleIds } from './redaction-bundle-deploy.js';

import { hasAgyFallback, syncAgyFallback } from './agy-redaction-plugin.js';

function fixture(t) {
  const operator = fs.mkdtempSync(path.join(os.tmpdir(), "redact x'$-"));
  t.after(() => fs.rmSync(operator, { recursive: true, force: true }));
  const home = path.join(operator, '.nassaj-users', '4');
  const plugins = path.join(home, '.gemini/config/plugins');
  fs.mkdirSync(plugins, { recursive: true });
  const bundle = ensureRedactionBundle({ root: path.join(operator, 'model-secret-redact') });
  assert.ok(bundle.verified);
  return { operator, home, plugins, bundle, options: { operator, bundle } };
}

it('a standard installation masks the tool result and retains its bundle until the main plugin takes over', t => {
  const { operator, home, plugins, bundle, options } = fixture(t);
  const dir = path.join(operator, '.config/nassaj/redaction');
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [] }));
  writeProvisionedMarker(dir);
  syncAgyFallback(home, options);
  assert.ok(hasAgyFallback(home, options));
  assert.ok(referencedBundleIds(operator).has(bundle.bundleId));
  const hooks = path.join(plugins, 'nassaj-redaction/hooks.json');
  const command = JSON.parse(fs.readFileSync(hooks)).redaction.PostToolUse[0].hooks[0].command;
  const key = 'ghp_' + 'abc123'.repeat(6);
  const input = JSON.stringify({ hookEventName: 'PostToolUse', toolCall: { name: 'run_command' }, result: 'GITHUB_TOKEN=' + key });
  const output = JSON.parse(execFileSync('/bin/sh', ['-c', command], { input, cwd: home, env: { HOME: home } }));
  assert.match(output.overwrite_result, /github-token/u);
  assert.ok(!output.overwrite_result.includes(key));
  fs.mkdirSync(path.join(plugins, 'nassaj'));
  const primary = path.join(plugins, 'nassaj/hooks.json');
  const text = JSON.stringify({ main: { PostToolUse: [{ hooks: [{ command: 'true # nassaj-service-gate:secret-redact' }] }] } });
  fs.writeFileSync(primary, text);
  syncAgyFallback(home, options);
  assert.equal(hasAgyFallback(home, options), false);
  assert.equal(fs.readFileSync(primary, 'utf8'), text);
  assert.equal(referencedBundleIds(operator).has(bundle.bundleId), false);
});

it('unverified bundles and linked plugin directories are never installed into', t => {
  const { home, plugins, operator, options } = fixture(t);
  const dest = path.join(plugins, 'nassaj-redaction');
  syncAgyFallback(home, { ...options, bundle: { verified: false } });
  assert.equal(fs.existsSync(dest), false);
  fs.symlinkSync(operator, dest);
  syncAgyFallback(home, options);
  assert.equal(fs.existsSync(path.join(operator, 'hooks.json')), false);
});

it('disabled and modified fallback plugins are not reported as active', t => {
  const { home, plugins, options } = fixture(t);
  syncAgyFallback(home, options);
  const config = path.join(plugins, '../config.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: { 'nassaj-redaction': { enabled: false } } }));
  assert.equal(hasAgyFallback(home, options), false);
  fs.writeFileSync(config, '{}');
  assert.ok(hasAgyFallback(home, options));
  const hooks = path.join(plugins, 'nassaj-redaction/hooks.json');
  const custom = JSON.stringify({ ...JSON.parse(fs.readFileSync(hooks)), extra: { PreToolUse: [] } });
  fs.writeFileSync(hooks, custom);
  syncAgyFallback(home, options);
  assert.equal(fs.readFileSync(hooks, 'utf8'), custom);
  assert.equal(hasAgyFallback(home, options), false);
});

it('pruning keeps an old bundle named only in a fallback hook until its replacement', t => {
  const { operator, home, plugins, bundle, options } = fixture(t);
  syncAgyFallback(home, options);
  const hooks = path.join(plugins, 'nassaj-redaction/hooks.json');
  const root = path.dirname(bundle.dir);
  const old = 'a'.repeat(64);
  for (const id of ['a', 'b', 'c', 'd']) fs.mkdirSync(path.join(root, id.repeat(64)));
  fs.utimesSync(path.join(root, old), 1, 1);
  fs.writeFileSync(hooks, fs.readFileSync(hooks, 'utf8').replace(bundle.bundleId, old));
  const prune = () => pruneRedactionBundles({ root, keepId: bundle.bundleId, operatorHome: operator });
  assert.deepEqual(prune(), []);
  syncAgyFallback(home, options);
  assert.deepEqual(prune(), [old]);
});
