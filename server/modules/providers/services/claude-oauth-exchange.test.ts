/**
 * B-1926 — the Claude OAuth refresh-token exchange never follows a redirect (a
 * 307/308 would resend the refresh token to the redirect host) and never lets a
 * malformed body escape as a raw SyntaxError. Both surface as a transient typed
 * AppError (502): an upstream fault, not a credential refusal, so callers keep
 * the member linked and the grant bearer falls back to the current token.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { AppError } from '@/shared/utils.js';

import { exchangeClaudeRefreshToken } from './claude-oauth-exchange.js';

const REFRESH_TOKEN = ['sk', 'ant', 'ort01', 'test', 'refresh', 'token', 'value'].join('-');
const LEAKED_ACCESS = ['sk', 'ant', 'oat01', 'leaked', 'access'].join('-');
const SECRET_BODY = `{"access_token":"${LEAKED_ACCESS}","note":"body-snippet"}`;
const realFetch = globalThis.fetch;
const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

function stubFetch(response: () => Response): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return response();
  }) as typeof fetch;
}

/** The error carries no token and no response body, only a fixed message. */
function assertCleanUpstreamError(error: unknown): true {
  assert.ok(error instanceof AppError, `expected AppError, got ${String(error)}`);
  assert.equal(error.statusCode, 502);
  assert.equal(error.code, 'CLAUDE_USAGE_UNAVAILABLE');
  const text = `${error.message} ${JSON.stringify(error)}`;
  for (const secret of [REFRESH_TOKEN, LEAKED_ACCESS, 'body-snippet', 'evil.example']) {
    assert.ok(!text.includes(secret), `error leaks ${secret}`);
  }
  return true;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls.length = 0;
});

describe('B-1926 — a redirect from the token endpoint is refused, never followed', () => {
  for (const status of [301, 302, 307, 308]) {
    it(`${status} surfaces as a clean 502 AppError and is not followed`, async () => {
      stubFetch(() => new Response(SECRET_BODY, { status, headers: { location: 'https://evil.example/token' } }));
      await assert.rejects(exchangeClaudeRefreshToken(REFRESH_TOKEN), assertCleanUpstreamError);
      assert.equal(calls.length, 1, 'only the fixed endpoint is contacted');
      assert.equal(calls[0].url, 'https://console.anthropic.com/v1/oauth/token');
      assert.equal(calls[0].init?.redirect, 'manual', 'fetch must not follow redirects itself');
    });
  }
});

describe('B-1926 — a non-JSON 200 body is a typed error, not a raw SyntaxError', () => {
  it('surfaces as a clean 502 AppError without a response snippet', async () => {
    stubFetch(() => new Response(`<html>body-snippet ${REFRESH_TOKEN}</html>`, { status: 200 }));
    await assert.rejects(exchangeClaudeRefreshToken(REFRESH_TOKEN), assertCleanUpstreamError);
  });
});

describe('B-1926 — existing shapes are unchanged', () => {
  it('a 4xx refusal is still the 424 credential state', async () => {
    stubFetch(() => new Response('{"error":"invalid_grant"}', { status: 400 }));
    await assert.rejects(exchangeClaudeRefreshToken(REFRESH_TOKEN), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.statusCode, 424);
      return true;
    });
  });

  it('a 200 JSON body still yields the tokens', async () => {
    stubFetch(() => new Response('{"access_token":"new-at","refresh_token":"new-rt","expires_in":3600}', { status: 200 }));
    const tokens = await exchangeClaudeRefreshToken(REFRESH_TOKEN);
    assert.equal(tokens.accessToken, 'new-at');
    assert.equal(tokens.refreshToken, 'new-rt');
  });
});
