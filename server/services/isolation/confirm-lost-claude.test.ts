/** B-2150: every condition of `confirmLostClaude` on its own; the route's journey is in credential-grants.multi-grantor. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  closeConnection, credentialGrantsDb, credentialRegistryDb, getConnection, initializeDatabase, userDb,
} from '@/modules/database/index.js';

import { confirmLostClaude } from './confirm-lost-claude.js';
import { primaryCredentialId } from './credential-choice.js';
import { userConfigDir } from './provision-user-dirs.js';

await initializeDatabase();
after(() => closeConnection());

const newMember = (name: string): number => Number(userDb.createUser(name, 'hash', 'user').id);
const owner = newMember('owner');
const stranger = newMember('stranger');
const credentialsFile = (member: number): string => path.join(userConfigDir(member, '.claude'), '.credentials.json');
let sequence = 0;

/** A member with their own Claude login (fixture tokens) whose chosen grant from `owner` was withdrawn. */
function memberWhoLostGrant(): number {
  const member = newMember(`member-${sequence += 1}`);
  fs.mkdirSync(path.dirname(credentialsFile(member)), { recursive: true });
  fs.writeFileSync(credentialsFile(member), JSON.stringify({
    claudeAiOauth: { accessToken: 'fixture-at', refreshToken: 'fixture-rt', expiresAt: Date.now() + 3_600_000 },
  }));
  credentialGrantsDb.grant(owner, member, 'claude');
  credentialGrantsDb.revoke(owner, member, 'claude');
  return member;
}

const stored = (member: number) => ({
  selection: credentialGrantsDb.getSelection(member, 'claude')?.ownerUserId ?? null,
  mirror: credentialRegistryDb.getDefault(member, 'claude'),
  grants: credentialGrantsDb.listByGrantee(member),
});

/** The confirmation is refused for the client to reload, and nothing is written. */
function assertRefused(member: number, expectedOwner = owner): void {
  const before = stored(member);
  assert.throws(() => confirmLostClaude(member, expectedOwner),
    (error: any) => error.code === 'CREDENTIAL_SELECTION_CHANGED' && error.statusCode === 409);
  assert.deepEqual(stored(member), before);
}

test('confirming moves the choice to the member\'s own login, once, and leaves the grants', () => {
  const member = memberWhoLostGrant();
  const before = stored(member);
  assert.deepEqual([before.selection, before.mirror], [owner, primaryCredentialId(owner, 'claude')]);
  confirmLostClaude(member, owner);
  const later = stored(member);
  assert.deepEqual([later.selection, later.grants], [null, before.grants]);
  assert.notEqual(later.mirror, before.mirror);
  assertRefused(member);
});

test('refused when the lost choice is another owner\'s, or none was made', () => {
  assertRefused(memberWhoLostGrant(), stranger);
  assertRefused(stranger);
});

test('refused while anyone still offers a Claude grant', () => {
  const member = memberWhoLostGrant();
  credentialGrantsDb.grant(stranger, member, 'claude');
  credentialGrantsDb.select(member, 'claude', owner);
  assertRefused(member);
});

test('refused when the choice and the credential registry disagree, whichever of them names the owner', () => {
  const other = memberWhoLostGrant();
  getConnection().prepare('UPDATE provider_credential_selections SET owner_user_id = ? WHERE grantee_user_id = ? AND provider = ?')
    .run(stranger, other, 'claude');
  assertRefused(other);
  const member = memberWhoLostGrant();
  getConnection().prepare('UPDATE credential_defaults SET credential_id = ? WHERE user_id = ? AND unit = ?')
    .run(primaryCredentialId(member, 'claude'), member, 'claude');
  assertRefused(member);
});

test('refused when the member has no Claude login of their own', () => {
  const member = memberWhoLostGrant();
  fs.rmSync(credentialsFile(member));
  assertRefused(member);
});

test('refused where the credential registry decides', (t) => {
  const member = memberWhoLostGrant();
  const previous = process.env.NASSAJ_MULTI_CREDENTIALS;
  t.after(() => {
    if (previous === undefined) delete process.env.NASSAJ_MULTI_CREDENTIALS;
    else process.env.NASSAJ_MULTI_CREDENTIALS = previous;
  });
  process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  assertRefused(member);
});
