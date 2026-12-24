/**
 * T-2260: which words of a harness mean "the provider refused this account". The refused messages
 * are the harness's own (Codex 0.179.0 captured against a local server that answers 401; the others
 * from the program's text or the provider's documentation). Runner: node:test.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, it } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the credentials API sandbox, shared with its suites.
import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('rejection');
const { providerRefusal, refusedByWords } = await import('./credential-rejection.js');

before(() => api.flag(true));
after(async () => { api.flag(false); await api.close(); });

const CODEX = 'unexpected status 401 Unauthorized: Incorrect API key provided: sk-fake***0000. You can find your API key at https://platform.openai.com/account/api-keys., url: http://127.0.0.1:39401/v1/responses';
const REFUSED: Record<string, string[]> = {
  codex: [
    CODEX, 'exceeded retry limit, last status: 401 Unauthorized',
    'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
  ],
  agy: [
    "Error: authentication required. Run 'agy login' to log in, then retry.",
    'agy authentication required for this account. Sign in to Antigravity and try again.',
  ],
  dsh: ['Authentication Fails, Your api key: ****0000 is invalid', 'Internal error: 401 Authentication Fails, Your api key: ****0000 is invalid'],
};
const OTHERS = [
  // One of Codex's five tries, not the end of the turn.
  `Reconnecting... 1/5 (${CODEX})`,
  'MCP server "github" failed to start: 401 Unauthorized',
  'MCP client for `github` failed to start: unexpected status 401 Unauthorized: bad token',
  'curl: (22) The requested URL returned error: 401',
  'Command failed: HTTP/1.1 401 Unauthorized {"error":"Invalid API key"}',
  'The user asked what "unexpected status 401 Unauthorized" and "Authentication Fails" mean.',
  'Error: MCP server github: authentication required',
  '', 'spawn ENOENT',
];

for (const [harness, messages] of Object.entries(REFUSED)) {
  it(`${harness}: its provider's refusal, and nothing that only quotes one`, () => {
    for (const message of messages) {
      const refusal = refusedByWords(harness, message);
      assert.equal(refusal?.code, 'credential_rejected', message);
      assert.equal(refusal?.reason.slice(0, 20), message.slice(0, 20));
    }
    for (const message of OTHERS) assert.equal(refusedByWords(harness, message), null, message);
  });
}

it('the reason carries no key and is bounded; the flag off says nothing', () => {
  const key = `sk-ant-api03-${crypto.randomBytes(40).toString('hex')}`;
  const reason = providerRefusal(`HTTP 401 for ${key} ${'x '.repeat(2000)}`)?.reason ?? '';
  assert.equal(reason.includes(key), false);
  assert.ok(reason.length <= 1000);
  const glm = `${crypto.randomBytes(16).toString('hex')}.${crypto.randomBytes(8).toString('hex')}`;
  const requestId = `req_${crypto.randomBytes(12).toString('hex')}`;
  assert.equal(providerRefusal(`HTTP 401: key ${glm} is invalid (${requestId})`)?.reason,
    `HTTP 401: key [masked:key] is invalid (${requestId})`);
  api.flag(false);
  assert.equal(providerRefusal('HTTP 401'), null);
  assert.equal(refusedByWords('codex', CODEX), null);
  api.flag(true);
});
