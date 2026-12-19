/**
 * claude-usage.credential-write.test.ts — B-579 and B-1915.
 *
 * The usage service's refresh of a member's OWN Claude login must never log
 * them out:
 *
 *  1. **One refresh in flight per file (B-579).** Two concurrent usage reads
 *     must not exchange the rotating refresh token twice.
 *  2. **Never drop a rotated token (B-1915).** The old guard skipped the write
 *     when the file's mtime changed during the exchange, discarding a refresh
 *     token the server had already rotated. The write is now decided by the
 *     refresh token on disk (claude-credential-refresher.test.ts pins every
 *     branch; this file pins the service wiring).
 *  3. **Unproven CLI version (B-1915).** No refresh at all: the read serves its
 *     cached copy, marked stale, and the CLI refreshes itself.
 *
 * Private members are reached through `as never` on purpose: the contract is
 * the file on disk, not the class surface.
 *
 * Runner: node:test + node:assert/strict via tsx.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-b579-'));
const ORIGINAL_DB = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');

const { initializeDatabase, closeConnection } = await import('@/modules/database/index.js');
initializeDatabase();

const { claudeUsageService } = await import('./claude-usage.service.js');
type Held = { accessToken: string; refreshToken: string | null; expiresAt: number | null };
const service = claudeUsageService as unknown as {
  refreshAccessToken(credPath: string, credential: Held): Promise<Held>;
  getOwnUsage(credPath: string): Promise<{ stale: boolean; session: { utilization: number } | null }>;
  cache: Map<string, { expiresAt: number }>;
  setRefreshDepsForTests(deps: { lockProtocol?: () => Promise<{ verified: boolean; fingerprint: string | null; missing: string[] }>; lockWaitMs?: number }): void;
  resetForTests(): void;
};

const ORIGINAL_FETCH = globalThis.fetch;

after(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  try { closeConnection(); } catch { /* already closed */ }
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  service.resetForTests();
  service.setRefreshDepsForTests({ lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }), lockWaitMs: 2_000 });
});

/** A member tree with a credentials file; returns the file path. Fixture tokens, not secrets. */
function makeCredFile(name: string, oauth: Record<string, unknown>): string {
  const dir = path.join(sandbox, name, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, '.credentials.json');
  fs.writeFileSync(p, JSON.stringify({ keepMe: 'untouched', claudeAiOauth: oauth }, null, 2));
  return p;
}

const readOauth = (p: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(p, 'utf8')).claudeAiOauth;

const tokenReply = (body: Record<string, unknown>) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

test('B-1915: a file touched mid-exchange (same refresh token) still gets the rotated token', async () => {
  const p = makeCredFile('raced', { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 });
  globalThis.fetch = (async () => {
    // Another writer rewrites the file with the same tokens: only the mtime moves.
    fs.writeFileSync(p, JSON.stringify({ keepMe: 'untouched', claudeAiOauth: { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 } }));
    const future = new Date(Date.now() + 2_000);
    fs.utimesSync(p, future, future);
    return tokenReply({ access_token: 'new', refresh_token: 'rt-new', expires_in: 28800, refresh_token_expires_in: 60 });
  }) as typeof fetch;

  const result = await service.refreshAccessToken(p, { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 });

  assert.equal(result.accessToken, 'new');
  const oauth = readOauth(p);
  assert.equal(oauth.refreshToken, 'rt-new', 'the old mtime guard dropped this token (logout)');
  assert.equal(typeof oauth.refreshTokenExpiresAt, 'number', 'B-578: the link stamp is written too');
  assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).keepMe, 'untouched');
  assert.equal(fs.readdirSync(path.dirname(p)).some((f) => f.includes('.tmp')), false);
});

test('B-579: concurrent refreshes exchange the rotating token exactly once', async () => {
  const p = makeCredFile('single', { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 });
  let exchanges = 0;
  globalThis.fetch = (async () => {
    exchanges += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return tokenReply({ access_token: 'fresh', refresh_token: 'rt-rotated', expires_in: 28800 });
  }) as typeof fetch;

  const credential = { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 };
  const [a, b] = await Promise.all([
    service.refreshAccessToken(p, credential),
    service.refreshAccessToken(p, credential),
  ]);

  assert.equal(exchanges, 1, 'a second exchange would invalidate the first result');
  assert.deepEqual(a, b);
  assert.equal(readOauth(p).refreshToken, 'rt-rotated');
});

test('B-579: a rejected refresh clears the in-flight entry, so a retry exchanges again', async () => {
  const p = makeCredFile('rejects', { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 });
  let exchanges = 0;
  globalThis.fetch = (async () => {
    exchanges += 1;
    return { ok: false, status: 400, json: async () => ({}) } as unknown as Response;
  }) as typeof fetch;

  const credential = { accessToken: 'old', refreshToken: 'rt-old', expiresAt: 1 };
  await assert.rejects(() => service.refreshAccessToken(p, credential));
  await assert.rejects(() => service.refreshAccessToken(p, credential));

  assert.equal(exchanges, 2, 'a failed exchange must not wedge the map and block retries');
  assert.equal(readOauth(p).refreshToken, 'rt-old', 'Nassaj never clears a credential');
});

test('ADR-269 G3: on any CLI version (lock names unreadable) the own login is refreshed, not served stale', async () => {
  service.setRefreshDepsForTests({ lockProtocol: async () => ({ verified: false, fingerprint: '1:2:3:5', missing: ['.oauth_refresh.lock.owner'] }) });
  const p = makeCredFile('unverified', { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 60_000 });
  const calls: string[] = [];
  let usageStatus = 200;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push(String(url));
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    if (auth.includes('at-new')) return new Response(JSON.stringify({ five_hour: { utilization: 43 } }), { status: 200 });
    if (String(url).includes('/oauth/token')) return tokenReply({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28800 });
    return new Response(JSON.stringify({ five_hour: { utilization: 42 } }), { status: usageStatus });
  }) as typeof fetch;

  assert.equal((await service.getOwnUsage(p)).session?.utilization, 42);
  service.cache.get(p)!.expiresAt = 0; // the 180 s window has passed
  usageStatus = 401;
  const served = await service.getOwnUsage(p);

  assert.equal(served.stale, false, 'fresh usage on the refreshed token');
  assert.equal(served.session?.utilization, 43);
  assert.equal(calls.filter((url) => url.includes('/oauth/token')).length, 1, 'refreshed once');
  assert.equal(readOauth(p).refreshToken, 'rt-new', 'the rotated token is persisted');
  assert.equal(fs.existsSync(path.join(path.dirname(p), '.oauth_refresh.lock')), false);
});
