/**
 * B-1373 route-level wiring tests for handlers inside server/index.js.
 *
 * Same harness as index.security.test.js: index.js boots the server at module
 * scope and its handlers are not exported, so each test EXTRACTS THE REAL
 * HANDLER SOURCE and evaluates it with fakes for DB/tree collaborators and the
 * REAL secret-path guard. Removing a guard line from index.js fails a test here.
 *
 * A throwaway home under os.tmpdir() is installed as $HOME, so the operator's
 * real home is never read.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

import {
  findForbiddenProjectRootReason,
  isSecretPath,
} from './shared/secret-path-guard.js';
import { openReadableProjectFile, pathHasGitDirSegment } from './utils/path-guard.js';
import { guardedFileText, sendNotARegularFile } from './utils/guarded-file-text.js';
import {
  isSecretFileConfirmed,
  sendSecretFileAdminOnly,
  sendSecretFileConfirmationRequired,
} from './utils/secret-file-access.js';
import { roleSatisfies } from './middleware/auth.js';
import { rebaseRequestedPath } from './services/session-file-root.js';
import { protectedRootAccess, sendUncachedJson } from './services/protected-root-access.js';

const INDEX_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js'),
  'utf8',
);

/** Slice the balanced `{...}` block that starts at the first `{` at/after `from`. */
function sliceBalancedBlock(source, from) {
  const start = source.indexOf('{', from);
  assert.notStrictEqual(start, -1, 'expected a block to extract');
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced block while extracting handler source');
}

/** The `async (req, res) => {...}` handler registered at `routeMarker`. */
function extractRouteHandler(routeMarker) {
  const at = INDEX_SOURCE.indexOf(routeMarker);
  assert.notStrictEqual(at, -1, `${routeMarker} not found in index.js`);
  const arrow = 'async (req, res) => {';
  const arrowAt = INDEX_SOURCE.indexOf(arrow, at);
  assert.notStrictEqual(arrowAt, -1, `handler arrow for ${routeMarker} not found`);
  return `async (req, res) => ${sliceBalancedBlock(INDEX_SOURCE, arrowAt + arrow.length - 1)}`;
}

/** Evaluates a handler with the named collaborators injected. */
function buildHandler(routeMarker, collaborators) {
  const names = Object.keys(collaborators);
  const factory = new Function(...names, `return ${extractRouteHandler(routeMarker)};`);
  return factory(...names.map((name) => collaborators[name]));
}

/** Records the single response a handler sends. */
function makeResponseDouble() {
  const sent = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    headers: {},
    status(code) { res.statusCode = code; return res; },
    setHeader() { return res; },
    set(name, value) { res.headers[name] = value; return res; },
    json(payload) {
      res.headersSent = true;
      sent.push({ status: res.statusCode, payload });
      return res;
    },
  };
  return { res, sent };
}

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let sandbox = '';
let fakeHome = '';
let project = '';
let originalHome;

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'idx-b1373-')));
  fakeHome = path.join(sandbox, 'home');
  project = path.join(fakeHome, 'Project', 'app');
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_ed25519'), 'PRIVATE');
  fs.mkdirSync(path.join(fakeHome, '.cloudflared'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), 'hello');
  originalHome = process.env.HOME;
  process.env.HOME = fakeHome;
});

after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// GET /api/projects/:projectId/files (tree)
// ---------------------------------------------------------------------------

function buildTreeHandler(projectRoot, treeCalls, partialCalls = []) {
  return buildHandler("app.get('/api/projects/:projectId/files', authenticateToken", {
    isProjectVisible: () => true,
    coerceUserId: (id) => id,
    projectsDb: { getProjectPathById: async () => projectRoot },
    fsPromises: fs.promises,
    findForbiddenProjectRootReason,
    protectedRootAccess,
    sendUncachedJson,
    buildProjectFileTreeResponse: async (root) => {
      treeCalls.push(root);
      return { status: 200, body: { tree: [] } };
    },
    buildPartialProjectFileTreeResponse: async (root) => {
      partialCalls.push(root);
      return { status: 200, body: [], truncated: true };
    },
    console: quiet,
  });
}

test('GET /files refuses to list a home-rooted project before building the tree', async () => {
  const treeCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(fakeHome, treeCalls)({ params: { projectId: 'p' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.deepEqual(treeCalls, [], 'the tree must never be built for a forbidden root');
});

test('GET /files refuses a project rooted in a hidden home entry', async () => {
  const treeCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(path.join(fakeHome, '.cloudflared'), treeCalls)(
    { params: { projectId: 'p' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.deepEqual(treeCalls, []);
});

test('B-1917: a home-rooted 403 carries PROJECT_ROOT_FORBIDDEN with reason "home"', async () => {
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(fakeHome, [])({ params: { projectId: 'p' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.deepEqual(sent[0].payload, {
    error: 'Project root is not allowed',
    code: 'PROJECT_ROOT_FORBIDDEN',
    reason: 'home',
    unlockable: false,
  });
});

test('B-1917: a secret-rooted 403 carries PROJECT_ROOT_FORBIDDEN with reason "secret"', async () => {
  const treeCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(path.join(fakeHome, '.ssh'), treeCalls)(
    { params: { projectId: 'p' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.equal(sent[0].payload.code, 'PROJECT_ROOT_FORBIDDEN');
  assert.equal(sent[0].payload.reason, 'secret');
  assert.deepEqual(treeCalls, []);
});

test('GET /files still lists a legitimate ~/Project root', async () => {
  const treeCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(project, treeCalls)({ params: { projectId: 'p' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 200);
  assert.deepEqual(treeCalls, [project]);
});

test('B-1669: ?partial=1 lists the lean tree with the truncation header', async () => {
  const treeCalls = [];
  const partialCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(project, treeCalls, partialCalls)(
    { params: { projectId: 'p' }, query: { partial: '1' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 200);
  assert.deepEqual(partialCalls, [project]);
  assert.deepEqual(treeCalls, []);
  assert.equal(res.headers['X-File-Tree-Truncated'], '1');
});

test('B-1669: only partial=1 selects the lean tree; other values keep the full tree', async () => {
  for (const partial of ['true', '0', ['1', '1']]) {
    const treeCalls = [];
    const partialCalls = [];
    const { res } = makeResponseDouble();
    await buildTreeHandler(project, treeCalls, partialCalls)(
      { params: { projectId: 'p' }, query: { partial }, user: { id: 1 } }, res);
    assert.deepEqual(treeCalls, [project], JSON.stringify(partial));
    assert.deepEqual(partialCalls, []);
  }
});

test('B-1669: a forbidden root is refused in partial mode too', async () => {
  const partialCalls = [];
  const { res, sent } = makeResponseDouble();
  await buildTreeHandler(fakeHome, [], partialCalls)(
    { params: { projectId: 'p' }, query: { partial: '1' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.deepEqual(partialCalls, []);
});

// ---------------------------------------------------------------------------
// GET /api/projects/:projectId/file (read)
// ---------------------------------------------------------------------------

function buildReadHandler(projectRoot) {
  return buildHandler("app.get('/api/projects/:projectId/file'", {
    isProjectVisible: () => true,
    coerceUserId: (id) => id,
    projectsDb: { getProjectPathById: async () => projectRoot },
    openReadableProjectFile,
    guardedFileText,
    sendNotARegularFile,
    isSecretFileConfirmed,
    sendSecretFileConfirmationRequired,
    sendSecretFileAdminOnly,
    roleSatisfies,
    auditSecretFileAccess: () => {},
    // B-1689: no sessionId here, so the file root is the project root.
    resolveFileRootOrRespond: (_req, _res, root) => ({
      root, overlay: false, sessionId: null, overlayId: null,
    }),
    rebaseRequestedPath,
    console: quiet,
  });
}

test('GET /file cannot read ~/.ssh through a home-rooted project', async () => {
  const { res, sent } = makeResponseDouble();
  await buildReadHandler(fakeHome)(
    { params: { projectId: 'p' }, query: { filePath: '.ssh/id_ed25519' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 403);
  assert.equal(JSON.stringify(sent[0].payload).includes('PRIVATE'), false);
});

test('GET /file still reads inside a legitimate project', async () => {
  const { res, sent } = makeResponseDouble();
  await buildReadHandler(project)(
    { params: { projectId: 'p' }, query: { filePath: 'README.md' }, user: { id: 1 } }, res);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.content, 'hello');
});

// ---------------------------------------------------------------------------
// GET /api/browse-filesystem and POST /api/create-folder
// ---------------------------------------------------------------------------

/** validateWorkspacePath fake: everything under the fake home is "valid". */
const acceptUnderHome = async (target) => ({ valid: true, resolvedPath: path.resolve(target) });

test('browse-filesystem refuses a hidden home entry and allows a normal folder', async () => {
  const listed = [];
  const handler = buildHandler("app.get('/api/browse-filesystem'", {
    console: quiet,
    WORKSPACES_ROOT: fakeHome,
    expandWorkspacePath: (p) => p,
    path,
    validateWorkspacePath: acceptUnderHome,
    isSecretPath,
    fs,
    fsPromises: fs.promises,
    getFileTree: async (dir) => { listed.push(dir); return []; },
    // ADR-233 member filtering is covered by workspace-browse-visibility.acceptance.test.ts.
    coerceUserId: () => null,
    isWorkspaceDirBrowsable: () => true,
    filterBrowsableWorkspaceDirs: (entries) => entries,
  });
  const secret = makeResponseDouble();
  await handler({ query: { path: path.join(fakeHome, '.ssh') } }, secret.res);
  assert.equal(secret.sent[0].status, 403);
  assert.deepEqual(listed, []);

  const normal = makeResponseDouble();
  await handler({ query: { path: path.join(fakeHome, 'Project') } }, normal.res);
  assert.equal(normal.sent[0].status, 200);
  assert.deepEqual(listed, [path.join(fakeHome, 'Project')]);
});

test('create-folder refuses to create inside a hidden home entry', async () => {
  const handler = buildHandler("app.post('/api/create-folder'", {
    console: quiet,
    expandWorkspacePath: (p) => p,
    path,
    validateWorkspacePath: acceptUnderHome,
    isSecretPath,
    pathHasGitDirSegment,
    fs,
    coerceUserId: () => null,
    isWorkspaceDirBrowsable: () => true,
    isFolderOpenForProject: () => true,
  });
  const target = path.join(fakeHome, '.ssh', 'planted');
  const refused = makeResponseDouble();
  await handler({ body: { path: target } }, refused.res);
  assert.equal(refused.sent[0].status, 403);
  assert.equal(fs.existsSync(target), false);

  const ok = makeResponseDouble();
  const allowed = path.join(fakeHome, 'Project', 'new-one');
  await handler({ body: { path: allowed } }, ok.res);
  assert.equal(ok.sent[0].status, 200);
  assert.equal(fs.existsSync(allowed), true);
});

test('B-1691 (qa F5): create-folder refuses a .git segment, lexically or through a symlink', async () => {
  const handler = buildHandler("app.post('/api/create-folder'", {
    console: quiet,
    expandWorkspacePath: (p) => p,
    path,
    // Mirrors validateWorkspacePath: resolvedPath is the real path.
    validateWorkspacePath: async (target) => {
      let probe = target;
      const tail = [];
      while (!fs.existsSync(probe)) { tail.unshift(path.basename(probe)); probe = path.dirname(probe); }
      return { valid: true, resolvedPath: path.join(fs.realpathSync(probe), ...tail) };
    },
    isSecretPath,
    pathHasGitDirSegment,
    fs,
    coerceUserId: () => null,
    isWorkspaceDirBrowsable: () => true,
    isFolderOpenForProject: () => true,
  });
  const repo = path.join(fakeHome, 'Project', 'repo');
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.symlinkSync(path.join(repo, '.git'), path.join(repo, 'gitlink'));
  for (const target of [
    path.join(repo, '.git', 'hooks', 'evil'), path.join(repo, '.GIT'), path.join(repo, 'gitlink', 'evil'),
  ]) {
    const refused = makeResponseDouble();
    await handler({ body: { path: target } }, refused.res);
    assert.equal(refused.sent[0].status, 403, target);
  }
  assert.equal(fs.existsSync(path.join(repo, '.git', 'hooks', 'evil')), false);
  assert.equal(fs.existsSync(path.join(repo, '.git', 'evil')), false);
  const ok = makeResponseDouble();
  await handler({ body: { path: path.join(repo, '.github') } }, ok.res);
  assert.equal(ok.sent[0].status, 200);
});
