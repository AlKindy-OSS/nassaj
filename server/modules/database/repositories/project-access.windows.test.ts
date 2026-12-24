/** T-2255: a folder below a project belongs to that project on Windows too, and a sibling never does. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, userDb } from '@/modules/database/index.js';
import {
  findOwningProject, invalidateProjectFormsCache, resolveWorkspaceProjectAdmission,
} from '@/modules/database/repositories/project-access.js';

let root = '';
before(async () => {
  closeConnection();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-access-'));
  process.env.DATABASE_PATH = path.join(root, 'db.sqlite');
  await initializeDatabase();
});
after(() => {
  closeConnection();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Windows: a stranger is refused in a subfolder of a private project, by its other names too', (t) => {
  const owner = (userDb.createUser('win_owner', 'hash', 'user') as { id: number }).id;
  const stranger = (userDb.createUser('win_stranger', 'hash', 'user') as { id: number }).id;
  // `path` and `fs` answer as on Windows: every path exists, and only the native call expands 8.3 names.
  t.mock.method(fs.realpathSync, 'native', (target: string) => target.replace(/PRIVAT~1/i, 'private work'));
  t.mock.method(fs, 'realpathSync', (target: string) => target);
  for (const name of ['resolve', 'join', 'dirname', 'basename'] as const) t.mock.method(path, name, path.win32[name] as never);
  const originals = { platform: Object.getOwnPropertyDescriptor(process, 'platform')!, sep: path.sep, enforce: process.env.PROJECT_MEMBERSHIP_ENFORCE };
  Object.defineProperty(process, 'platform', { ...originals.platform, value: 'win32' });
  (path as { sep: string }).sep = '\\';
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  try {
    projectsDb.createProjectPath('C:\\work', 'work', owner);
    const id = findOwningProject('C:\\work')?.project_id;
    assert.ok(id);
    assert.equal(findOwningProject('c:\\Work\\sub')?.project_id, id);
    assert.equal(findOwningProject('C:\\work2\\sub'), null);
    const admission = (userId: number, folder = 'c:\\work\\sub') => resolveWorkspaceProjectAdmission(folder, userId, 'C:\\');
    assert.equal(admission(owner).allowed, true);
    assert.deepEqual({ ...admission(stranger), resolvedPath: null }, { allowed: false, resolvedPath: null, projectId: id });
    projectsDb.createProjectPath('C:\\private work', 'long name', owner);
    const longName = findOwningProject('C:\\private work')?.project_id;
    assert.ok(longName);
    assert.equal(findOwningProject('C:\\PRIVAT~1\\sub')?.project_id, longName);
    assert.equal(admission(stranger, 'C:\\PRIVAT~1\\sub').allowed, false);
    assert.equal(admission(owner, 'C:\\PRIVAT~1\\sub').allowed, true);
    for (const spelling of ['C:\\work.', 'C:\\work. \\sub', 'C:\\work::$INDEX_ALLOCATION\\sub']) {
      assert.equal(findOwningProject(spelling)?.project_id, id, spelling);
      assert.equal(admission(owner, spelling).allowed, false, spelling);
    }
  } finally {
    Object.defineProperty(process, 'platform', originals.platform);
    (path as { sep: string }).sep = originals.sep;
    if (originals.enforce === undefined) delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
    else process.env.PROJECT_MEMBERSHIP_ENFORCE = originals.enforce;
    invalidateProjectFormsCache();
  }
});
