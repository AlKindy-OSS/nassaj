/**
 * Parity guard (B-1255, qa M1): scripts/audit-misplaced-credentials.mjs is a
 * plain node script and cannot import TypeScript, so it mirrors
 * withoutCodexApiKey. Both must leave the same auth.json behind, and the result
 * must resolve to the ChatGPT login whenever login tokens exist. A file the
 * script removes (null) is one where the writer leaves no usable credential.
 *
 * Runner: node:test (pure functions; no HOME, DB or I/O).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { withoutCodexApiKey as scriptWithoutKey } from '../../../../../scripts/audit-misplaced-credentials.mjs';

import { resolveCodexEffectiveAuth } from './codex-auth.provider.js';
import { withoutCodexApiKey } from './codex-auth-shape.js';

const login = { id_token: 'i', access_token: 'a', refresh_token: 'r', account_id: 'acct' };

/** auth.json shapes a pre-B-1251 `codex login --with-api-key` could have left. */
const SHAPES: Array<[string, Record<string, unknown>]> = [
  ['apikey mode over a ChatGPT login', { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: login, last_refresh: 't' }],
  ['no recorded mode over a ChatGPT login', { OPENAI_API_KEY: 'k', tokens: login, last_refresh: 't' }],
  ['key only, tokens null', { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null, last_refresh: null }],
  ['key only, account_id alone', { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: { account_id: 'acct' } }],
  ['key only, no mode', { OPENAI_API_KEY: 'k' }],
];

describe('audit script codex removal mirrors withoutCodexApiKey', () => {
  for (const [label, auth] of SHAPES) {
    it(label, () => {
      const writer = withoutCodexApiKey(auth);
      const script = scriptWithoutKey(auth);
      if (script === null) {
        assert.equal(resolveCodexEffectiveAuth(writer), 'none', 'the script removes only a credential-less file');
      } else {
        assert.deepEqual(script, writer);
      }
      const expected = auth.tokens === login ? 'subscription' : 'none';
      assert.equal(resolveCodexEffectiveAuth(script ?? {}), expected);
    });
  }
});
