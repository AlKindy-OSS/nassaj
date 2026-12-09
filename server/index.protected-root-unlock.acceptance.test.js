/**
 * T-2161 / ADR-244 acceptance, in the owner's terms: an admin who confirms
 * their identity may BROWSE (read only) a protected project root that holds
 * harness secrets (nassaj-core = ~/.claude) for ten minutes, on this device
 * session and this project only. Secret files stay closed.
 *
 * Real pieces: SQLite database, step-up verifier (password), audit log, the
 * unlock router, the access policy, the tree builders, the path guards and the
 * GET /files, GET /file, GET /files/content and PUT /file handlers EXTRACTED
 * from index.js (index.js boots at import, same harness as
 * index.session-overlay-files.test.js). Only the authenticated principal is
 * injected (as authenticateToken would leave it: a fresh users row, its auth
 * kind and its device-session binding), with a fake clock for the grant.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';

import express from 'express';
import mime from 'mime-types';

import {
  auditLogDb, closeConnection, getConnection, initializeDatabase, userDb,
} from './modules/database/index.js';
import { writeDisabledRecordOn } from './modules/database/repositories/sso-oidc-config.js';
import { hashPassword } from './services/password.service.js';
import {
  classifySecretPath, findForbiddenProjectRootReason, resetSecretPathGuardCache,
} from './shared/secret-path-guard.js';
import { isProjectSecretFileAt, isResolvedPathInsideRootReal, openReadableProjectFile } from './utils/path-guard.js';
import { buildProjectFileTreeResponse } from './utils/file-tree.js';
import { buildPartialProjectFileTreeResponse } from './utils/file-tree-partial.js';
import { guardedFileText, sendNotARegularFile } from './utils/guarded-file-text.js';
import { applyFileEtag, buildFileEtag } from './utils/file-etag.js';
import { applyRawFileResponseHeaders } from './utils/raw-file-response-headers.js';
import {
  SECRET_FILE_AUDIT_ACTION, SECRET_FILE_DENIED_AUDIT_ACTION, buildSecretFileAuditEntry, isSecretFileConfirmed,
  sendSecretFileAdminOnly, sendSecretFileConfirmationRequired, sendSecretFileTooLarge, shouldAuditSecretFileDenial,
} from './utils/secret-file-access.js';
import { roleSatisfies } from './middleware/auth.js';
import {
  OVERLAY_FILE_WRITE_AUDIT_ACTION, buildOverlayFileWriteAuditEntry, rebaseRequestedPath, resolveSessionFileRoot,
} from './services/session-file-root.js';
import { isShareableDocument, saveSharedDocumentAtomically } from './services/document-share-files.js';
import { createProtectedRootUnlockStore } from './services/protected-root-unlock.store.js';
import { createProtectedRootAccess, sendUncachedJson } from './services/protected-root-access.js';
import { createProtectedRootUnlockRouter } from './routes/protected-root-unlock.js';

const INDEX_SOURCE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js'), 'utf8');
const PASSWORD = 'correct horse battery staple';
const TEN_MINUTES = 10 * 60 * 1000;
const DAEMON_KEY = 'a8F3kQ9zR2mX7vL1pW4tY6uB0nC5dE8g';

// ---------------------------------------------------------------------------
// index.js extraction (same approach as index.session-overlay-files.test.js)
// ---------------------------------------------------------------------------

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

function evaluate(source, collaborators) {
  const names = Object.keys(collaborators);
  return new Function(...names, `return ${source};`)(...names.map((name) => collaborators[name]));
}

function extractFunction(signature, collaborators) {
  const at = INDEX_SOURCE.indexOf(signature);
  assert.notStrictEqual(at, -1, `${signature} not found in index.js`);
  return evaluate(`${signature}${sliceBalancedBlock(INDEX_SOURCE, at + signature.length)}`, collaborators);
}

function extractHandler(routeMarker, collaborators) {
  const at = INDEX_SOURCE.indexOf(routeMarker);
  assert.notStrictEqual(at, -1, `${routeMarker} not found in index.js`);
  const arrow = 'async (req, res) => {';
  const arrowAt = INDEX_SOURCE.indexOf(arrow, at);
  return evaluate(`async (req, res) => ${sliceBalancedBlock(INDEX_SOURCE, arrowAt + arrow.length - 1)}`,
    collaborators);
}

// ---------------------------------------------------------------------------
// Fixture: a home whose ~/.claude links to nassaj-core, as on the live host
// ---------------------------------------------------------------------------

let sandbox = '';
let home = '';
let coreRoot = '';
let appRoot = '';
let sshRoot = '';
let server;
let origin = '';
let nowMs = Date.now();
let auditFails = false;
let passwordHash = '';
let sequence = 0;
const saved = {};
const store = createProtectedRootUnlockStore({ now: () => nowMs });
const access = createProtectedRootAccess({ store, isPlatform: false });
const platformAccess = createProtectedRootAccess({ store, isPlatform: true });

const PROJECTS = () => ({ core: coreRoot, core2: coreRoot, app: appRoot, home, ssh: sshRoot });
const SESSIONS = () => ({ 'sess-core': { session_id: 'sess-core', project_path: coreRoot } });

function writeFixture() {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 't2161-unlock-')));
  home = path.join(sandbox, 'home');
  coreRoot = path.join(home, 'nassaj-core');
  appRoot = path.join(home, 'Project', 'app');
  sshRoot = path.join(home, '.ssh', 'keys');
  const files = {
    [path.join(coreRoot, 'CLAUDE.md')]: 'core rules',
    [path.join(coreRoot, 'hooks', 'guard.sh')]: 'echo guard',
    [path.join(coreRoot, '.credentials.json')]: '{"claudeAiOauth":"x"}',
    [path.join(coreRoot, 'projects', 'p1', 'session.jsonl')]: '{"transcript":true}',
    [path.join(coreRoot, 'daemon', 'control.key')]: DAEMON_KEY,
    [path.join(coreRoot, '.env')]: 'FEATURE_FLAG=on',
    [path.join(appRoot, 'README.md')]: 'app',
    [path.join(sshRoot, 'id_ed25519')]: 'PRIVATE',
  };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  fs.symlinkSync(coreRoot, path.join(home, '.claude'));
}

/** What authenticateToken leaves on the request, from test headers. */
function injectPrincipal(req, _res, next) {
  const row = userDb.getUserById(Number(req.get('x-user')));
  if (row) {
    req.user = { ...row, authenticationKind: req.get('x-kind') ?? 'session' };
    if (req.user.authenticationKind === 'device_session') req.user.deviceSessionId = req.get('x-device');
    else if (req.get('x-sid')) req.tokenSession = Object.freeze({ refreshSid: req.get('x-sid') });
  }
  next();
}

/** Real audit log, except recordStrict fails while `auditFails` is set. */
const audit = {
  record: (...args) => auditLogDb.record(...args),
  recordStrict: (...args) => {
    if (auditFails) throw new Error('disk full');
    auditLogDb.recordStrict(...args);
  },
};

function fileHandlers() {
  const projectsDb = {
    getProjectPathById: async (id) => PROJECTS()[id] ?? null,
    isProjectWritableByUser: () => true,
  };
  const auditCollaborators = {
    auditLogDb, coerceUserId: (id) => id, SECRET_FILE_AUDIT_ACTION, buildSecretFileAuditEntry,
    OVERLAY_FILE_WRITE_AUDIT_ACTION, buildOverlayFileWriteAuditEntry, SECRET_FILE_DENIED_AUDIT_ACTION,
    shouldAuditSecretFileDenial,
  };
  const common = {
    coerceUserId: (id) => id,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    isProjectVisible: () => true,
    projectsDb,
    protectedRootAccess: access,
    sendUncachedJson,
    isSecretFileConfirmed, sendSecretFileConfirmationRequired, sendSecretFileAdminOnly, sendSecretFileTooLarge,
    roleSatisfies, rebaseRequestedPath, path,
    resolveFileRootOrRespond: extractFunction(
      'function resolveFileRootOrRespond(req, res, projectRoot, sessionId, mode) ', {
        resolveSessionFileRoot, findForbiddenProjectRootReason, coerceUserId: (id) => id,
        protectedRootAccess: access,
        sessionsDb: { getSessionById: (id) => SESSIONS()[id] ?? null },
        isSessionAccessibleByUser: () => true,
        findSessionOverlayWorkspace: () => ({ cwd: path.join(coreRoot, '.git', 'overlay'), overlayId: 'o1' }),
      }),
    auditSecretFileAccess: extractFunction(
      'function auditSecretFileAccess(req, projectId, projectRoot, absolutePath, access, overlayScope = null) ',
      auditCollaborators),
    auditSecretFileDenied: extractFunction(
      'function auditSecretFileDenied(req, projectId, projectRoot, absolutePath, access, overlayScope = null) ',
      auditCollaborators),
  };
  return {
    tree: extractHandler("app.get('/api/projects/:projectId/files', authenticateToken", {
      ...common, fsPromises: fs.promises, findForbiddenProjectRootReason,
      buildProjectFileTreeResponse, buildPartialProjectFileTreeResponse,
    }),
    read: extractHandler("app.get('/api/projects/:projectId/file'", {
      ...common, openReadableProjectFile, guardedFileText, sendNotARegularFile,
    }),
    raw: extractHandler("app.get('/api/projects/:projectId/files/content'", {
      ...common, openReadableProjectFile, applyRawFileResponseHeaders, sendNotARegularFile, mime, applyFileEtag,
    }),
    save: extractHandler("app.put('/api/projects/:projectId/file'", {
      ...common, classifySecretPath, isShareableDocument, saveSharedDocumentAtomically, isProjectSecretFileAt,
      fsPromises: fs.promises,
      validatePathInProject: extractFunction(
        'function validatePathInProject(projectRoot, targetPath, { trustedOverlayRoot = false } = {}) ',
        { path, isResolvedPathInsideRootReal }),
    }),
  };
}

before(async () => {
  writeFixture();
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MULTI_ACCOUNT_SWITCHING']) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.MULTI_ACCOUNT_SWITCHING = 'false';
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  resetSecretPathGuardCache();
  assert.ok(process.env.DATABASE_PATH, 'Use the isolated node test runner');
  await initializeDatabase();
  writeDisabledRecordOn(getConnection(), 'owner', Date.now());
  passwordHash = await hashPassword(PASSWORD);

  const deps = {
    isProjectVisible: (id) => id !== 'hidden',
    coerceUserId: (id) => id,
    getProjectPathById: async (id) => PROJECTS()[id] ?? null,
    audit,
  };
  const handlers = fileHandlers();
  const app = express();
  app.use(express.json());
  app.use(injectPrincipal);
  app.use('/api/projects', createProtectedRootUnlockRouter({ ...deps, access }));
  app.use('/platform/api/projects', createProtectedRootUnlockRouter({ ...deps, access: platformAccess }));
  app.get('/api/projects/:projectId/files', handlers.tree);
  app.get('/api/projects/:projectId/file', handlers.read);
  app.get('/api/projects/:projectId/files/content', handlers.raw);
  app.put('/api/projects/:projectId/file', handlers.save);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  closeConnection();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function account(role) {
  return userDb.createUser(`t2161_${role}_${++sequence}`, passwordHash, role);
}

async function call(method, route, { user, sid = 'sid-a', kind, device, body, headers = {} } = {}) {
  const response = await fetch(`${origin}${route}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'acceptance-agent',
      'x-user': String(user.id),
      ...(sid ? { 'x-sid': sid } : {}),
      ...(kind ? { 'x-kind': kind } : {}),
      ...(device ? { 'x-device': device } : {}),
      ...headers,
    },
  });
  const text = await response.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* raw bytes */ }
  return { status: response.status, headers: response.headers, body: parsed };
}

const tree = (user, project = 'core', options = {}) =>
  call('GET', `/api/projects/${project}/files${options.partial ? '?partial=1' : ''}`, { user, ...options });
const readFile = (user, filePath, query = '', options = {}) =>
  call('GET', `/api/projects/core/file?filePath=${encodeURIComponent(filePath)}${query}`, { user, ...options });
const rawFile = (user, filePath, query = '', options = {}) =>
  call('GET', `/api/projects/core/files/content?path=${encodeURIComponent(filePath)}${query}`, { user, ...options });
const unlock = (user, stepUp, project = 'core', options = {}) =>
  call('POST', `/api/projects/${project}/protected-root/unlock`,
    { user, body: stepUp === undefined ? {} : { stepUp }, ...options });
const lock = (user, project = 'core', options = {}) =>
  call('DELETE', `/api/projects/${project}/protected-root/unlock`, { user, ...options });
const password = (value = PASSWORD) => ({ method: 'password', password: value });

function auditRows(action, userId) {
  return getConnection().prepare('SELECT * FROM audit_log WHERE action = ? AND user_id = ? ORDER BY id')
    .all(action, userId).map((row) => ({ ...row, metadata: JSON.parse(row.metadata ?? 'null') }));
}

function node(items, name) {
  return items.find((item) => item.name === name);
}

/** A fresh admin holding an unlock of `project` on binding sid-a. */
async function unlockedAdmin(project = 'core') {
  const admin = account('admin');
  const granted = await unlock(admin, password(), project);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  return admin;
}

// ---------------------------------------------------------------------------
// Acceptance
// ---------------------------------------------------------------------------

test('without an unlock an admin sees the refusal marked unlockable; a member and a home root do not', async () => {
  const admin = account('admin');
  const member = account('user');
  const refused = await tree(admin);
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body, {
    error: 'Project root is not allowed', code: 'PROJECT_ROOT_FORBIDDEN', reason: 'secret', unlockable: true,
  });
  assert.equal((await readFile(admin, 'CLAUDE.md')).body.unlockable, true);
  assert.equal((await tree(member)).body.unlockable, false);
  const homeRoot = await tree(admin, 'home');
  assert.deepEqual([homeRoot.status, homeRoot.body.reason, homeRoot.body.unlockable], [403, 'home', false]);
  assert.equal((await tree(admin, 'ssh')).body.unlockable, false, 'a root inside a secret location');
});

test('an admin confirms with the password and browses; service folders are listed locked and empty', async () => {
  const admin = account('admin');
  const ask = await unlock(admin);
  assert.equal(ask.status, 403);
  assert.deepEqual([ask.body.code, ask.body.methods], ['step_up_required', ['password']]);
  assert.equal(ask.headers.get('cache-control'), 'no-store');
  const wrong = await unlock(admin, password('not the password'));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'step_up_failed');
  assert.equal((await tree(admin)).status, 403, 'a failed confirmation unlocks nothing');

  const granted = await unlock(admin, password());
  assert.equal(granted.status, 200);
  assert.equal(granted.headers.get('cache-control'), 'no-store');
  assert.equal(Date.parse(granted.body.expiresAt), nowMs + TEN_MINUTES);

  for (const partial of [false, true]) {
    const listed = await tree(admin, 'core', { partial });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.equal(listed.headers.get('etag'), null);
    for (const name of ['projects', 'daemon']) {
      const locked = node(listed.body, name);
      assert.equal(locked.protected, true, `${name} is protected`);
      assert.equal(locked.children, undefined, `${name} is not descended`);
    }
    assert.equal(node(listed.body, '.credentials.json').protected, true);
    assert.equal(node(listed.body, 'CLAUDE.md').protected, undefined);
    assert.equal(node(node(listed.body, 'hooks').children, 'guard.sh').type, 'file');
    assert.equal(JSON.stringify(listed.body).includes('session.jsonl'), false);
  }

  const [row] = auditRows('protected_root_unlocked', admin.id);
  assert.deepEqual(row.metadata, { projectId: 'core', method: 'password', expiresAt: granted.body.expiresAt });
  assert.equal(row.ip_address !== null, true);
  assert.equal(row.user_agent, 'acceptance-agent');
  const [denied, ...more] = auditRows('protected_root_unlock_denied', admin.id);
  assert.deepEqual([denied.metadata.code, denied.metadata.method, more.length], ['step_up_failed', 'password', 0],
    'only the wrong password is a failure; the first evidence-less call is not');
});

test('service secrets stay closed inside an unlocked root, even with confirmSecret', async () => {
  const admin = await unlockedAdmin();
  for (const file of ['.credentials.json', 'daemon/control.key', 'projects/p1/session.jsonl']) {
    for (const fetchFile of [readFile, rawFile]) {
      const refused = await fetchFile(admin, file, '&confirmSecret=1');
      assert.equal(refused.status, 403, file);
      assert.equal(JSON.stringify(refused.body).includes(DAEMON_KEY), false);
    }
  }
});

test('a project secret (.env) still needs confirmSecret, then opens and is audited as protected-root', async () => {
  const admin = await unlockedAdmin();
  assert.equal((await readFile(admin, '.env')).status, 428);
  const opened = await readFile(admin, '.env', '&confirmSecret=1');
  assert.equal(opened.status, 200);
  assert.equal(opened.body.content, 'FEATURE_FLAG=on');
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  const [row] = auditRows(SECRET_FILE_AUDIT_ACTION, admin.id);
  assert.deepEqual(row.metadata, { projectId: 'core', path: '.env', access: 'read', protectedRoot: true });
});

test('ordinary files of an unlocked root are served uncached, with no ETag and never 304', async () => {
  const admin = await unlockedAdmin();
  const read = await readFile(admin, 'CLAUDE.md');
  assert.deepEqual([read.status, read.body.content], [200, 'core rules']);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.equal(read.headers.get('etag'), null);
  const stat = fs.statSync(path.join(coreRoot, 'CLAUDE.md'));
  const raw = await rawFile(admin, 'CLAUDE.md', '', { headers: { 'If-None-Match': buildFileEtag(stat) } });
  assert.deepEqual([raw.status, raw.body], [200, 'core rules']);
  assert.equal(raw.headers.get('cache-control'), 'no-store');
  assert.equal(raw.headers.get('etag'), null);
});

test('a member stays refused while an admin holds an unlock, and cannot unlock', async () => {
  await unlockedAdmin();
  const member = account('user');
  const refused = await tree(member);
  assert.deepEqual([refused.status, refused.body.unlockable], [403, false]);
  const denied = await unlock(member, password());
  assert.deepEqual([denied.status, denied.body.code], [403, 'protected_root_admin_only']);
  assert.equal(auditRows('protected_root_unlock_denied', member.id).length, 1);
  assert.equal(auditRows('protected_root_unlocked', member.id).length, 0);
});

test('the unlock ends ten minutes after the confirmation and is never extended', async () => {
  const start = nowMs;
  try {
    const admin = await unlockedAdmin();
    nowMs = start + TEN_MINUTES - 1000;
    assert.equal((await tree(admin)).status, 200, 'use near the end does not extend it');
    nowMs = start + TEN_MINUTES;
    assert.equal((await tree(admin)).status, 403);
    assert.equal((await readFile(admin, 'CLAUDE.md')).status, 403);
  } finally {
    nowMs = start;
  }
});

test('an unlock opens neither another project nor another device session', async () => {
  const admin = await unlockedAdmin();
  assert.equal((await tree(admin, 'core2')).status, 403, 'another project id on the same root');
  assert.equal((await tree(admin, 'core', { sid: 'sid-b' })).status, 403, 'another device session');
  assert.equal((await tree(admin, 'core', { sid: '', kind: 'device_session', device: 'dev-1' })).status, 403);
  const device = await unlock(admin, password(), 'core', { sid: '', kind: 'device_session', device: 'dev-1' });
  assert.equal(device.status, 200);
  assert.equal((await tree(admin, 'core', { sid: '', kind: 'device_session', device: 'dev-1' })).status, 200);
  assert.equal((await tree(admin, 'core', { sid: '', kind: 'device_session', device: 'dev-2' })).status, 403);
});

test('a home root, a root inside a secret location and an ordinary root answer 409', async () => {
  const admin = account('admin');
  for (const [project, reason] of [['home', 'home'], ['ssh', 'secret'], ['app', null]]) {
    const refused = await unlock(admin, password(), project);
    assert.deepEqual([refused.status, refused.body.code, refused.body.reason],
      [409, 'protected_root_not_unlockable', reason], project);
  }
  assert.equal((await unlock(admin, password(), 'hidden')).status, 404);
  assert.equal(auditRows('protected_root_unlocked', admin.id).length, 0);
});

test('a role downgrade while the unlock is live closes the root at once', async () => {
  const admin = await unlockedAdmin();
  getConnection().prepare('UPDATE users SET role = ? WHERE id = ?').run('user', admin.id);
  assert.equal((await tree(admin)).status, 403);
  assert.equal((await readFile(admin, 'CLAUDE.md')).status, 403);
});

test('no unlock is granted when its audit row cannot be written', async () => {
  const admin = account('admin');
  auditFails = true;
  try {
    const failed = await unlock(admin, password());
    assert.deepEqual([failed.status, failed.body.code], [500, 'protected_root_unlock_failed']);
  } finally {
    auditFails = false;
  }
  assert.equal((await tree(admin)).status, 403);
});

test('lock now ends the unlock and is audited', async () => {
  const admin = await unlockedAdmin();
  const locked = await lock(admin);
  assert.equal(locked.status, 204);
  assert.equal((await tree(admin)).status, 403);
  const [row] = auditRows('protected_root_locked', admin.id);
  assert.deepEqual(row.metadata, { projectId: 'core' });
});

test('writes and session overlays stay closed while the root is unlocked', async () => {
  const admin = await unlockedAdmin();
  const saved = await call('PUT', '/api/projects/core/file',
    { user: admin, body: { filePath: 'CLAUDE.md', content: 'tampered' } });
  assert.equal(saved.status, 403);
  assert.equal(fs.readFileSync(path.join(coreRoot, 'CLAUDE.md'), 'utf8'), 'core rules');
  assert.equal(isResolvedPathInsideRootReal(coreRoot, path.join(coreRoot, 'new.md')), false);
  const overlay = await readFile(admin, 'CLAUDE.md', '&sessionId=sess-core');
  assert.deepEqual([overlay.status, overlay.body.code, overlay.body.unlockable],
    [403, 'PROJECT_ROOT_FORBIDDEN', false]);
  assert.equal((await rawFile(admin, 'CLAUDE.md', '&sessionId=sess-core')).status, 403);
});

test('API-key and platform principals can neither unlock nor use an unlock', async () => {
  const admin = account('admin');
  const apiKey = await unlock(admin, password(), 'core', { kind: 'api_key' });
  assert.deepEqual([apiKey.status, apiKey.body.code], [403, 'protected_root_unlock_unavailable']);
  const platform = await call('POST', '/platform/api/projects/core/protected-root/unlock',
    { user: admin, body: { stepUp: password() } });
  assert.deepEqual([platform.status, platform.body.code], [403, 'protected_root_unlock_unavailable']);
  const noBinding = await unlock(admin, password(), 'core', { sid: '' });
  assert.deepEqual([noBinding.status, noBinding.body.code], [403, 'protected_root_unlock_unavailable']);
  await unlock(admin, password());
  assert.equal((await tree(admin, 'core', { kind: 'api_key' })).status, 403);
  assert.equal(auditRows('protected_root_unlocked', admin.id).length, 1);
});
