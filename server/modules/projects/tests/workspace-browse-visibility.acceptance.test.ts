/* eslint-disable boundaries/dependencies, boundaries/no-unknown -- acceptance test evaluates the real index.js handler. */
/**
 * ADR-233 acceptance, in the owner's terms: the "add project" folder picker
 * (GET /api/browse-filesystem) must not reveal a project hidden from a member.
 *
 *  - In 'members' mode a member browsing the workspace root does not see hidden
 *    project Y's folder and cannot open it; they still see their own project X
 *    and a new, unregistered folder.
 *  - The owner (and admin) still see Y.
 *  - In 'all' mode the member sees Y again (runtime switch, no restart).
 *  - Edge cases: a symlink to Y, a `..` path into Y, an archived project, an
 *    unregistered parent of a hidden project, and the member's own project
 *    nested inside Y (reachable by typing its path).
 *  - POST /api/create-folder answers a hidden parent exactly like a missing one,
 *    so it neither writes into Y nor confirms which names exist inside it.
 *
 * index.js boots the server at import, so — like index.secret-roots.test.js —
 * the REAL handler source is extracted and evaluated on a real SQLite database
 * with the real path validation, visibility guard and file tree.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

import { __setProjectVisibilityModeForTests } from '@/modules/database/repositories/project-access.js';
import {
  closeConnection,
  initializeDatabase,
  invalidateProjectFormsCache,
  projectMembersDb,
  projectsDb,
  userDb,
} from '@/modules/database/index.js';
import {
  filterBrowsableWorkspaceDirs,
  isWorkspaceDirBrowsable,
} from '@/modules/projects/services/workspace-browse-visibility.service.js';
import { inadmissiblePathError, isFolderOpenForProject } from '@/modules/projects/services/project-management.service.js';
import { coerceUserId } from '@/modules/projects/index.js';
import { isSecretPath } from '@/shared/secret-path-guard.js';
import { validateWorkspacePath } from '@/shared/utils.js';
import { getFileTree } from '@/utils/file-tree.js';
import { pathHasGitDirSegment } from '@/utils/path-guard.js';

type User = { id: number; role: string };

const INDEX_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'index.js'),
  'utf8',
);

/** Source of the `async (req, res) => {...}` handler registered at `marker`. */
function extractHandler(marker: string): string {
  const at = INDEX_SOURCE.indexOf(marker);
  assert.notStrictEqual(at, -1, `${marker} not found in index.js`);
  const start = INDEX_SOURCE.indexOf('{', INDEX_SOURCE.indexOf('async (req, res) => {', at));
  let depth = 0;
  for (let i = start; i < INDEX_SOURCE.length; i++) {
    if (INDEX_SOURCE[i] === '{') depth++;
    else if (INDEX_SOURCE[i] === '}' && --depth === 0) {
      return `async (req, res) => ${INDEX_SOURCE.slice(start, i + 1)}`;
    }
  }
  throw new Error('unbalanced handler block');
}

let root = '';
let O: User;
let A: User;
let M: User;
type Handler = (req: unknown, res: unknown) => Promise<void>;
type Reply = { status: number; body: { error?: string; suggestions?: Array<{ name: string }> } };
let browseHandler: Handler;
let createFolderHandler: Handler;

/** Runs `handler` with a minimal Express-like response and returns what it sent. */
async function invoke(handler: Handler, req: unknown): Promise<Reply> {
  const reply: Reply = { status: 200, body: {} };
  const res = {
    status(code: number) { reply.status = code; return res; },
    json(body: Reply['body']) { reply.body = body; return res; },
  };
  await handler(req, res);
  return reply;
}

async function browse(user: User, dir = root): Promise<{ status: number; names: string[] }> {
  const { status, body } = await invoke(browseHandler, { query: { path: dir }, user });
  return { status, names: (body.suggestions ?? []).map((entry) => entry.name).sort() };
}

function createFolder(user: User, folderPath: string): Promise<Reply> {
  return invoke(createFolderHandler, { body: { path: folderPath }, user });
}

/** Evaluates the real index.js handler registered at `marker` with `collaborators` in scope. */
function loadHandler(marker: string, collaborators: Record<string, unknown>): Handler {
  const names = Object.keys(collaborators);
  return new Function(...names, `return ${extractHandler(marker)};`)(...names.map((name) => collaborators[name]));
}

before(async () => {
  closeConnection();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browse-visibility-')));
  process.env.WORKSPACES_ROOT = root;
  process.env.DATABASE_PATH = path.join(root, '.db.sqlite');
  await initializeDatabase();
  O = userDb.createUser('b_owner', 'hash', 'owner') as User;
  A = userDb.createUser('b_admin', 'hash', 'admin') as User;
  M = userDb.createUser('b_member', 'hash', 'user') as User;
  const dirs = ['proj-x', 'proj-y/inner', 'proj-y/mine', 'new-folder', 'links', 'proj-z', 'parent/hidden-child',
    'parent/plain'];
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.symlinkSync(path.join(root, 'proj-y'), path.join(root, 'links', 'y-link'));
  const register = (dir: string, name: string) => projectsDb.createProjectPath(path.join(root, dir), name, O.id)
    .project!.project_id;
  const X = register('proj-x', 'X');
  register('proj-y', 'Y');
  const mine = register('proj-y/mine', 'Mine');
  register('proj-z', 'Z');
  projectsDb.updateProjectIsArchived(path.join(root, 'proj-z'), true);
  register('parent/hidden-child', 'H');
  projectMembersDb.add(X, M.id, 'member', O.id);
  projectMembersDb.add(mine, M.id, 'member', O.id);
  invalidateProjectFormsCache();

  const shared = {
    console: { log() {}, error() {}, warn() {} },
    WORKSPACES_ROOT: root,
    expandWorkspacePath: (p: string) => p,
    path,
    validateWorkspacePath,
    isSecretPath,
    fs,
    isWorkspaceDirBrowsable,
    coerceUserId,
  };
  browseHandler = loadHandler("app.get('/api/browse-filesystem'", {
    ...shared, fsPromises: fs.promises, getFileTree, filterBrowsableWorkspaceDirs,
  });
  createFolderHandler = loadHandler("app.post('/api/create-folder'", {
    ...shared, pathHasGitDirSegment, isFolderOpenForProject, inadmissiblePathError,
  });
});

after(() => {
  __setProjectVisibilityModeForTests(null);
  closeConnection();
  fs.rmSync(root, { recursive: true, force: true });
});

const MEMBER_ROOT = ['links', 'new-folder', 'parent', 'proj-x'];
const FULL_ROOT = ['links', 'new-folder', 'parent', 'proj-x', 'proj-y', 'proj-z'];

test('members mode: a member browsing the workspace root does not see hidden project Y', async () => {
  __setProjectVisibilityModeForTests('members');
  const listing = await browse(M);
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.names, MEMBER_ROOT);
});

test('members mode: a member cannot open hidden project Y or a folder inside it', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.equal((await browse(M, path.join(root, 'proj-y'))).status, 404);
  assert.equal((await browse(M, path.join(root, 'proj-y', 'inner'))).status, 404);
  assert.equal((await browse(M, path.join(root, 'proj-x'))).status, 200);
});

test('members mode: a symlink to Y inside an unregistered folder is dropped and refused', async () => {
  __setProjectVisibilityModeForTests('members');
  const links = await browse(M, path.join(root, 'links'));
  assert.equal(links.status, 200);
  assert.deepEqual(links.names, []);
  assert.equal((await browse(M, path.join(root, 'links', 'y-link'))).status, 404);
  assert.equal((await browse(M, path.join(root, 'links', 'y-link', 'inner'))).status, 404);
  // getFileTree lists a symlink as a file, so the picker never shows it; the
  // guard itself must still resolve it to Y should that ever change.
  const entry = { path: path.join(root, 'links', 'y-link') };
  assert.deepEqual(filterBrowsableWorkspaceDirs([entry], M.id), []);
  assert.deepEqual(filterBrowsableWorkspaceDirs([entry], O.id), [entry]);
});

test('members mode: a `..` path into Y is refused', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.equal((await browse(M, `${root}/proj-x/../proj-y`)).status, 404);
  assert.equal((await browse(M, `${root}/new-folder/../proj-y/inner`)).status, 404);
});

test('members mode: an archived project stays hidden', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.ok(!(await browse(M)).names.includes('proj-z'));
  assert.equal((await browse(M, path.join(root, 'proj-z'))).status, 404);
});

test('members mode: an unregistered parent is listed while its hidden child is dropped', async () => {
  __setProjectVisibilityModeForTests('members');
  const parent = await browse(M, path.join(root, 'parent'));
  assert.equal(parent.status, 200);
  assert.deepEqual(parent.names, ['plain']);
  assert.equal((await browse(M, path.join(root, 'parent', 'hidden-child'))).status, 404);
});

test('members mode: the member\'s own project nested in Y is reachable by its path only', async () => {
  __setProjectVisibilityModeForTests('members');
  const mine = await browse(M, path.join(root, 'proj-y', 'mine'));
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.names, []);
  assert.equal((await browse(M, path.join(root, 'proj-y'))).status, 404);
});

test('members mode: the owner and an admin still see Y', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.deepEqual((await browse(O)).names, FULL_ROOT);
  assert.deepEqual((await browse(A)).names, FULL_ROOT);
  assert.deepEqual((await browse(O, path.join(root, 'proj-y'))).names, ['inner', 'mine']);
});

test('all mode: the member sees Y again without a restart', async () => {
  __setProjectVisibilityModeForTests('all');
  assert.deepEqual((await browse(M)).names, FULL_ROOT);
  assert.deepEqual((await browse(M, path.join(root, 'proj-y'))).names, ['inner', 'mine']);
});

const MISSING_PARENT = { status: 404, body: { error: 'Parent directory does not exist' } };

test('create-folder, members mode: a hidden parent answers exactly like a missing one', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.deepEqual(await createFolder(M, path.join(root, 'nope', 'new')), MISSING_PARENT);
  assert.deepEqual(await createFolder(M, path.join(root, 'proj-y', 'leak')), MISSING_PARENT);
  assert.deepEqual(await createFolder(M, path.join(root, 'proj-y', 'inner')), MISSING_PARENT);
  assert.deepEqual(await createFolder(M, path.join(root, 'links', 'y-link', 'leak')), MISSING_PARENT);
  assert.deepEqual(await createFolder(M, `${root}/proj-x/../proj-y/leak`), MISSING_PARENT);
  assert.deepEqual(await createFolder(M, path.join(root, 'proj-z', 'leak')), MISSING_PARENT);
  assert.ok(!fs.existsSync(path.join(root, 'proj-y', 'leak')));
  assert.ok(!fs.existsSync(path.join(root, 'proj-z', 'leak')));
});

test('create-folder, members mode: a new folder under an unregistered or own folder still works', async () => {
  __setProjectVisibilityModeForTests('members');
  const fresh = path.join(root, 'new-folder', 'fresh');
  assert.deepEqual(await createFolder(M, fresh), { status: 200, body: { success: true, path: fresh } });
  assert.ok(fs.statSync(fresh).isDirectory());
  assert.equal((await createFolder(M, path.join(root, 'proj-y', 'mine', 'sub'))).status, 200);
  assert.deepEqual(await createFolder(M, fresh), { status: 409, body: { error: 'Folder already exists' } });
});

test('create-folder: the owner may create inside Y; in all mode a person not added to Y may not (ADR-282)', async () => {
  __setProjectVisibilityModeForTests('members');
  assert.equal((await createFolder(O, path.join(root, 'proj-y', 'by-owner'))).status, 200);
  __setProjectVisibilityModeForTests('all');
  const refused = await createFolder(M, path.join(root, 'proj-y', 'by-member'));
  assert.equal(refused.status, 403);
  assert.equal((refused.body as { code?: string }).code, 'PROJECT_WRITE_REQUIRED');
  assert.ok(!fs.existsSync(path.join(root, 'proj-y', 'by-member')));
});
