'use strict';

/** T-2255 P1: the Claude package is fetched on the user's machine, checked, and never half installed. */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { agreeToComponents, installComponents, isComponentAgreed, missingComponents } = require('./component.cjs');

const NAME = '@fixture/component';

/** A runtime folder that asks for one package, and a registry that serves it as `served`. */
async function workspace(t, { served = (archive) => archive, version = '1.2.3' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj مكوّن '));
  t.after(() => { fs.chmodSync(path.join(root, 'runtime/node_modules'), 0o755); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'package', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package', 'package.json'), JSON.stringify({ name: NAME, version: '1.2.3' }));
  fs.writeFileSync(path.join(root, 'package', 'lib', 'index.js'), 'fixture');
  const archive = execFileSync('tar', ['-czf', '-', 'package'], { cwd: root });
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    const answer = served(archive, requests);
    if (answer === null) response.writeHead(503).end();
    else response.end(answer);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  t.after(() => server.close());
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(path.join(runtime, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(runtime, 'EXTERNAL_PACKAGES.json'), JSON.stringify([{
    name: NAME, version, integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`,
    tarballUrl: `http://127.0.0.1:${server.address().port}/component.tgz`, installPath: `node_modules/${NAME}`,
  }]));
  const target = path.join(runtime, 'node_modules', NAME);
  return { root, runtime, target, server, requests: () => requests, leftovers: () => fs.existsSync(path.dirname(target)) ? fs.readdirSync(path.dirname(target)) : [] };
}

test('the missing package is named, installed once, and not asked for again', async (t) => {
  const { runtime, target, leftovers } = await workspace(t);
  assert.deepEqual(missingComponents(runtime).map(({ name, version }) => ({ name, version })), [{ name: NAME, version: '1.2.3' }]);
  await installComponents(runtime, { fetch });
  assert.equal(fs.readFileSync(path.join(target, 'lib', 'index.js'), 'utf8'), 'fixture');
  assert.deepEqual(leftovers(), ['component']);
  assert.deepEqual(missingComponents(runtime), []);
});

test('every unpacked file and folder is on the disk before the component gets its name', async (t) => {
  const { runtime, target } = await workspace(t);
  const steps = [];
  const { closeSync, fsyncSync, openSync, renameSync } = fs;
  const open = new Map();
  t.mock.method(fs, 'openSync', (file, ...rest) => { const fd = openSync(file, ...rest); open.set(fd, String(file)); return fd; });
  t.mock.method(fs, 'closeSync', (fd) => { open.delete(fd); closeSync(fd); });
  t.mock.method(fs, 'fsyncSync', (fd) => { steps.push(open.get(fd)); fsyncSync(fd); });
  t.mock.method(fs, 'renameSync', (from, to) => { steps.push(`rename ${to}`); renameSync(from, to); });
  await installComponents(runtime, { fetch });
  assert.equal(steps.pop(), `rename ${target}`);
  const names = steps.map((file) => path.relative(path.dirname(target), file).split(path.sep).slice(1).join('/'));
  assert.deepEqual(names.sort(), ['', 'lib', 'lib/index.js', 'package.json']);
});

test('an older installed version is replaced', async (t) => {
  const { runtime, target } = await workspace(t);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: NAME, version: '1.0.0' }));
  assert.equal(missingComponents(runtime).length, 1);
  await installComponents(runtime, { fetch });
  assert.deepEqual(missingComponents(runtime), []);
});

test('changed bytes are refused, leave nothing behind, and a retry succeeds', async (t) => {
  const { runtime, leftovers } = await workspace(t, { served: (archive, request) => (request === 1 ? Buffer.concat([archive, Buffer.from('x')]) : archive) });
  await assert.rejects(installComponents(runtime, { fetch }), /^Error: desktop_component_damaged$/);
  assert.deepEqual(leftovers(), []);
  await installComponents(runtime, { fetch });
  assert.deepEqual(missingComponents(runtime), []);
});

test('offline, a refusing registry and a read-only folder each have their own reason', async (t) => {
  const refused = await workspace(t, { served: () => null });
  await assert.rejects(installComponents(refused.runtime, { fetch }), /^Error: desktop_component_unreachable$/);
  await new Promise((resolve) => { refused.server.close(resolve); refused.server.closeAllConnections(); });
  await assert.rejects(installComponents(refused.runtime, { fetch }), /^Error: desktop_component_unreachable$/);

  const readOnly = await workspace(t);
  fs.chmodSync(path.join(readOnly.runtime, 'node_modules'), 0o555);
  await assert.rejects(installComponents(readOnly.runtime, { fetch }), /^Error: desktop_component_folder_locked$/);
});

test('a source checkout has no list and asks for nothing', () => {
  assert.deepEqual(missingComponents(path.join(os.tmpdir(), 'nassaj-none')), []);
});

test('the agreement is remembered for a package and its source, whatever its version', async (t) => {
  const { root, runtime } = await workspace(t);
  const kept = path.join(root, 'kept');
  assert.equal(isComponentAgreed(runtime, kept), false);
  agreeToComponents(runtime, kept);
  assert.equal(isComponentAgreed(runtime, kept), true);
  const list = path.join(runtime, 'EXTERNAL_PACKAGES.json');
  const [component] = JSON.parse(fs.readFileSync(list, 'utf8'));
  const next = (change) => {
    fs.writeFileSync(list, JSON.stringify([{ ...component, ...change }]));
    return isComponentAgreed(runtime, kept);
  };
  assert.equal(next({ version: '9.9.9', integrity: 'sha512-other' }), true);
  assert.equal(next({ tarballUrl: 'https://elsewhere.example/component.tgz' }), false);
  assert.equal(next({ name: '@fixture/another' }), false);
  fs.writeFileSync(path.join(kept, 'agreement.json'), 'damaged');
  assert.equal(next({}), false);
});

test('an update puts the kept archive back offline, and another version replaces it', async (t) => {
  const { root, runtime, target, server, requests } = await workspace(t);
  const kept = path.join(root, 'kept');
  let downloads = 0;
  const install = () => installComponents(runtime, { fetch, kept, onDownload: () => { downloads += 1; } });
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'older.tgz'), 'of the last version');
  await install();
  assert.deepEqual([downloads, requests()], [1, 1]);
  const archives = fs.readdirSync(kept).filter((name) => name.endsWith('.tgz'));
  assert.equal(archives.length, 1);
  assert.notEqual(archives[0], 'older.tgz');

  fs.rmSync(target, { recursive: true });
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  await install();
  assert.equal(fs.readFileSync(path.join(target, 'lib', 'index.js'), 'utf8'), 'fixture');
  assert.deepEqual([downloads, requests()], [1, 1]);

  fs.rmSync(target, { recursive: true });
  fs.appendFileSync(path.join(kept, archives[0]), 'x');
  await assert.rejects(install(), /^Error: desktop_component_unreachable$/, 'a changed archive must not be unpacked');
  assert.equal(downloads, 2);
});
