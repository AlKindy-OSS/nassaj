import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import settings from './settings.cjs';
import { WINDOW_FILES, addWindow, assertWindow, makeUserBuild } from './window-folder.mjs';

/** A stage of one kind and a compiled window of one kind. */
function fixture(t, { testBuild, opensPort }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [stage, window] = [path.join(root, 'stage'), path.join(root, 'window')];
  fs.mkdirSync(path.join(stage, 'resources'), { recursive: true });
  fs.mkdirSync(window);
  settings.writeSettings(path.join(stage, 'resources'), { version: '2.4.0.9', testBuild });
  for (const name of WINDOW_FILES) fs.writeFileSync(path.join(window, name), 'MZ');
  fs.writeFileSync(path.join(window, 'Nassaj.exe'), Buffer.concat([Buffer.from('MZ.'), Buffer.from(opensPort ? '--remote-debugging-port=9333' : 'x', 'utf16le')]));
  return { stage, window };
}

test('a window goes into a stage of its own kind, and never one with a debugging port to a user (A14)', (t) => {
  for (const testBuild of [true, false]) {
    const { stage, window } = fixture(t, { testBuild, opensPort: testBuild });
    addWindow(stage, window);
    assertWindow(stage, testBuild);
    assert.deepEqual(fs.readdirSync(stage).sort(), ['resources', ...WINDOW_FILES].sort());
  }
  const user = fixture(t, { testBuild: false, opensPort: true });
  assert.throws(() => addWindow(user.stage, user.window), /must not open the debugging port/);
  const forTests = fixture(t, { testBuild: true, opensPort: false });
  assert.throws(() => addWindow(forTests.stage, forTests.window), /needs the window with/);
  assert.deepEqual(fs.readdirSync(user.stage), ['resources']);
});

test('the user build of a release is the tested folder with the real feed, and refuses the window of the test build', (t) => {
  const test = fixture(t, { testBuild: true, opensPort: true });
  const user = fixture(t, { testBuild: false, opensPort: false });
  const resources = path.join(test.stage, 'resources');
  settings.writeSettings(resources, { version: '2.4.0.9', testBuild: true, feed: 'http://127.0.0.1:9000/releases' });
  makeUserBuild(test.stage);
  assert.deepEqual(settings.readSettings(resources), settings.readSettings(path.join(user.stage, 'resources')));
  assert.throws(() => addWindow(test.stage, test.window), /must not open the debugging port/);
  addWindow(test.stage, user.window);
  assertWindow(test.stage, false);
});

test('a window without a file, the licence of WebView2 included, or with a strange one is refused', (t) => {
  const { stage, window } = fixture(t, { testBuild: true, opensPort: true });
  for (const name of WINDOW_FILES) {
    const bytes = fs.readFileSync(path.join(window, name));
    fs.writeFileSync(path.join(window, name), '');
    assert.throws(() => addWindow(stage, window), new RegExp(`lacks ${name.replaceAll('.', '\\.')}$`));
    fs.writeFileSync(path.join(window, name), bytes);
  }
  fs.writeFileSync(path.join(window, 'Nassaj.pdb'), 'x');
  assert.throws(() => addWindow(stage, window), /other files: Nassaj\.pdb/);
});

test('the list is the one of the build script', { skip: !fs.existsSync(new URL('./window/build.ps1', import.meta.url)) && 'the window is on another branch' }, () => {
  const script = fs.readFileSync(new URL('./window/build.ps1', import.meta.url), 'utf8');
  const [, listed] = /^\$files = (.+)$/m.exec(script);
  assert.deepEqual([...listed.matchAll(/'([^']+)'/g)].map(([, name]) => name), WINDOW_FILES);
});
