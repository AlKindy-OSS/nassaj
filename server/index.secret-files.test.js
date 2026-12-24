/**
 * Route-level wiring for secret files inside a visible project (B-1581,
 * B-1593). Same extraction harness as index.secret-roots.test.js: the REAL
 * handler source runs against the REAL guards with fake DB collaborators.
 *
 *   - Service secrets (the configured database, a harness transcript, any
 *     dotenv/SQLite file under a service root) are refused with 403 even when
 *     the request confirms.
 *   - A project `.env` or SQLite file answers 428 secret_file_confirmation_required
 *     unless the request carries the confirmation flag, then it is served (or
 *     saved) and audited without its content.
 *   - Normal files and the .env template read as before.
 *   - B-1825: a project secret file opens only for a platform owner/admin
 *     (after confirmation); an ordinary member gets 403 secret_file_admin_only
 *     even when confirming. A dotenv-like file (templates included) carrying a
 *     live credential, or any file carrying a private key, is a project secret.
 *
 * Fixtures live under /var/tmp with a throwaway $HOME, DATABASE_PATH,
 * CLAUDE_CONFIG_DIR and NASSAJ_SERVICE_SECRET_ROOTS.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

import { resetSecretPathGuardCache, classifySecretPath } from './shared/secret-path-guard.js';
import {
  DEPENDENCY_DIR_NAME, deletionRemovesProjectSecret, isProjectSecretFileAt, isResolvedPathInsideRootReal, openReadableProjectFile,
} from './utils/path-guard.js';
import { guardedFileText, sendNotARegularFile } from './utils/guarded-file-text.js';
import {
  SECRET_FILE_ADMIN_ONLY_CODE,
  SECRET_FILE_CONFIRMATION_CODE,
  SECRET_FILE_DENIED_AUDIT_ACTION,
  buildSecretFileAuditEntry,
  isSecretFileConfirmed,
  resetSecretFileDenialAudit,
  sendSecretFileAdminOnly,
  sendSecretFileConfirmationRequired,
  sendSecretFileTooLarge,
  shouldAuditSecretFileDenial,
} from './utils/secret-file-access.js';
import { roleSatisfies } from './middleware/auth.js';
import { applyFileEtag } from './utils/file-etag.js';
import { rebaseRequestedPath } from './services/session-file-root.js';

const INDEX_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js'),
  'utf8',
);

/** Slice the balanced `{...}` block that starts at the first `{` at/after `from`. */
function sliceBalancedBlock(source, from) {
  const start = source.indexOf('{', from);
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

/** Evaluates `source` as an expression with injected collaborators. */
function evaluate(source, collaborators) {
  const names = Object.keys(collaborators);
  const factory = new Function(...names, `return ${source};`);
  return factory(...names.map((name) => collaborators[name]));
}

/** Evaluates the real handler registered at `routeMarker` with injected collaborators. */
function buildHandler(routeMarker, collaborators) {
  const at = INDEX_SOURCE.indexOf(routeMarker);
  assert.notStrictEqual(at, -1, `${routeMarker} not found in index.js`);
  const arrow = 'async (req, res) => {';
  const arrowAt = INDEX_SOURCE.indexOf(arrow, at);
  return evaluate(`async (req, res) => ${sliceBalancedBlock(INDEX_SOURCE, arrowAt + arrow.length - 1)}`,
    collaborators);
}

/** The real top-level `function validatePathInProject(...)` from index.js. */
function buildValidatePathInProject() {
  const marker = 'function validatePathInProject(projectRoot, targetPath, { trustedOverlayRoot = false } = {}) ';
  const at = INDEX_SOURCE.indexOf(marker);
  assert.notStrictEqual(at, -1, 'validatePathInProject not found in index.js');
  return evaluate(`function validatePathInProject(projectRoot, targetPath, { trustedOverlayRoot = false } = {}) ${sliceBalancedBlock(INDEX_SOURCE, at + marker.length)}`,
    { path, isResolvedPathInsideRootReal });
}

/** Records the response; `pipe` targets collect streamed bytes. */
function makeResponseDouble() {
  const sent = [];
  const headers = {};
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    statusCode: 200,
    headersSent: false,
    chunks: [],
    headers,
    status(code) { res.statusCode = code; return res; },
    setHeader(name, value) { headers[name.toLowerCase()] = value; return res; },
    set(name, value) { headers[name.toLowerCase()] = value; return res; },
    json(payload) {
      res.headersSent = true;
      sent.push({ status: res.statusCode, payload });
      resolveDone();
      return res;
    },
    // Minimal writable surface for stream.pipe(res).
    on() { return res; }, once() { return res; }, emit() { return true; },
    removeListener() { return res; },
    write(chunk) { res.chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) {
      if (chunk) res.chunks.push(Buffer.from(chunk));
      sent.push({ status: res.statusCode, payload: Buffer.concat(res.chunks).toString() });
      resolveDone();
    },
  };
  return { res, sent, done };
}

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const member = { id: 2, role: 'user' };
const admin = { id: 1, role: 'admin' };
const owner = { id: 0, role: 'owner' };
/**
 * A GitHub-token-shaped value built at run time, so no credential-looking
 * literal lives in the repository (push protection, secret scanners).
 */
const FAKE_GITHUB_TOKEN = ['gh', 'o_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const FAKE_PRIVATE_KEY = ['-----BEGIN OPENSSH ', 'PRIVATE KEY-----\n',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW', '\n-----END OPENSSH ',
  'PRIVATE KEY-----\n'].join('');
/** Stand-in for the running process's JWT secret (set as process.env.JWT_SECRET). */
const LIVE_JWT = 'live-jwt-0123456789abcdef0123456789abcdef';

let sandbox = '';
let project = '';
let databasePath = '';
let core = '';
let install = '';
let audits = [];
const saved = {};

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'idx-secret-files-')));
  const home = path.join(sandbox, 'home');
  project = path.join(home, 'work', 'app');
  fs.mkdirSync(path.join(project, 'data'), { recursive: true });
  fs.writeFileSync(path.join(project, '.env'), 'JWT_SECRET=s3cret');
  fs.writeFileSync(path.join(project, '.env.example'), 'JWT_SECRET=');
  fs.writeFileSync(path.join(project, 'README.md'), 'hello');
  fs.writeFileSync(path.join(project, 'data', 'local.sqlite'), 'SQLite format 3\0 project db');
  databasePath = path.join(project, 'data', 'app.sqlite');
  fs.writeFileSync(databasePath, 'SQLite format 3\0 s3cret');
  fs.mkdirSync(path.join(project, '.backups'), { recursive: true });
  fs.writeFileSync(path.join(project, '.backups', 'db.pre-cutover.bak'), 'SQLite format 3\0 copy');
  // ~/.claude points into a registered checkout holding transcripts.
  core = path.join(home, 'governance-core');
  fs.mkdirSync(path.join(core, 'projects', '-x'), { recursive: true });
  fs.writeFileSync(path.join(core, 'projects', '-x', 'session.jsonl'), 'JWT_SECRET=s3cret');
  fs.writeFileSync(path.join(core, 'README.md'), 'governance');
  fs.symlinkSync(core, path.join(home, '.claude'));
  // The running service's install root, registered as a project.
  install = path.join(home, 'service-install');
  fs.mkdirSync(path.join(install, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(install, '.env'), 'JWT_SECRET=service-s3cret');
  fs.writeFileSync(path.join(install, 'backups', 'db.sqlite'), 'SQLite format 3\0 service');
  fs.writeFileSync(path.join(install, 'backups', 'renamed.bin'), 'SQLite format 3\0 service');
  fs.writeFileSync(path.join(install, 'README.md'), 'service readme');
  // Copies of the live service's secrets outside every service root (the dev
  // checkout case): a .env carrying the running JWT secret, an application
  // database copy and an SQLite WAL, all under project-looking names.
  fs.writeFileSync(path.join(project, '.env.rollback-1'), `PORT=1\nJWT_SECRET=${LIVE_JWT}\n`);
  fs.writeFileSync(path.join(project, 'notes-copy.txt'), `JWT_SECRET=${LIVE_JWT}\n`);
  fs.writeFileSync(path.join(project, '.backups', 'auth.db'), Buffer.concat([
    Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(84),
    Buffer.from('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT)'),
    Buffer.from('CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY)'),
  ]));
  fs.writeFileSync(path.join(project, 'data', 'other.db-wal'), Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0, 0, 1]));
  for (const key of ['HOME', 'DATABASE_PATH', 'CLAUDE_CONFIG_DIR', 'NASSAJ_SERVICE_SECRET_ROOTS', 'JWT_SECRET']) {
    saved[key] = process.env[key];
  }
  process.env.JWT_SECRET = LIVE_JWT;
  process.env.HOME = home;
  process.env.DATABASE_PATH = databasePath;
  process.env.NASSAJ_SERVICE_SECRET_ROOTS = install;
  delete process.env.CLAUDE_CONFIG_DIR;
  resetSecretPathGuardCache();
});

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

const auditSecretFileAccess = (_req, projectId, projectRoot, absolutePath, access) => {
  audits.push({ projectId, path: path.relative(projectRoot, absolutePath), access });
};

// B-1689: no sessionId in these requests, so the file root is the project root.
const projectRootOnly = (_req, _res, root) => ({
  root, overlay: false, sessionId: null, overlayId: null,
});
/** Denied-access audit rows written by the REAL auditSecretFileDenied from index.js. */
let deniedRows = [];

/** The real top-level `function <name>(...)` from index.js, evaluated with collaborators. */
function buildTopLevelFunction(signature, collaborators) {
  const at = INDEX_SOURCE.indexOf(signature);
  assert.notStrictEqual(at, -1, `${signature} not found in index.js`);
  return evaluate(`${signature}${sliceBalancedBlock(INDEX_SOURCE, at + signature.length)}`, collaborators);
}

const auditSecretFileDenied = buildTopLevelFunction(
  'function auditSecretFileDenied(req, projectId, projectRoot, absolutePath, access, overlayScope = null) ', {
    coerceUserId: (id) => id ?? null,
    shouldAuditSecretFileDenial,
    auditLogDb: { record: (action, entry) => deniedRows.push({ action, ...entry }) },
    SECRET_FILE_DENIED_AUDIT_ACTION,
    buildSecretFileAuditEntry,
  });

const secretCollaborators = {
  // ADR-282: no project lies inside these; that check has its own acceptance suite.
  refuseTargetWrite: () => false,
  isSecretFileConfirmed, sendSecretFileConfirmationRequired, sendSecretFileAdminOnly, roleSatisfies,
  sendSecretFileTooLarge, auditSecretFileDenied, isProjectSecretFileAt, deletionRemovesProjectSecret,
  DEPENDENCY_DIR_NAME, path,
  auditSecretFileAccess,
  resolveFileRootOrRespond: projectRootOnly, rebaseRequestedPath,
};

function readHandler(root = project) {
  return buildHandler("app.get('/api/projects/:projectId/file'", {
    isProjectVisible: () => true,
    coerceUserId: (id) => id,
    projectsDb: { getProjectPathById: async () => root },
    openReadableProjectFile,
    guardedFileText,
    sendNotARegularFile,
    console: quiet,
    ...secretCollaborators,
  });
}

function rawHandler(root = project, { visible = true } = {}) {
  return buildHandler("app.get('/api/projects/:projectId/files/content'", {
    isProjectVisible: () => visible,
    coerceUserId: (id) => id,
    projectsDb: { getProjectPathById: async () => root },
    openReadableProjectFile,
    applyRawFileResponseHeaders: () => {},
    sendNotARegularFile,
    mime: { lookup: () => 'text/plain' },
    applyFileEtag,
    console: quiet,
    ...secretCollaborators,
  });
}

function saveHandler(root = project) {
  return buildHandler("app.put('/api/projects/:projectId/file'", {
    coerceUserId: (id) => id,
    projectsDb: { isProjectWritableByUser: () => true, getProjectPathById: async () => root },
    validatePathInProject: buildValidatePathInProject(),
    classifySecretPath,
    isShareableDocument: () => false,
    saveSharedDocumentAtomically: async () => {},
    fsPromises: fs.promises,
    path,
    console: quiet,
    ...secretCollaborators,
  });
}

async function read(filePath, { root = project, confirm = false, user = admin } = {}) {
  const { res, sent } = makeResponseDouble();
  const query = confirm ? { filePath, confirmSecret: '1' } : { filePath };
  await readHandler(root)({ params: { projectId: 'p' }, query, user }, res);
  return { ...sent[0], headers: res.headers };
}

test('GET /file asks for confirmation on a project .env and serves it once confirmed', async () => {
  audits = [];
  for (const filePath of ['.env', 'data/local.sqlite', '.backups/db.pre-cutover.bak']) {
    const asked = await read(filePath);
    assert.equal(asked.status, 428, filePath);
    assert.equal(asked.payload.code, SECRET_FILE_CONFIRMATION_CODE, filePath);
    assert.equal(JSON.stringify(asked.payload).includes('s3cret'), false, filePath);
  }
  assert.deepEqual(audits, [], 'nothing is audited before confirmation');

  const confirmed = await read('.env', { confirm: true });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.payload.content, 'JWT_SECRET=s3cret');
  assert.equal(confirmed.headers['cache-control'], 'no-store');
  assert.deepEqual(audits, [{ projectId: 'p', path: '.env', access: 'read' }]);

  const copy = await read('.backups/db.pre-cutover.bak', { confirm: true });
  assert.equal(copy.status, 200, 'a project SQLite copy is a project file');
});

test('GET /file never serves service secrets, even with confirmation', async () => {
  audits = [];
  for (const [root, filePath] of [[project, 'data/app.sqlite'], [project, databasePath],
    [install, '.env'], [install, 'backups/db.sqlite'], [install, 'backups/renamed.bin'],
    [core, 'projects/-x/session.jsonl']]) {
    for (const confirm of [false, true]) {
      const refused = await read(filePath, { root, confirm });
      assert.equal(refused.status, 403, `${filePath} confirm=${confirm}`);
      assert.equal(JSON.stringify(refused.payload).includes('s3cret'), false, filePath);
    }
  }
  assert.deepEqual(audits, []);
  assert.equal((await read('README.md', { root: install })).status, 200, 'other install files still read');
});

test('copies of the live secrets outside the service roots are 403 even when confirmed', async () => {
  audits = [];
  for (const filePath of ['.env.rollback-1', 'notes-copy.txt', '.backups/auth.db', 'data/other.db-wal']) {
    for (const confirm of [false, true]) {
      const refused = await read(filePath, { confirm });
      assert.equal(refused.status, 403, `${filePath} confirm=${confirm}`);
      assert.equal(JSON.stringify(refused.payload).includes(LIVE_JWT), false, filePath);
    }
    const raw = makeResponseDouble();
    await rawHandler()({ params: { projectId: 'p' }, query: { path: filePath, confirmSecret: '1' }, user: member },
      raw.res);
    assert.equal(raw.sent[0].status, 403, `raw ${filePath}`);
  }
  assert.deepEqual(audits, []);
});

test('GET /file still reads a normal file and the .env template without confirmation', async () => {
  for (const [filePath, content] of [['README.md', 'hello'], ['.env.example', 'JWT_SECRET=']]) {
    const ok = await read(filePath);
    assert.equal(ok.status, 200, filePath);
    assert.equal(ok.payload.content, content);
  }
  const docs = await read('README.md', { root: core });
  assert.equal(docs.payload.content, 'governance');
});

test('GET /files/content follows the same confirmation contract', async () => {
  audits = [];
  const asked = makeResponseDouble();
  await rawHandler()({ params: { projectId: 'p' }, query: { path: '.env' }, user: admin }, asked.res);
  assert.equal(asked.sent[0].status, 428);

  const streamed = makeResponseDouble();
  await rawHandler()({ params: { projectId: 'p' }, query: { path: '.env', confirmSecret: 'true' }, user: admin },
    streamed.res);
  await streamed.done;
  assert.equal(streamed.sent[0].payload, 'JWT_SECRET=s3cret');
  assert.deepEqual(audits, [{ projectId: 'p', path: '.env', access: 'download' }]);

  for (const filePath of ['data/app.sqlite']) {
    const refused = makeResponseDouble();
    await rawHandler()({ params: { projectId: 'p' }, query: { path: filePath, confirmSecret: '1' }, user: member },
      refused.res);
    assert.equal(refused.sent[0].status, 403, filePath);
  }
  const normal = makeResponseDouble();
  await rawHandler()({ params: { projectId: 'p' }, query: { path: 'README.md' }, user: member }, normal.res);
  await normal.done;
  assert.equal(normal.sent[0].payload, 'hello');
});

test('PUT /file saves a project .env only with confirmation and refuses service secrets', async () => {
  audits = [];
  const save = async (root, filePath, body) => {
    const { res, sent } = makeResponseDouble();
    await saveHandler(root)({ params: { projectId: 'p' }, body: { filePath, ...body }, user: admin }, res);
    return sent[0];
  };

  const asked = await save(project, '.env', { content: 'JWT_SECRET=new' });
  assert.equal(asked.status, 428);
  assert.equal(fs.readFileSync(path.join(project, '.env'), 'utf8'), 'JWT_SECRET=s3cret', 'unchanged');

  const saved200 = await save(project, '.env', { content: 'JWT_SECRET=new', confirmSecret: true });
  assert.equal(saved200.status, 200);
  assert.equal(fs.readFileSync(path.join(project, '.env'), 'utf8'), 'JWT_SECRET=new');
  assert.deepEqual(audits, [{ projectId: 'p', path: '.env', access: 'save' }]);

  for (const [root, filePath] of [[install, '.env'], [project, 'data/app.sqlite']]) {
    const refused = await save(root, filePath, { content: 'x', confirmSecret: true });
    assert.equal(refused.status, 403, filePath);
  }
  assert.equal(fs.readFileSync(path.join(install, '.env'), 'utf8'), 'JWT_SECRET=service-s3cret');

  const normal = await save(project, 'README.md', { content: 'changed' });
  assert.equal(normal.status, 200, 'normal files need no confirmation');
});

/** Writes the B-1825 fixtures inside the visible project (idempotent). */
function writeAdminOnlyFixtures() {
  const write = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    fs.writeFileSync(path.join(project, relative), content);
  };
  write('.env.bak-20260905-boot-b', `PORT=3001\nGITHUB_OAUTH_TOKEN=${FAKE_GITHUB_TOKEN}\n`);
  write('config/nested/.ENV.Local', 'API_URL=https://example.test\n');
  write('templates/.env.example', 'GITHUB_TOKEN=ghp_your_token_here\nOPENAI_API_KEY=sk-your-key\n');
  write('leaky/.env.example', `GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}\n`);
  write('deploy/id_deploy', FAKE_PRIVATE_KEY);
  const link = path.join(project, 'env-link.txt');
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(project, '.env.bak-20260905-boot-b'), link);
}

/** Reads `filePath` through the raw endpoint as `user`. */
async function rawRead(filePath, { confirm = false, user = admin } = {}) {
  const raw = makeResponseDouble();
  const query = confirm ? { path: filePath, confirmSecret: '1' } : { path: filePath };
  await rawHandler()({ params: { projectId: 'p' }, query, user }, raw.res);
  await raw.done;
  return { ...raw.sent[0], headers: raw.res.headers };
}

const ADMIN_ONLY_FILES = ['.env.bak-20260905-boot-b', 'config/nested/.ENV.Local', 'leaky/.env.example',
  'deploy/id_deploy', 'env-link.txt', '.env', 'data/local.sqlite'];

test('B-1825 acceptance: an ordinary member cannot open .env.bak holding a GitHub token, even after '
  + 'confirming; an admin can', async () => {
  writeAdminOnlyFixtures();
  audits = [];
  for (const confirm of [false, true]) {
    const refused = await read('.env.bak-20260905-boot-b', { confirm, user: member });
    assert.equal(refused.status, 403, `member confirm=${confirm}`);
    assert.equal(refused.payload.code, SECRET_FILE_ADMIN_ONLY_CODE);
    assert.equal(JSON.stringify(refused.payload).includes(FAKE_GITHUB_TOKEN), false);
    assert.equal(refused.headers['cache-control'], 'no-store');
  }
  assert.deepEqual(audits, [], 'a refused member read is never audited as an access');

  const asked = await read('.env.bak-20260905-boot-b', { user: admin });
  assert.equal(asked.status, 428, 'an admin still confirms first');
  const opened = await read('.env.bak-20260905-boot-b', { confirm: true, user: admin });
  assert.equal(opened.status, 200);
  assert.equal(opened.payload.content.includes(FAKE_GITHUB_TOKEN), true);
  assert.equal(opened.headers['cache-control'], 'no-store');
  assert.deepEqual(audits, [{ projectId: 'p', path: '.env.bak-20260905-boot-b', access: 'read' }]);

  const ownerRead = await read('.env.bak-20260905-boot-b', { confirm: true, user: owner });
  assert.equal(ownerRead.status, 200, 'the platform owner passes like an admin');
});

test('B-1825: every project secret file is admin-only for members on /file and /files/content', async () => {
  writeAdminOnlyFixtures();
  audits = [];
  for (const filePath of ADMIN_ONLY_FILES) {
    for (const confirm of [false, true]) {
      const viaFile = await read(filePath, { confirm, user: member });
      assert.equal(viaFile.status, 403, `/file ${filePath} confirm=${confirm}`);
      assert.equal(viaFile.payload.code, SECRET_FILE_ADMIN_ONLY_CODE, filePath);
      const viaRaw = await rawRead(filePath, { confirm, user: member });
      assert.equal(viaRaw.status, 403, `/files/content ${filePath} confirm=${confirm}`);
      assert.equal(viaRaw.payload.code, SECRET_FILE_ADMIN_ONLY_CODE, filePath);
    }
    const adminRaw = await rawRead(filePath, { confirm: true, user: admin });
    assert.equal(adminRaw.status, 200, `admin /files/content ${filePath}`);
    assert.equal(adminRaw.headers['cache-control'], 'no-store', filePath);
  }
  // A missing or unknown role is never treated as an admin (fail closed).
  for (const user of [{ id: 9 }, { id: 9, role: 'superuser' }, null]) {
    const refused = await read('.env', { confirm: true, user });
    assert.equal(refused.status, 403, JSON.stringify(user));
  }
  assert.equal(audits.every((entry) => entry.access === 'download'), true, 'only admin reads are audited');
});

test('B-1825: a .env template with placeholders stays readable by members', async () => {
  writeAdminOnlyFixtures();
  for (const filePath of ['templates/.env.example', '.env.example', 'README.md']) {
    const ok = await read(filePath, { user: member });
    assert.equal(ok.status, 200, filePath);
  }
});

function renameHandler(root = project) {
  return buildHandler("app.put('/api/projects/:projectId/files/rename'", {
    coerceUserId: (id) => id,
    projectsDb: { isProjectWritableByUser: () => true, getProjectPathById: async () => root },
    validateFilename: (name) => ({ valid: typeof name === 'string' && name.length > 0 && !name.includes('/') }),
    validatePathInProject: buildValidatePathInProject(),
    classifySecretPath,
    fsPromises: fs.promises,
    path,
    console: quiet,
    ...secretCollaborators,
  });
}

async function rename(oldPath, newName, user) {
  const { res, sent } = makeResponseDouble();
  await renameHandler()({ params: { projectId: 'p' }, body: { oldPath, newName }, user }, res);
  return sent[0];
}

/** Writes `content` at `relative` inside the project. */
function put(relative, content) {
  fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
  fs.writeFileSync(path.join(project, relative), content);
}

test('B-1825 CRIT-1: a member cannot rename a secret file to an innocent name and then read it', async () => {
  writeAdminOnlyFixtures();
  deniedRows = [];
  resetSecretFileDenialAudit();
  put('rename/.env.bak-copy', 'JWT_SECRET=plain-but-secret\n');
  put('rename/holds-token.txt', `T=${FAKE_GITHUB_TOKEN}\n`);
  put('rename/plain.txt', 'hello\n');
  for (const [oldPath, newName] of [['rename/.env.bak-copy', 'notes.txt'], ['rename/holds-token.txt', 'other.txt'],
    ['rename/plain.txt', '.env.local'], ['rename/plain.txt', 'app.env.bak']]) {
    const refused = await rename(oldPath, newName, member);
    assert.equal(refused.status, 403, `${oldPath} -> ${newName}`);
    assert.equal(refused.payload.code, SECRET_FILE_ADMIN_ONLY_CODE);
    assert.equal(fs.existsSync(path.join(project, oldPath)), true, 'nothing was renamed');
  }
  const after = await read('rename/notes.txt', { user: member });
  assert.equal(after.status, 404, 'the innocent name never came to exist');

  const renamed = await rename('rename/.env.bak-copy', 'notes.txt', admin);
  assert.equal(renamed.status, 200, 'an admin may rename it');
  const plainRename = await rename('rename/plain.txt', 'still-plain.txt', member);
  assert.equal(plainRename.status, 200, 'ordinary renames are untouched');
});

test('B-1825 CRIT-1: a member cannot save over a project secret file, even confirmed', async () => {
  writeAdminOnlyFixtures();
  put('save/holds-token.txt', `T=${FAKE_GITHUB_TOKEN}\n`);
  for (const filePath of ['.env', 'save/holds-token.txt']) {
    const before = fs.readFileSync(path.join(project, filePath), 'utf8');
    const { res, sent } = makeResponseDouble();
    await saveHandler()({ params: { projectId: 'p' }, body: { filePath, content: 'x', confirmSecret: true }, user: member },
      res);
    assert.equal(sent[0].status, 403, filePath);
    assert.equal(sent[0].payload.code, SECRET_FILE_ADMIN_ONLY_CODE, filePath);
    assert.equal(fs.readFileSync(path.join(project, filePath), 'utf8'), before, `${filePath} unchanged`);
  }
});

test('B-1825 CRIT-2: any file holding a token, and trailing-space dotenv names, are admin-only', async () => {
  writeAdminOnlyFixtures();
  put('config/settings.json', `{"token": "${FAKE_GITHUB_TOKEN}"}\n`);
  put('.env ', 'API=1\n');
  put('keys/deploy.txt', FAKE_PRIVATE_KEY);
  for (const filePath of ['config/settings.json', '.env ', 'keys/deploy.txt']) {
    const viaFile = await read(filePath, { confirm: true, user: member });
    assert.equal(viaFile.status, 403, filePath);
    assert.equal(viaFile.payload.code, SECRET_FILE_ADMIN_ONLY_CODE, filePath);
    const viaRaw = await rawRead(filePath, { confirm: true, user: member });
    assert.equal(viaRaw.status, 403, `raw ${filePath}`);
    assert.equal((await read(filePath, { confirm: true, user: admin })).status, 200, `admin ${filePath}`);
  }
});

test('B-1825 IMP-4: a refused member access is audited once a minute, without content', async () => {
  writeAdminOnlyFixtures();
  deniedRows = [];
  resetSecretFileDenialAudit();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await read('.env.bak-20260905-boot-b', { confirm: true, user: member });
  }
  await rawRead('.env.bak-20260905-boot-b', { user: member });
  assert.equal(deniedRows.length, 2, 'one read line and one download line');
  assert.deepEqual(deniedRows.map((row) => [row.action, row.userId, row.metadata.path, row.metadata.access]), [
    [SECRET_FILE_DENIED_AUDIT_ACTION, 2, '.env.bak-20260905-boot-b', 'read'],
    [SECRET_FILE_DENIED_AUDIT_ACTION, 2, '.env.bak-20260905-boot-b', 'download'],
  ]);
  const serialized = JSON.stringify(deniedRows);
  assert.equal(serialized.includes(FAKE_GITHUB_TOKEN), false, 'no content in the audit line');
  assert.equal(serialized.includes('GITHUB_OAUTH_TOKEN'), false, 'no content in the audit line');
  assert.equal(shouldAuditSecretFileDenial('k', 0), true);
  assert.equal(shouldAuditSecretFileDenial('k', 59_999), false);
  assert.equal(shouldAuditSecretFileDenial('k', 60_000), true);
});

/** One raw read with request headers; returns status, payload and response headers. */
async function rawConditional(filePath, headers, { visible = true, confirm = false, user = admin } = {}) {
  const raw = makeResponseDouble();
  const query = confirm ? { path: filePath, confirmSecret: '1' } : { path: filePath };
  await rawHandler(project, { visible })({ params: { projectId: 'p' }, query, headers, user }, raw.res);
  await raw.done;
  return { ...raw.sent[0], headers: raw.res.headers };
}

test('live preview: /files/content answers 304 to a matching If-None-Match, 200 with a new ETag after a change',
  async () => {
    const readme = path.join(project, 'README.md');
    fs.writeFileSync(readme, 'hello');
    const first = await rawConditional('README.md', {});
    assert.equal(first.status, 200);
    assert.equal(first.payload, 'hello');
    assert.match(first.headers.etag, /^W\/"5-\d+"$/);
    assert.equal(first.headers['cache-control'], 'no-cache');

    const unchanged = await rawConditional('README.md', { 'if-none-match': first.headers.etag });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.payload, '', '304 carries no body');

    fs.writeFileSync(readme, 'hello, world');
    const changed = await rawConditional('README.md', { 'if-none-match': first.headers.etag });
    assert.equal(changed.status, 200);
    assert.equal(changed.payload, 'hello, world');
    assert.notEqual(changed.headers.etag, first.headers.etag);
    fs.writeFileSync(readme, 'hello');
  });

test('live preview: a conditional request never bypasses visibility, path or secret guards', async () => {
  const hidden = await rawConditional('README.md', { 'if-none-match': '*' }, { visible: false });
  assert.equal(hidden.status, 404, 'invisible project stays 404');
  assert.equal(hidden.headers.etag, undefined, 'no ETag leaks for an invisible project');

  const missing = await rawConditional('no-such-file.md', { 'if-none-match': '*' });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.etag, undefined);

  const unconfirmed = await rawConditional('.env', { 'if-none-match': '*' });
  assert.equal(unconfirmed.status, 428, 'a secret still needs confirmation');
  assert.equal(unconfirmed.headers.etag, undefined);

  const secret = await rawConditional('.env', { 'if-none-match': '*' }, { confirm: true });
  assert.equal(secret.status, 200, 'secret files are never answered with 304');
  assert.equal(secret.headers.etag, undefined, 'secret files carry no ETag');
  assert.equal(secret.headers['cache-control'], 'no-store');
});

// ── B-1581 / B-1507 acceptance (owner terms) ─────────────────────────────────
// "A project member who is not an owner/admin can never read the project's
// secret files through any project file endpoint, whatever the name, link or
// path trick; the owner/admin still can (after confirming)."

/** DER-encoded (unarmoured) private key bytes: no PEM line for a content scan to find. */
const DER_KEY_BYTES = Buffer.from([0x30, 0x82, 0x04, 0xa4, 0x02, 0x01, 0x00, 0x02, 0x82, 0x01, 0x01, 0x00, 0xc3]);
/** A PuTTY private key file: its own text format, no PEM armour. */
const PUTTY_KEY = 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\nAAAAIQ\n';

/** Writes the B-1581 fixtures under `b1581/` (idempotent). */
function writeB1581Fixtures() {
  const base = path.join(project, 'b1581');
  const write = (relative, content) => {
    fs.mkdirSync(path.dirname(path.join(base, relative)), { recursive: true });
    fs.writeFileSync(path.join(base, relative), content);
  };
  write('.env', 'DB_PASSWORD=hunter2\n');
  write('.env.bak', 'DB_PASSWORD=hunter2\n');
  write('.env.production', 'DB_PASSWORD=hunter2\n');
  write('keys/server.key', DER_KEY_BYTES);
  write('keys/tls.pem', DER_KEY_BYTES);
  write('keys/id_rsa', DER_KEY_BYTES);
  write('keys/id_ed25519', PUTTY_KEY);
  write('keys/deploy.ppk', PUTTY_KEY);
  write('keys/client.p12', DER_KEY_BYTES);
  write('keys/id_rsa.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI public@host\n');
  write('data/app.db', Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(16)]));
  write('data/app.db-wal', Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0, 0, 1]));
  write('data/app.db-shm', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
  write('README.md', 'public readme\n');
  const link = path.join(base, 'docs', 'notes.txt');
  if (!fs.existsSync(link)) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(base, '.env.bak'), link);
  }
}

const B1581_SECRET_PATHS = ['.env', '.env.bak', '.env.production', 'keys/server.key', 'keys/tls.pem',
  'keys/id_rsa', 'keys/id_ed25519', 'keys/deploy.ppk', 'keys/client.p12', 'data/app.db',
  'data/app.db-wal', 'data/app.db-shm', 'docs/notes.txt', 'sub/../.env.bak', './.env.bak']
  .map((relative) => `b1581/${relative}`);

test('B-1581 acceptance: a member gets 403 for every project secret file on /file and /files/content',
  async () => {
    writeB1581Fixtures();
    const paths = [...B1581_SECRET_PATHS, path.join(project, 'b1581', '.env.bak')];
    for (const filePath of paths) {
      for (const confirm of [false, true]) {
        for (const via of [read, rawRead]) {
          const refused = await via(filePath, { confirm, user: member });
          assert.equal(refused.status, 403, `${via.name} ${filePath} confirm=${confirm}`);
          assert.equal(JSON.stringify(refused.payload).includes('hunter2'), false, filePath);
          assert.equal(JSON.stringify(refused.payload).includes('PuTTY'), false, filePath);
        }
      }
    }
  });

test('B-1581 acceptance: the admin and the owner still open a project secret file after confirming',
  async () => {
    writeB1581Fixtures();
    for (const user of [admin, owner]) {
      assert.equal((await read('b1581/.env.bak', { user })).status, 428, 'confirmation first');
      const opened = await read('b1581/.env.bak', { confirm: true, user });
      assert.equal(opened.status, 200);
      assert.equal(opened.payload.content, 'DB_PASSWORD=hunter2\n');
      assert.equal((await rawRead('b1581/keys/server.key', { confirm: true, user })).status, 200);
    }
  });

test('B-1581: a member still reads ordinary files and public key halves', async () => {
  writeB1581Fixtures();
  for (const filePath of ['b1581/README.md', 'b1581/keys/id_rsa.pub']) {
    assert.equal((await read(filePath, { user: member })).status, 200, filePath);
  }
});

function deleteHandler(root = project) {
  return buildHandler("app.delete('/api/projects/:projectId/files'", {
    coerceUserId: (id) => id,
    projectsDb: { isProjectWritableByUser: () => true, getProjectPathById: async () => root },
    validatePathInProject: buildValidatePathInProject(),
    fsPromises: fs.promises,
    console: quiet,
    ...secretCollaborators,
  });
}

async function remove(targetPath, user) {
  const { res, sent } = makeResponseDouble();
  await deleteHandler()({ params: { projectId: 'p' }, body: { path: targetPath }, user, ip: '10.0.0.1' }, res);
  return sent[0];
}

test('B-2125 acceptance: a member cannot delete a project secret file, nor a folder holding one', async () => {
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
    fs.writeFileSync(path.join(project, name), text);
  };
  resetSecretFileDenialAudit();
  deniedRows = [];
  put('remove/deep/er/.env', 'JWT_SECRET=plain-but-secret\n');
  put('remove/holds-token.txt', `T=${FAKE_GITHUB_TOKEN}\n`);
  for (const target of ['remove/deep/er/.env', 'remove/holds-token.txt', 'remove/deep', 'remove']) {
    const refused = await remove(target, member);
    assert.equal(refused.status, 403, target);
    assert.equal(refused.payload.code, SECRET_FILE_ADMIN_ONLY_CODE, target);
    assert.equal(fs.existsSync(path.join(project, target)), true, `${target} was kept`);
  }
  assert.equal(deniedRows.length, 4);
  assert.equal(deniedRows[0].metadata.access, 'delete');

  assert.equal((await remove('remove/deep/er/.env', admin)).status, 200, 'an admin may delete it');
  assert.equal((await remove('remove', owner)).status, 200, 'an owner may delete the folder');
  assert.equal(fs.existsSync(path.join(project, 'remove')), false);
});

test('B-2125: a member still deletes ordinary files and folders, dependencies and links', async () => {
  const target = path.join(project, 'plain');
  fs.mkdirSync(path.join(target, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(target, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(target, '.env.example'), 'JWT_SECRET=');
  fs.writeFileSync(path.join(target, 'node_modules', 'pkg', '.env'), 'SHIPPED=1');
  fs.symlinkSync(target, path.join(target, 'loop'));
  fs.writeFileSync(path.join(target, 'Thumbs.db'), 'thumbnails');
  assert.equal((await remove('plain/a.txt', member)).status, 200);
  assert.equal((await remove('plain/node_modules', member)).status, 200, 'installed packages may go');
  fs.mkdirSync(path.join(target, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(target, 'node_modules', 'pkg', '.env'), 'SHIPPED=1');
  assert.equal((await remove('plain', member)).status, 200, 'a package-shipped .env does not block');
  assert.equal(fs.existsSync(target), false);
});

test('B-2125: a member cannot hide a secret folder as node_modules and then delete it', async () => {
  fs.mkdirSync(path.join(project, 'hide', 'api'), { recursive: true });
  fs.writeFileSync(path.join(project, 'hide', 'api', '.env'), 'JWT_SECRET=plain-but-secret');
  const refused = await rename('hide/api', 'node_modules', member);
  assert.equal(refused.status, 403);
  assert.equal(refused.payload.code, SECRET_FILE_ADMIN_ONLY_CODE);
  assert.equal((await rename('hide/api', 'server', member)).status, 200, 'other folder renames still work');
  assert.equal((await remove('hide', member)).status, 403);
});

test('B-2125: a folder that cannot be read is not deleted by a member', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads every folder');
  const locked = path.join(project, 'locked', 'inner');
  fs.mkdirSync(locked, { recursive: true, mode: 0o700 });
  fs.chmodSync(locked, 0o000);
  t.after(() => fs.chmodSync(locked, 0o700));
  assert.equal((await remove('locked', member)).status, 403);
});
