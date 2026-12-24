import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  allowFile, assertHost, assertInputs, assertPacked, assertWindowsBinary, desktopVersion, fusesFor, isForeignPrebuild, verifyDigest,
} from './package-windows.mjs';

const host = { platform: 'win32', arch: 'x64', versions: { node: '24.18.1', modules: '137' } };
const commit = 'a'.repeat(40);
const input = { version: '2.4.0.6', commit, dirty: false, buildId: 'b'.repeat(64) };
const client = { ...input, artifact: 'client' };
const server = { ...input, artifact: 'server' };

test('only a Node 24 x64 builder on Windows or Linux can stage the native app', () => {
  assertHost(host);
  assertHost({ ...host, platform: 'linux' });
  for (const change of [{platform:'darwin'}, {arch:'arm64'}, {versions:{node:'22',modules:'127'}}]) {
    assert.throws(() => assertHost({...host,...change}), /Windows/);
  }
});

test('reject mixed, dirty, stale or missing server provenance before copying files', () => {
  assertInputs(client, server, input.version, commit);
  for (const change of [{commit:'b'.repeat(40)}, {dirty:true}, {version:'1'}, {artifact:'client'}, {buildId:''}]) {
    assert.throws(() => assertInputs(client, {...server,...change}, input.version, commit), /provenance/);
  }
});

test('stage offline artifacts without credentials, databases or linked files', () => {
  for (const name of ['.env.production','db.sqlite-wal','auth.db','key.pem','.git','secret.key','.npmrc']) {
    assert.equal(allowFile(name, false), false);
  }
  assert.equal(allowFile('index.js', true), false);
  assert.equal(allowFile('index.js', false), true);
});

test('only a Windows x64 binary is accepted as a native module', () => {
  const binary = (machine) => {
    const bytes = Buffer.alloc(0x90);
    bytes.write('MZ');
    bytes.writeUInt32LE(0x80, 0x3c);
    bytes.write('PE', 0x80);
    bytes.writeUInt16LE(machine, 0x84);
    return bytes;
  };
  assertWindowsBinary('pty.node', binary(0x8664));
  for (const bytes of [binary(0xaa64), Buffer.from('\x7fELF fixture'), Buffer.alloc(0)]) {
    assert.throws(() => assertWindowsBinary('pty.node', bytes), /pty\.node is not a Windows x64 binary/);
  }
});

test('prebuilt files of other systems are left out', () => {
  assert.equal(isForeignPrebuild('node-pty/prebuilds/darwin-arm64'), true);
  assert.equal(isForeignPrebuild('node-pty/prebuilds/win32-arm64'), true);
  assert.equal(isForeignPrebuild('node-pty/prebuilds/win32-x64'), false);
  assert.equal(isForeignPrebuild('node-pty/lib/linux-x64'), false);
});

test('a staged file that the packer left out stops the build', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-packed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['staged/index.js', 'staged/node_modules/pty.node', 'packed/index.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  assert.throws(() => assertPacked(path.join(root, 'staged'), path.join(root, 'packed')), /node_modules\/pty\.node was not packed/);
  assertPacked(path.join(root, 'packed'), path.join(root, 'staged'));
});

test('a download that is not the pinned file stops the build', () => {
  const pinned = '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae';
  assert.equal(verifyDigest('foo', Buffer.from('foo'), pinned).toString(), 'foo');
  assert.throws(() => verifyDigest('foo', Buffer.from('bar'), pinned), /foo does not match its pinned SHA-256/);
});

test('the four-part version maps to an increasing three-part version or stops', () => {
  assert.equal(desktopVersion('2.4.0.7'), '2.4.7');
  assert.equal(desktopVersion('2.4.64.999'), '2.4.64999');
  for (const version of ['2.4.65.0', '2.4.0.1000', '2.4.0', 'x']) assert.throws(() => desktopVersion(version), /version/);
});

test('Electron never acts as Node, and only the test build can be inspected', () => {
  const closed = { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false };
  assert.deepEqual(fusesFor({ testBuild: false }), closed);
  assert.deepEqual(fusesFor({ testBuild: true }), { ...closed, enableNodeCliInspectArguments: true });
});
