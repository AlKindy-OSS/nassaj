'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { UPDATE_ADDRESS } = require('./product.cjs');
const { readSettings, writeSettings } = require('./settings.cjs');

const LOCAL = 'http://127.0.0.1:8123/AlKindy-OSS/nassaj';

test('desktop.json says what a copy is, and only a test build may follow this computer (A14)', (t) => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj settings '));
  t.after(() => fs.rmSync(resources, { recursive: true }));
  const file = path.join(resources, 'desktop.json');
  const change = (changes) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes }));

  assert.throws(() => readSettings(resources), /missing/);
  writeSettings(resources, { version: '2.4.0.9', testBuild: false });
  assert.deepEqual(readSettings(resources), { version: '2.4.9', fourPartVersion: '2.4.0.9', testBuild: false, feed: UPDATE_ADDRESS, publisher: '' });
  assert.throws(() => writeSettings(resources, { version: '2.4.0.9', testBuild: false, feed: LOCAL }), /names the feed/);
  for (const feed of [LOCAL, 'https://github.com/other/nassaj', `${UPDATE_ADDRESS}/`, undefined]) {
    change({ feed });
    assert.throws(() => readSettings(resources), /names the feed/, feed);
  }
  writeSettings(resources, { version: '2.4.0.9', testBuild: true, feed: LOCAL });
  assert.equal(readSettings(resources).feed, LOCAL);
  for (const feed of ['http://127.0.0.1.example/x', 'http://localhost:1/x', 'http://127.0.0.1:1@example/x']) {
    change({ feed });
    assert.throws(() => readSettings(resources), /names the feed/, feed);
  }
  writeSettings(resources, { version: '2.4.0.9', testBuild: true });
  change({ version: '2.4.8' });
  assert.throws(() => readSettings(resources), /usable version/);
  writeSettings(resources, { version: '2.4.0.9', testBuild: true });
  change({ testBuild: 'false' });
  assert.throws(() => readSettings(resources), /test build/);
  writeSettings(resources, { version: '2.4.0.9', testBuild: true });
  change({ publisher: 'Someone' });
  assert.throws(() => readSettings(resources), /publisher/);
});
