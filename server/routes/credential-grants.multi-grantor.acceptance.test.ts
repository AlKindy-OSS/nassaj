/**
 * T-2159 acceptance — the multi-grantor credential experience, in the
 * owner's terms:
 *
 *   • member 3, granted Claude by members 1 and 2, sees BOTH quotas (and their own);
 *   • member 3 switches between them; the switch applies from the next spawn;
 *   • revoking 1 while 1 is selected does NOT silently move member 3 onto 2:
 *     own credential if linked, otherwise a clear refusal;
 *   • an unlinked grantor is not replaced by another grantor either;
 *   • reading a grantor's quota never refreshes the token and leaves the
 *     grantor's tree byte-identical;
 *   • quota reads are cached per credential source and coalesced;
 *   • `credential_grant_used` is audited once per grantee per session, survives
 *     the audit prune, and the grantor sees who used the grant and when.
 *
 * Drives the REAL routers, repositories and gate in a sandboxed HOME with a
 * throwaway DB. Only Anthropic is faked (globalThis.fetch). Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-multi-grantor-test-'));
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_DB = process.env.DATABASE_PATH;
const sandboxHome = path.join(sandbox, 'home');
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
assert.equal(os.homedir(), sandboxHome);

const { initializeDatabase, closeConnection, userDb, getConnection } = await import('@/modules/database/index.js');
const { RETAINED_AUDIT_ACTIONS } = await import('@/modules/database/migrations.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { resolveCredentialPrincipal } = await import('@/services/isolation/credential-principal.js');
const { admitCredentialTurn } = await import('@/services/isolation/credential-gate.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { claudeUsageService } = await import('@/modules/providers/services/claude-usage.service.js');
const { default: grantsRouter } = await import('./credential-grants.js');
const { default: providerRouter } = await import('@/modules/providers/provider.routes.js');

await initializeDatabase();

type Member = { id: number; role: string };
const asMember = (user: { id: number }): Member => ({ id: Number(user.id), role: 'user' });
const m1 = asMember(userDb.createUser('grantor-one', 'hash', 'user'));
const m2 = asMember(userDb.createUser('grantor-two', 'hash', 'user'));
const m3 = asMember(userDb.createUser('member-three', 'hash', 'user'));
const m4 = asMember(userDb.createUser('outsider-four', 'hash', 'user'));

// ---- fake Anthropic -------------------------------------------------------
const nativeFetch = globalThis.fetch;
const UTILIZATION: Record<string, number> = {};
const rejected = new Set<string>();
let duringUsageRead: (() => void) | undefined;
const upstream = { usage: [] as string[], refresh: 0 };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes('/api/oauth/usage')) {
    const token = String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    upstream.usage.push(token);
    duringUsageRead?.();
    if (rejected.has(token)) return new Response('{}', { status: 401 });
    const pct = UTILIZATION[token] ?? 0;
    return new Response(JSON.stringify({
      five_hour: { utilization: pct, resets_at: '2026-12-09T18:00:00Z' },
      seven_day: { utilization: pct + 1, resets_at: '2026-12-14T00:00:00Z' },
    }), { status: 200 });
  }
  if (url.includes('/v1/oauth/token')) {
    upstream.refresh += 1;
    return new Response(JSON.stringify({ access_token: 'rotated', refresh_token: 'rotated-rt', expires_in: 3600 }));
  }
  return nativeFetch(input, init);
}) as typeof fetch;

/** Links a member's Claude tree with fixture tokens (not secrets). */
function linkClaude(member: Member, pct: number, expiresAt = Date.now() + 3_600_000): string {
  const token = `fixture-at-${member.id}-${crypto.randomBytes(4).toString('hex')}`;
  UTILIZATION[token] = pct;
  const dir = userConfigDir(member.id, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: token, refreshToken: `fixture-rt-${member.id}`, expiresAt,
      subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' },
  }), { mode: 0o600 });
  return token;
}
const unlinkClaude = (member: Member) =>
  fs.rmSync(path.join(userConfigDir(member.id, '.claude'), '.credentials.json'), { force: true });

/** Every entry under a member's root: path → type, mode, mtime and content hash. */
function snapshotTree(member: Member): Map<string, string> {
  const root = userConfigDir(member.id, '');
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) out.set(full, `l:${fs.readlinkSync(full)}`);
      else if (st.isDirectory()) { out.set(full, `d:${st.mode}`); walk(full); }
      else {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.set(full, `f:${st.mode}:${st.mtimeMs}:${hash}`);
      }
    }
  };
  walk(root);
  return out;
}

// ---- HTTP harness -----------------------------------------------------------
let server: Server;
let baseUrl = '';
let currentUser: Member | null = null;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    // The canonical principal authenticateToken attaches (the quota read mints a permission lease).
    (req as express.Request & { user?: unknown }).user = currentUser ? {
      ...currentUser,
      authenticationKind: 'session',
      authorizationGeneration: (getConnection().prepare('SELECT authorization_generation AS g FROM users WHERE id = ?')
        .get(currentUser.id) as { g: number }).g,
    } : undefined;
    next();
  });
  app.use('/api/credential-grants', grantsRouter);
  app.use('/api/providers', providerRouter);
  app.use((error: Error & { statusCode?: number; code?: string }, _req: express.Request,
    res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ error: error.message, code: error.code });
  });
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = nativeFetch;
  closeConnection();
  if (ORIGINAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

async function call(method: string, url: string, user: Member, body?: unknown) {
  currentUser = user;
  const res = await nativeFetch(`${baseUrl}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

const optionOf = (json: Record<string, any>, ownerUserId: number | null) =>
  (json.options as Array<Record<string, any>>).find((o) => (ownerUserId === null
    ? o.source.kind === 'own'
    : o.source.kind === 'grant' && o.source.ownerUserId === ownerUserId));

const refusalOf = (fn: () => unknown): Record<string, any> => {
  try {
    fn();
  } catch (error) {
    return error as Record<string, any>;
  }
  assert.fail('expected a refusal');
};

describe('T-2159: member 3 with Claude grants from members 1 and 2', () => {
  it('sees both quotas, labelled by grantor, plus their own option', async () => {
    linkClaude(m1, 11);
    linkClaude(m2, 22);
    assert.equal((await call('PUT', '/api/credential-grants/claude/grantees', m1, { userIds: [m3.id] })).status, 200);
    assert.equal((await call('PUT', '/api/credential-grants/claude/grantees', m2, { userIds: [m3.id] })).status, 200);

    const r = await call('GET', '/api/providers/claude/usage/options', m3);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.selected, { kind: 'grant', ownerUserId: m1.id }, 'the first grant became the explicit choice');
    assert.equal(r.json.selectionLost, null);
    assert.equal(optionOf(r.json, m1.id).usage.session.utilization, 11);
    assert.equal(optionOf(r.json, m1.id).source.ownerUsername, 'grantor-one');
    assert.equal(optionOf(r.json, m1.id).active, true);
    assert.equal(optionOf(r.json, m2.id).usage.session.utilization, 22);
    assert.equal(optionOf(r.json, m2.id).active, false);
    assert.equal(optionOf(r.json, null).availability, 'unknown', 'own is listed even when not linked');
    assert.equal(optionOf(r.json, null).usage, null);
  });

  it('one option at a time: ?grantor= for a live grant only, ?source=own for their own', async () => {
    const two = await call('GET', `/api/providers/claude/usage?grantor=${m2.id}`, m3);
    assert.equal(two.status, 200);
    assert.deepEqual(two.json.source, { kind: 'grant', ownerUserId: m2.id, ownerUsername: 'grantor-two' });
    assert.equal(two.json.usage.session.utilization, 22);

    const outsider = await call('GET', `/api/providers/claude/usage?grantor=${m1.id}`, m4);
    assert.equal(outsider.status, 404);
    assert.equal(outsider.json.code, 'CREDENTIAL_GRANT_NOT_FOUND');
    const bad = await call('GET', '/api/providers/claude/usage?grantor=abc', m3);
    assert.equal(bad.status, 400);

    const own = await call('GET', '/api/providers/claude/usage?source=own', m3);
    assert.equal(own.status, 200);
    assert.deepEqual(own.json.source, { kind: 'own' });

    const active = await call('GET', '/api/providers/claude/usage', m3);
    assert.equal(active.status, 200);
    assert.equal(active.json.session.utilization, 11);
    assert.deepEqual(active.json.source, { kind: 'grant', ownerUserId: m1.id, ownerUsername: 'grantor-one' });
  });

  it('caches each credential source for 180s and coalesces concurrent reads', async () => {
    claudeUsageService.resetForTests();
    upstream.usage.length = 0;
    await Promise.all([1, 2, 3].map(() => call('GET', '/api/providers/claude/usage/options', m3)));
    await call('GET', `/api/providers/claude/usage?grantor=${m2.id}`, m3);
    assert.equal(upstream.usage.length, 2, `one upstream call per linked source, got ${upstream.usage.length}`);
    assert.equal(new Set(upstream.usage).size, 2);
  });

  it('reading a grantor\'s quota never refreshes and leaves the grantor tree byte-identical', async () => {
    claudeUsageService.resetForTests();
    const before1 = snapshotTree(m1);
    const before2 = snapshotTree(m2);
    rejected.add(String(JSON.parse(fs.readFileSync(
      path.join(userConfigDir(m2.id, '.claude'), '.credentials.json'), 'utf8')).claudeAiOauth.accessToken));
    linkClaude(m1, 11, Date.now() - 60_000); // expired: must not even be sent upstream
    const snapAfterExpiry1 = snapshotTree(m1);
    upstream.usage.length = 0;
    upstream.refresh = 0;

    const r = await call('GET', '/api/providers/claude/usage/options', m3);
    assert.equal(r.status, 200);
    assert.equal(optionOf(r.json, m2.id).availability, 'unknown');
    assert.equal(optionOf(r.json, m2.id).code, 'CLAUDE_TOKEN_REJECTED', 'a refused grantor token is rejected, not transient');
    assert.equal(optionOf(r.json, m1.id).code, 'CLAUDE_TOKEN_EXPIRED');
    // qa M3: the connection check on an expired grantor token answers unknown, offline.
    assert.equal(await claudeUsageService.verifyLink(m3.id), 'unknown');
    assert.equal(optionOf(r.json, m1.id).availability, 'unknown');
    const single = await call('GET', `/api/providers/claude/usage?grantor=${m2.id}`, m3);
    assert.equal(single.status, 200);
    assert.equal(single.json.availability, 'unknown');
    const active = await call('GET', '/api/providers/claude/usage', m3);
    assert.notEqual(active.status, 500);

    assert.equal(upstream.refresh, 0, 'no token refresh for any grantor source');
    assert.equal(upstream.usage.length, 1, 'the expired token never left the server; the 401 one went once');
    assert.deepEqual(snapshotTree(m2), before2, 'grantor 2 tree unchanged');
    assert.deepEqual(snapshotTree(m1), snapAfterExpiry1, 'grantor 1 tree unchanged');
    assert.notDeepEqual(before1, snapAfterExpiry1); // sanity: the snapshot does see changes
    rejected.clear();
    linkClaude(m1, 11);
    linkClaude(m2, 22);
    claudeUsageService.resetForTests();
  });

  it('switches with PUT /use; the next spawn runs on the chosen grantor', async () => {
    const r = await call('PUT', '/api/credential-grants/claude/use', m3, { ownerUserId: m2.id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.selections.claude, { ownerUserId: m2.id, lost: false, reason: null });
    assert.equal(resolveCredentialPrincipal(m3.id, 'claude').grantedBy, m2.id);
    const active = await call('GET', '/api/providers/claude/usage', m3);
    assert.equal(active.json.source.ownerUserId, m2.id);
  });

  it('revoking 1 while 1 is selected does not silently move to 2', async () => {
    await call('PUT', '/api/credential-grants/claude/use', m3, { ownerUserId: m1.id });
    assert.equal(resolveCredentialPrincipal(m3.id, 'claude').grantedBy, m1.id);
    assert.equal((await call('DELETE', `/api/credential-grants/claude/grantees/${m3.id}`, m1)).status, 200);

    const principal = resolveCredentialPrincipal(m3.id, 'claude');
    assert.equal(principal.grantedBy, null, 'never moved onto grantor 2');
    assert.equal(principal.principalId, m3.id);
    // Member 3 has no Claude of their own: a clear refusal, naming the lost grant.
    const refusal = refusalOf(() => admitCredentialTurn({ actor: m3.id, provider: 'claude' }));
    assert.equal(refusal.code, 'CREDENTIAL_NOT_LINKED');
    assert.equal(refusal.details.reason, 'selected_grant_unavailable');
    assert.equal(refusal.details.grantorUsername, 'grantor-one');
    assert.ok(refusal.details.actions.includes('choose_grant'));

    const overview = await call('GET', '/api/credential-grants', m3);
    assert.deepEqual(overview.json.data.selections.claude,
      { ownerUserId: m1.id, lost: true, reason: 'grant_unavailable' });
    const options = await call('GET', '/api/providers/claude/usage/options', m3);
    assert.deepEqual(options.json.selectionLost, { ownerUserId: m1.id, reason: 'grant_unavailable' });
    assert.deepEqual(options.json.selected, { kind: 'own' });
    assert.equal(optionOf(options.json, m1.id), undefined, 'a revoked grantor is no longer an option');
    assert.equal((await call('GET', `/api/providers/claude/usage?grantor=${m1.id}`, m3)).status, 404);

    // With their own Claude linked, member 3 runs on it — still not on 2.
    linkClaude(m3, 33);
    const admitted = admitCredentialTurn({ actor: m3.id, provider: 'claude' });
    assert.equal(admitted.grantedBy, null);
    assert.equal(admitted.principalId, m3.id);
    unlinkClaude(m3);
  });

  it('an unlinked selected grantor falls back to own, never to the other grantor', async () => {
    await call('PUT', '/api/credential-grants/claude/grantees', m1, { userIds: [m3.id] });
    await call('PUT', '/api/credential-grants/claude/use', m3, { ownerUserId: m2.id });
    unlinkClaude(m2);
    const principal = resolveCredentialPrincipal(m3.id, 'claude');
    assert.equal(principal.grantedBy, null, 'not moved onto grantor 1');
    const refusal = refusalOf(() => admitCredentialTurn({ actor: m3.id, provider: 'claude' }));
    assert.equal(refusal.details.reason, 'grantor_not_linked');
    assert.equal(refusal.details.grantorUsername, 'grantor-two');
    linkClaude(m2, 22);
    assert.equal(resolveCredentialPrincipal(m3.id, 'claude').grantedBy, m2.id);
  });

  it('audits credential_grant_used once per grantee per session; the grantor sees who and when', async () => {
    await call('PUT', '/api/credential-grants/claude/use', m3, { ownerUserId: m1.id });
    admitCredentialTurn({ actor: m3.id, provider: 'claude', sessionId: 'sess-a' });
    admitCredentialTurn({ actor: m3.id, provider: 'claude', sessionId: 'sess-a' });
    admitCredentialTurn({ actor: m3.id, provider: 'claude', sessionId: 'sess-b' });
    const rows = getConnection().prepare(
      "SELECT user_id, metadata FROM audit_log WHERE action = 'credential_grant_used' ORDER BY id",
    ).all() as Array<{ user_id: number; metadata: string }>;
    assert.equal(rows.length, 2);
    assert.deepEqual(JSON.parse(rows[0].metadata), { provider: 'claude', ownerUserId: m1.id, sessionId: 'sess-a' });
    assert.ok(RETAINED_AUDIT_ACTIONS.includes('credential_grant_used'), 'survives the 90-day prune');

    const log = await call('GET', '/api/credential-grants/claude/usage-log', m1);
    assert.equal(log.status, 200);
    assert.equal(log.json.data.total, 1);
    const [entry] = log.json.data.items;
    assert.equal(entry.granteeUserId, m3.id);
    assert.equal(entry.granteeUsername, 'member-three');
    assert.equal(entry.sessions, 2);
    assert.match(entry.lastUsedAt, /^\d{4}-\d{2}-\d{2}/);
    assert.deepEqual(Object.keys(entry).sort(), ['granteeUserId', 'granteeUsername', 'lastUsedAt', 'sessions']);
    assert.equal((await call('GET', '/api/credential-grants/claude/usage-log', m2)).json.data.total, 0);
    assert.equal((await call('GET', '/api/credential-grants/claude/usage-log?limit=0', m1)).status, 400);
  });
});

describe('T-2159 qa M1: an IMPLICIT choice (no PUT /use) is not silently moved either', () => {
  it('first grant received is the choice; a later grant does not displace it; revoking it never lands on the later one', async () => {
    const ga = asMember(userDb.createUser('grantor-a', 'hash', 'user'));
    const gb = asMember(userDb.createUser('grantor-b', 'hash', 'user'));
    const grantee = asMember(userDb.createUser('grantee-five', 'hash', 'user'));
    linkClaude(ga, 5);
    linkClaude(gb, 6);
    await call('PUT', '/api/credential-grants/claude/grantees', ga, { userIds: [grantee.id] });
    await call('PUT', '/api/credential-grants/claude/grantees', gb, { userIds: [grantee.id] });
    // No PUT /use: neither grant is declined, so the old "oldest usable wins" rule applies too.
    assert.equal(resolveCredentialPrincipal(grantee.id, 'claude').grantedBy, ga.id);
    assert.equal(admitCredentialTurn({ actor: grantee.id, provider: 'claude' }).grantedBy, ga.id);

    assert.equal((await call('DELETE', `/api/credential-grants/claude/grantees/${grantee.id}`, ga)).status, 200);

    const refusal = refusalOf(() => admitCredentialTurn({ actor: grantee.id, provider: 'claude' }));
    assert.equal(refusal.details?.reason, 'selected_grant_unavailable', 'never admitted on grantor B');
    assert.notEqual(resolveCredentialPrincipal(grantee.id, 'claude').grantedBy, gb.id);
    assert.equal(resolveProviderEnv(grantee.id, 'claude', {}).CLAUDE_CONFIG_DIR, userConfigDir(grantee.id, '.claude'),
      'the spawn env is the grantee\'s own tree, not grantor B\'s');
  });
});

for (const change of ['revoke', 'switch-to-own', 'switch-to-grant'] as const) {
  it(`Claude active usage rejects an obsolete account during retrieval: ${change}`, async () => {
    const { credentialGrantsDb } = await import('@/modules/database/index.js');
    const owner = asMember(userDb.createUser('owner-' + change, 'hash', 'user'));
    const member = asMember(userDb.createUser('member-' + change, 'hash', 'user'));
    linkClaude(owner, 43);
    linkClaude(member, 12);
    credentialGrantsDb.grant(owner.id, member.id, 'claude');
    const startOwn = change === 'switch-to-grant';
    credentialGrantsDb.select(member.id, 'claude', startOwn ? null : owner.id);
    duringUsageRead = () => {
      if (change === 'revoke') credentialGrantsDb.revoke(owner.id, member.id, 'claude');
      else credentialGrantsDb.select(member.id, 'claude', startOwn ? owner.id : null);
    };
    try {
      const result = await call('GET', '/api/providers/claude/usage', member);
      assert.equal(result.status, 424);
      assert.equal(result.json.code, 'CLAUDE_USAGE_UNAVAILABLE');
      assert.equal(result.json.session, undefined);
    } finally {
      duringUsageRead = undefined;
    }
  });
}

it('T-2225: a Claude grant revoked during retrieval cannot return its usage', async () => {
  const { credentialGrantsDb } = await import('@/modules/database/index.js');
  const owner = asMember(userDb.createUser('quota-owner', 'hash', 'user'));
  linkClaude(owner, 32);
  await call('PUT', '/api/credential-grants/claude/grantees', owner, { userIds: [m4.id] });
  const result = await claudeUsageService.getOptions(m4.id, async effect => {
    credentialGrantsDb.revoke(owner.id, m4.id, 'claude');
    return effect();
  });
  assert.equal(optionOf(result, owner.id), undefined);
});

describe('T-2225: each incoming grant shows its own weekly and current usage', () => {
  const route = '/api/providers/codex/quota/options';
  const requests: string[] = [];
  let revokeOnRead = false;
  const give = async (owner: Member, ...members: Member[]) => {
    const result = await call('PUT', '/api/credential-grants/codex/grantees', owner,
      { userIds: members.map(member => member.id) });
    assert.equal(result.status, 200, JSON.stringify(result.json));
  };
  before(async () => {
    for (const { id } of [m1, m2, m3, m4]) {
      const home = userConfigDir(id, '.codex');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
        tokens: { access_token: 'fixture-' + id, account_id: String(id) },
      }));
    }
    const { credentialGrantsDb } = await import('@/modules/database/index.js');
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://chatgpt.com/backend-api/wham/usage');
      const headers = new Headers(init?.headers);
      const id = headers.get('chatgpt-account-id')!;
      requests.push(id);
      if (headers.get('authorization') !== 'Bearer fixture-' + id) return new Response('{}', { status: 403 });
      if (revokeOnRead) credentialGrantsDb.revoke(Number(id), m4.id, 'codex');
      return new Response(JSON.stringify({ plan_type: 'hidden', rate_limit: {
        primary_window: { used_percent: Number(id), limit_window_seconds: 604800, reset_at: 1900000000 },
        secondary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1900000000 },
      } }));
    };
    await give(m4, m1);
    await give(m1, m3);
    await give(m2, m3);
  });

  it('reads both direct owners once, never their grantors, and excludes private fields', async () => {
    const result = await call('GET', route, m3);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.options, [m1, m2].map(({ id }) => ({ ownerUserId: id, windows: [
      { windowSeconds: 604800, usedPercent: id }, { windowSeconds: 18000, usedPercent: 0 },
    ] })));
    assert.deepEqual((await call('GET', route, m3)).json, result.json);
    assert.deepEqual(requests.sort(), [String(m1.id), String(m2.id)].sort());
    assert.deepEqual((await call('GET', route, m4)).json, { options: [] });
    for (const provider of ['gemini', 'glm', 'kimi']) {
      assert.equal((await call('GET', `/api/providers/${provider}/quota/options`, m3)).status, 404);
    }
    currentUser = null;
    assert.equal((await nativeFetch(baseUrl + route)).status, 401);
  });

  it('switches Codex usage immediately between own and two shared accounts inside one cache TTL', async () => {
    const start = requests.length;
    const readings = [];
    for (const member of [m3, m1, m2, m3]) {
      const ownerUserId = member === m3 ? null : member.id;
      const choice = await call('PUT', '/api/credential-grants/codex/use', m3, { ownerUserId });
      assert.equal(choice.status, 200, JSON.stringify(choice.json));
      const quota = await call('GET', '/api/providers/codex/quota', m3);
      assert.equal(quota.status, 200, JSON.stringify(quota.json));
      assert.equal(quota.json.windows[0].usedPercent, member.id);
      readings.push(quota.json.credentialSource);
    }
    assert.deepEqual(readings, [
      { kind: 'own' }, { kind: 'grant', ownerUserId: m1.id }, { kind: 'grant', ownerUserId: m2.id }, { kind: 'own' },
    ]);
    assert.deepEqual(requests.slice(start), [m3, m1, m2].map(member => String(member.id)));
  });

  it('drops disabled and revoked owners on cache hits and during a separate recipient read', async () => {
    const start = requests.length;
    await give(m2, m3, m4);
    revokeOnRead = true;
    assert.deepEqual((await call('GET', route, m4)).json, { options: [] });
    assert.equal(requests.length - start, 1);
    await give(m1);
    getConnection().prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(m2.id);
    assert.deepEqual((await call('GET', route, m3)).json, { options: [] });
  });
});

describe('Confirm my Claude subscription after the last grant disappears', () => {
  const endpoint = '/api/credential-grants/claude/confirm-lost';
  const body = { ownerUserId: null, confirmLostOwnerUserId: m1.id };
  const confirm = (member: Member) => call('PUT', endpoint, member, body);

  async function lostGrant(name: string) {
    const { credentialGrantsDb, credentialRegistryDb } = await import('@/modules/database/index.js');
    const member = asMember(userDb.createUser(name, 'hash', 'user'));
    linkClaude(member, 25);
    credentialGrantsDb.grant(m1.id, member.id, 'claude');
    credentialGrantsDb.revoke(m1.id, member.id, 'claude');
    return { member, grants: credentialGrantsDb, registry: credentialRegistryDb };
  }

  it('remembers my explicit confirmation after reopening, leaving other grants and chat pins intact', async () => {
    const { member, grants, registry } = await lostGrant('confirm-own');
    grants.grant(m1.id, member.id, 'codex');
    registry.pinSession('pinned-chat', member.id, 'claude', `p${m1.id}-claude`);
    const before = grants.listByGrantee(member.id);
    const overview = async () => (await call('GET', '/api/credential-grants/', member)).json.data.selections.claude;
    assert.equal((await overview()).lost, true);
    const saved = await confirm(member);
    assert.equal(saved.status, 200);
    const own = { ownerUserId: null, lost: false, reason: null };
    assert.deepEqual(saved.json.data.selections.claude, own);
    assert.deepEqual(await overview(), own);
    assert.deepEqual(grants.listByGrantee(member.id), before);
    assert.equal(registry.getPin('pinned-chat', member.id, 'claude'), `p${m1.id}-claude`);
  });

  it('does not overwrite another choice, a restored or new grant, or an unlinked personal account', async () => {
    const { member, grants } = await lostGrant('confirm-stale');
    for (const owner of [m1, m4]) {
      grants.grant(owner.id, member.id, 'claude');
      const before = grants.listByGrantee(member.id);
      assert.equal((await confirm(member)).status, 409);
      assert.deepEqual(grants.listByGrantee(member.id), before);
      grants.revoke(owner.id, member.id, 'claude');
    }
    grants.select(member.id, 'claude', m4.id);
    assert.equal((await confirm(member)).status, 409);
    assert.equal(grants.getSelection(member.id, 'claude')?.ownerUserId, m4.id);
    grants.select(member.id, 'claude', m1.id);
    unlinkClaude(member);
    assert.equal((await confirm(member)).status, 409);
    assert.equal(grants.getSelection(member.id, 'claude')?.ownerUserId, m1.id);
  });

  it('requires an explicit valid choice and refuses the named credential path', async () => {
    const { member, grants } = await lostGrant('confirm-named');
    assert.equal((await call('PUT', endpoint, member, { confirmLostOwnerUserId: m1.id })).status, 400);
    assert.equal((await call('PUT', endpoint, member, { ...body, confirmLostOwnerUserId: true })).status, 400);
    const previous = process.env.NASSAJ_MULTI_CREDENTIALS;
    try {
      process.env.NASSAJ_MULTI_CREDENTIALS = '1';
      assert.equal((await confirm(member)).status, 409);
      assert.equal(grants.getSelection(member.id, 'claude')?.ownerUserId, m1.id);
    } finally {
      if (previous === undefined) delete process.env.NASSAJ_MULTI_CREDENTIALS;
      else process.env.NASSAJ_MULTI_CREDENTIALS = previous;
    }
  });
});
