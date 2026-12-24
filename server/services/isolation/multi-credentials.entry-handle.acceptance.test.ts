/**
 * ADR-273 P1-L2 acceptance, in the owner's terms:
 *
 *   «الدورة تُقبَل مرة واحدة، والتشغيل يستهلك الاعتماد الذي قُبلت عليه ولا يعيد القرار؛ وإن تغيّر
 *    شيء وهي تنتظر دورها (أُلغيت المشاركة أو تغيّر الاختيار) فتعمل على اعتماد العضو نفسه أو تُرفض،
 *    ولا تنتقل أبداً إلى اعتماد آخر.»
 *
 * Drives the REAL repositories, gate and Claude run profile in a sandboxed HOME with a throwaway DB
 * (os.tmpdir(), run with TMPDIR=/var/tmp). Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr273-l2-'));
const ORIGINAL = { HOME: process.env.HOME, DB: process.env.DATABASE_PATH, FLAG: process.env.NASSAJ_MULTI_CREDENTIALS };
const sandboxHome = path.join(sandbox, 'home');
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR;
delete process.env.NASSAJ_MULTI_CREDENTIALS;

const { initializeDatabase, closeConnection, userDb, credentialGrantsDb } = await import('@/modules/database/index.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { admitCredentialTurn } = await import('@/services/isolation/credential-gate.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');

await initializeDatabase();

const member = (name: string): number => Number(userDb.createUser(name, 'hash', 'user').id);
const linkClaude = (id: number) => {
  const file = path.join(userConfigDir(id, '.claude'), '.credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(
    { claudeAiOauth: { accessToken: `at-${id}`, refreshToken: `rt-${id}`, expiresAt: Date.now() + 3_600_000 } }));
};
const flag = (on: boolean) => {
  if (on) process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  else delete process.env.NASSAJ_MULTI_CREDENTIALS;
};

after(() => {
  closeConnection();
  for (const [key, value] of [['HOME', ORIGINAL.HOME], ['DATABASE_PATH', ORIGINAL.DB],
    ['NASSAJ_MULTI_CREDENTIALS', ORIGINAL.FLAG]]) {
    if (value === undefined) delete process.env[key as string];
    else process.env[key as string] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** Two grantors share Claude with one grantee who chose grantor A. */
function scene(label: string, granteeLinked: boolean) {
  const a = member(`${label}-a`);
  const b = member(`${label}-b`);
  const grantee = member(`${label}-grantee`);
  linkClaude(a); linkClaude(b);
  if (granteeLinked) linkClaude(grantee);
  credentialGrantsDb.grant(a, grantee, 'claude');
  credentialGrantsDb.grant(b, grantee, 'claude');
  credentialGrantsDb.select(grantee, 'claude', a);
  return { a, b, grantee };
}

const enqueue = (actor: number) => admitCredentialTurn({ actor, provider: 'claude', mode: 'chat', sessionId: null });
const dequeue = (actor: number, admitted: unknown) =>
  admitCredentialTurn({ actor, provider: 'claude', mode: 'chat', sessionId: null, admitted });

for (const on of [false, true]) {
  describe(`P1-L2 flag ${on ? 'on' : 'off'}: re-admission at dequeue never moves to another credential`, () => {
    it('nothing changed while queued → the entry admission itself runs', () => {
      const { a, grantee } = scene(`same-${on}`, true);
      flag(on);
      try {
        const entry = enqueue(grantee);
        assert.equal(entry.grantedBy, a);
        assert.equal(dequeue(grantee, entry), entry, 'the same handle object, not a re-decision');
      } finally { flag(false); }
    });

    it('the chosen grant is revoked while queued, own linked → own with the loss recorded, never grantor B', () => {
      const { a, grantee } = scene(`revoke-own-${on}`, true);
      flag(on);
      try {
        const entry = enqueue(grantee);
        credentialGrantsDb.revoke(a, grantee, 'claude');
        const run = dequeue(grantee, entry);
        assert.equal(run.ownerId, grantee);
        assert.equal(run.grantedBy, null);
        assert.equal(run.selectionLost?.ownerUserId, a, 'the loss names the revoked grant');
      } finally { flag(false); }
    });

    it('the chosen grant is revoked while queued, no own link → refused, never grantor B', () => {
      const { a, grantee } = scene(`revoke-none-${on}`, false);
      flag(on);
      try {
        const entry = enqueue(grantee);
        credentialGrantsDb.revoke(a, grantee, 'claude');
        assert.throws(() => dequeue(grantee, entry), (error: { code?: string; details?: { reason?: string } }) => {
          assert.equal(error.code, 'CREDENTIAL_NOT_LINKED');
          assert.equal(error.details?.reason, 'selected_grant_unavailable');
          return true;
        });
      } finally { flag(false); }
    });

    it('the choice moves to grantor B while queued → own (loss rule) or refused, never B', () => {
      for (const linked of [true, false]) {
        const { a, b, grantee } = scene(`switch-${linked}-${on}`, linked);
        flag(on);
        try {
          const entry = enqueue(grantee);
          credentialGrantsDb.select(grantee, 'claude', b);
          if (linked) {
            const run = dequeue(grantee, entry);
            assert.equal(run.ownerId, grantee, 'own, never B');
            assert.equal(run.selectionLost?.ownerUserId, a);
          } else {
            assert.throws(() => dequeue(grantee, entry), { code: 'CREDENTIAL_NOT_LINKED' });
          }
        } finally { flag(false); }
      }
    });

    it('the Claude spawn consumes the carried own handle and does not follow a later choice', async () => {
      const { b, grantee } = scene(`spawn-own-${on}`, true);
      credentialGrantsDb.select(grantee, 'claude', null);
      flag(on);
      try {
        const entry = enqueue(grantee);
        assert.equal(entry.ownerId, grantee);
        credentialGrantsDb.select(grantee, 'claude', b);
        const profile = await resolveClaudeRunProfileOrThrow({ userId: grantee, credential: entry });
        assert.equal(profile.env.CLAUDE_CONFIG_DIR, userConfigDir(grantee, '.claude'), 'the admitted own tree');
      } finally { flag(false); }
    });
  });
}
