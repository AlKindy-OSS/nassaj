/**
 * T-2161 (ADR-244): the unlock grant store and the per-request access policy.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { resetSecretPathGuardCache } from '../shared/secret-path-guard.js';
import { PROTECTED_ROOT_UNLOCK_TTL_MS, createProtectedRootUnlockStore } from './protected-root-unlock.store.js';
import { createProtectedRootAccess, sendUncachedJson } from './protected-root-access.js';
import { OIDC_GRANT_AUDIENCES, STEP_UP_AUDIENCES } from './step-up-audiences.js';

let sandbox = '';
let home = '';
let core = '';
let savedHome;

before(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'root-access-')));
  home = path.join(sandbox, 'home');
  core = path.join(home, 'nassaj-core');
  fs.mkdirSync(core, { recursive: true });
  fs.writeFileSync(path.join(core, '.credentials.json'), '{}');
  fs.symlinkSync(core, path.join(home, '.claude'));
  savedHome = process.env.HOME;
  process.env.HOME = home;
  resetSecretPathGuardCache();
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  resetSecretPathGuardCache();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

const admin = (extra = {}) => ({
  user: { id: 5, role: 'admin', authenticationKind: 'session' },
  tokenSession: { refreshSid: 'sid-1' },
  ...extra,
});

test('the unlock lives ten minutes, is never extended by use, and can be revoked', () => {
  assert.equal(PROTECTED_ROOT_UNLOCK_TTL_MS, 10 * 60 * 1000);
  let now = 1_000_000;
  const store = createProtectedRootUnlockStore({ now: () => now });
  const expiresAt = store.expiryFromNow();
  store.set('k', expiresAt);
  now += PROTECTED_ROOT_UNLOCK_TTL_MS - 1;
  assert.equal(store.has('k'), true);
  assert.equal(store.has('k'), true, 'checking twice does not move the expiry');
  now += 1;
  assert.equal(store.has('k'), false);
  store.set('k', store.expiryFromNow());
  assert.equal(store.revoke('k'), true);
  assert.equal(store.revoke('k'), false);
  assert.equal(store.has('other'), false);
});

test('a grant binds user, device session and project', () => {
  const store = createProtectedRootUnlockStore();
  const access = createProtectedRootAccess({ store, isPlatform: false });
  assert.equal(access.grantKey(admin(), 'p1'), '5:sid:sid-1:p1');
  const device = { user: { id: 5, role: 'admin', authenticationKind: 'device_session', deviceSessionId: 'd-9' } };
  assert.equal(access.grantKey(device, 'p1'), '5:device:d-9:p1');
  store.set(access.grantKey(admin(), 'p1'), store.expiryFromNow());
  assert.equal(access.isUnlocked(admin(), 'p1', core), true);
  assert.equal(access.isUnlocked(admin(), 'p2', core), false, 'another project');
  assert.equal(access.isUnlocked(admin({ tokenSession: { refreshSid: 'sid-2' } }), 'p1', core), false);
  assert.equal(access.isUnlocked({ ...admin(), user: { ...admin().user, id: 6 } }, 'p1', core), false);
});

test('API keys, unknown kinds, missing bindings and platform mode cannot hold a grant', () => {
  const store = createProtectedRootUnlockStore();
  const access = createProtectedRootAccess({ store, isPlatform: false });
  for (const kind of ['api_key', 'ck', 'platform_unverified', 'password_change', undefined]) {
    assert.equal(access.grantKey(admin({ user: { id: 5, role: 'admin', authenticationKind: kind } }), 'p1'), null,
      String(kind));
  }
  assert.equal(access.grantKey(admin({ tokenSession: undefined }), 'p1'), null);
  assert.equal(access.grantKey(admin({ tokenSession: { refreshSid: '' } }), 'p1'), null);
  assert.equal(access.grantKey({ user: { id: 5, role: 'admin', authenticationKind: 'device_session' } }, 'p1'), null);
  assert.equal(access.grantKey(admin(), ''), null);
  const platform = createProtectedRootAccess({ store, isPlatform: true });
  store.set('5:sid:sid-1:p1', store.expiryFromNow());
  assert.equal(platform.grantKey(admin(), 'p1'), null);
  assert.equal(platform.isUnlocked(admin(), 'p1', core), false);
});

test('role and root are re-evaluated on every request', () => {
  const store = createProtectedRootUnlockStore();
  const access = createProtectedRootAccess({ store, isPlatform: false });
  store.set(access.grantKey(admin(), 'p1'), store.expiryFromNow());
  assert.equal(access.isUnlocked(admin(), 'p1', core), true);
  assert.equal(access.isUnlocked(admin({ user: { id: 5, role: 'user', authenticationKind: 'session' } }), 'p1', core),
    false);
  assert.equal(access.isUnlocked(admin(), 'p1', home), false, 'a home root never opens');
  assert.equal(access.isUnlocked(admin({ user: { id: 5, role: 'owner', authenticationKind: 'session' } }), 'p1', core),
    true);
});

test('the 403 body says unlockable only for an admin reading an unlockable root without a session', () => {
  const access = createProtectedRootAccess({ store: createProtectedRootUnlockStore(), isPlatform: false });
  const body = access.forbiddenRootBody(admin(), core, 'secret');
  assert.deepEqual(body, { error: 'Project root is not allowed', code: 'PROJECT_ROOT_FORBIDDEN', reason: 'secret',
    unlockable: true });
  assert.equal(access.forbiddenRootBody(admin(), core, 'secret', { sessionId: 's1' }).unlockable, false);
  assert.equal(access.forbiddenRootBody(admin(), core, 'secret', { write: true }).unlockable, false);
  assert.equal(access.forbiddenRootBody(admin(), home, 'home').unlockable, false);
  assert.equal(access.forbiddenRootBody({ ...admin(), user: { id: 5, role: 'user', authenticationKind: 'session' } },
    core, 'secret').unlockable, false);
});

test('protected_root_browse is a step-up audience an SSO member can satisfy with an oidc_grant', () => {
  assert.equal(STEP_UP_AUDIENCES.includes('protected_root_browse'), true);
  assert.equal(OIDC_GRANT_AUDIENCES.includes('protected_root_browse'), true);
});

test('sendUncachedJson answers no-store without an ETag', () => {
  const headers = {};
  let status = 0;
  let body = '';
  const res = {
    status(code) { status = code; return res; },
    set(name, value) { headers[name] = value; return res; },
    end(chunk) { body = chunk; },
  };
  sendUncachedJson(res, 200, { a: 1 });
  assert.deepEqual([status, headers['Cache-Control'], JSON.parse(body)], [200, 'no-store', { a: 1 }]);
  assert.equal(headers.ETag, undefined);
});
