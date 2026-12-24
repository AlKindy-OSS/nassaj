/**
 * ADR-273 P3 on the hosted vendors (glm, and the kimi runtime it shares): the chat's id is minted by the server, and
 * the chat is pinned there to the key its request carried. Real gate, registry and key store; only the
 * vendor's HTTP endpoint is a stand-in. Runner: node:test.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the credentials API sandbox, shared with its suites.
import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('vendor-pin');
const { member, flag, addKey, database, sandbox } = api;
const { createVendorSpawn } = await import('./vendor-runtime.js');
const { admitCredentialTurn, CREDENTIAL_HANDLE } = await import('@/services/isolation/credential-gate.js');

const authorizations: string[] = [];
/** The HTTP status and body the vendor answers with; null = the ordinary reply. */
let refusal: { status: number, body: string } | null = null;
const realFetch = globalThis.fetch;
const REPLY = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';

/** One hosted turn, admitted as the chat socket admits it; returns the frames and the noted pins. */
async function turn(vendor: string, user: number, options: { sessionId?: string, credentialId?: string } = {}) {
  const sent: Array<Record<string, any>> = [];
  const noted: string[] = [];
  const writer = {
    userId: user, send: (frame: Record<string, any>) => sent.push(frame), setSessionId() {},
    noteTurnCredential: (_sessionId: string, report: { ranOnCredentialId: string }) => { noted.push(report.ranOnCredentialId); },
  };
  const admitted = admitCredentialTurn({
    actor: user, provider: vendor, sessionId: options.sessionId ?? null, requestedCredentialId: options.credentialId ?? null,
  });
  await createVendorSpawn(vendor as never)('hello', { cwd: sandbox, sessionId: options.sessionId, [CREDENTIAL_HANDLE]: admitted }, writer);
  const sessionId = options.sessionId ?? sent.find((frame) => frame.kind === 'session_created')?.newSessionId as string;
  return { sessionId, noted, paidWith: authorizations.at(-1), error: sent.find((frame) => frame.kind === 'error') };
}

before(() => {
  process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
  mock.method(globalThis, 'fetch', async (url: string, init: { headers: Record<string, string> }) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init as RequestInit);
    authorizations.push(new Headers(init.headers).get('authorization') ?? '');
    if (refusal) return new Response(refusal.body, { status: refusal.status });
    return new Response(REPLY, { headers: { 'content-type': 'text/event-stream' } });
  });
});
after(async () => { mock.restoreAll(); flag(false); delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS; await api.close(); });

describe('a hosted chat keeps the key it started on', () => {
  for (const vendor of ['kimi', 'glm']) {
    it(vendor, async () => {
      flag(true);
      const user = member(`vendor-${vendor}`);
      const work = await addKey(user, vendor, 'Work', `${vendor}-work-key`);
      const home = await addKey(user, vendor, 'Home', `${vendor}-home-key`);
      const first = await turn(vendor, user, { credentialId: work });
      assert.equal(first.paidWith, `Bearer ${vendor}-work-key`);
      assert.equal(database.credentialRegistryDb.getPin(first.sessionId, user, vendor), work);
      assert.deepEqual(first.noted, [work]);
      const resumed = await turn(vendor, user, { sessionId: first.sessionId });
      assert.equal(resumed.paidWith, `Bearer ${vendor}-work-key`);
      await assert.rejects(turn(vendor, user, { sessionId: first.sessionId, credentialId: home }), { code: 'CREDENTIAL_PIN_MISMATCH' });
      flag(false);
      const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
      setProviderKey(user, vendor, `${vendor}-own-key`);
      const off = await turn(vendor, user);
      assert.equal(off.paidWith, `Bearer ${vendor}-own-key`);
      assert.equal(database.credentialRegistryDb.getPin(off.sessionId, user, vendor), null);
    });
  }
});

describe('a vendor that refuses the key', () => {
  it('is told by its HTTP status, with its own words as the reason; not with the flag off', async () => {
    const user = member('vendor-refused');
    const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
    setProviderKey(user, 'glm', 'glm-refused-key');
    const outcome = async (status: number, body: string) => {
      refusal = { status, body };
      try { const { error } = await turn('glm', user); return [error?.code, error?.reason]; } finally { refusal = null; }
    };
    const body = '{"error":{"code":"1000","message":"Authentication Failed"}}';
    const words = `glm request failed (HTTP 401). ${body}`;
    assert.deepEqual(await outcome(401, body), [undefined, undefined]);
    flag(true);
    assert.deepEqual(await outcome(401, body), ['credential_rejected', words]);
    assert.deepEqual(await outcome(500, 'upstream said 401 Unauthorized'), [undefined, undefined]);
  });
});
