/** T-2255: one file has many names on Windows; every guard must see the one that is on the disk. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isPathInside, isSamePath, isUnsafeWindowsPath, plainWindowsPath, realPathSync } from './windows-paths.js';

test('containment on Windows ignores separators and letter case, on Linux it stays exact', () => {
  const inside = (root, candidate) => isPathInside(root, candidate, 'win32');
  for (const candidate of ['C:\\work', 'c:\\Work\\sub', 'C:/work/sub', 'C:\\work\\..hidden']) assert.equal(inside('C:\\work', candidate), true, candidate);
  for (const candidate of ['C:\\work2', 'C:\\', 'D:\\work', '\\\\server\\work', 'C:\\work\\..\\other']) assert.equal(inside('C:\\work', candidate), false, candidate);
  assert.equal(inside('C:\\', 'c:\\work'), true);
  assert.equal(inside('\\\\server\\share\\work', '\\\\SERVER\\share\\work\\sub'), true);
  assert.equal(inside('\\\\server\\share\\work', '\\\\server\\share\\work2'), false);
  assert.equal(isSamePath('C:\\Data\\auth.db', 'c:\\data\\AUTH.DB', 'win32'), true);
  assert.equal(isSamePath('C:\\Data', 'C:\\Data\\auth.db', 'win32'), false);
  for (const [root, candidate, expected] of [['/', '/work', true], ['/work', '/work/sub', true], ['/work', '/Work/sub', false], ['/work', '/work2', false]]) {
    assert.equal(isPathInside(root, candidate, 'linux'), expected, candidate);
  }
  assert.equal(isSamePath('/work', '/Work', 'linux'), false);
});

test('other spellings of one Windows name are recognised', () => {
  for (const spelling of ['C:\\p\\.env.', 'C:\\p\\.env ', 'C:\\p\\.env::$DATA', 'C:\\p\\.env:a\nb', 'C:\\p\\.env:\n', 'C:\\p\\.git::$INDEX_ALLOCATION\\config', 'C:\\p. \\x',
    '\\\\?\\C:\\p\\.env', '//?/C:/p/.env', '\\\\.\\C:\\p\\.env', '\\??\\C:\\p\\.env', '\\\\localhost\\C$\\p\\.env', '\\\\?\\UNC\\localhost\\C$\\p']) {
    assert.equal(isUnsafeWindowsPath(spelling, 'win32'), true, spelling);
    assert.equal(isUnsafeWindowsPath(spelling, 'linux'), false, spelling);
  }
  for (const ordinary of ['C:\\', 'C:\\p\\.env', 'c:/p/a b/.git', 'C:\\p\\..\\q', 'C:\\p\\مجلد']) assert.equal(isUnsafeWindowsPath(ordinary, 'win32'), false, ordinary);
  assert.equal(plainWindowsPath('C:\\work. \\sub::$DATA'), 'C:\\work\\sub');
});

test('Linux keeps the JavaScript real path, Windows takes the native one', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'real-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(fs.realpathSync, 'native', () => 'native');
  assert.equal(realPathSync(root), fs.realpathSync(root));
  assert.equal(realPathSync(root, 'win32'), 'native');
});
