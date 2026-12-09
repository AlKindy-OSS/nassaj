/**
 * stub-proxy — the fake Anthropic side of the B-1915 refresh interop probe.
 *
 * One local HTTP proxy (127.0.0.1, random port) that the real Claude CLI is
 * pointed at with HTTPS_PROXY + NODE_EXTRA_CA_CERTS (both documented in the
 * Claude Code network-config docs). It never forwards anything to the network:
 *
 *   - CONNECT platform.claude.com / api.anthropic.com is terminated here with a
 *     leaf certificate signed by a throwaway CA; any other host gets 403.
 *   - POST https://platform.claude.com/v1/oauth/token is the stub token endpoint
 *     with refresh-token rotation: every refresh token works once; a reused or
 *     unknown one gets 400 invalid_grant.
 *   - api.anthropic.com answers 400 to /v1/messages (so `claude -p` exits fast)
 *     and 404 elsewhere; the bearer it was sent is recorded (which token the
 *     CLI used after the refresh).
 *   - POST http://127.0.0.1:<port>/nassaj/token is the same token endpoint for
 *     Nassaj's refresher, called directly by the harness.
 *
 * Tokens are random fakes. The log holds token ids (rt3, at3) only.
 */

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const MITM_HOSTS = new Set(['platform.claude.com', 'api.anthropic.com']);
const TOKEN_LIFETIME_S = 8 * 3600;
const SCOPE = 'user:inference user:profile user:sessions:claude_code';

/** Throwaway CA + leaf for the MITM hosts, written under `dir` (openssl). */
export function makeCertificates(dir) {
  const run = (args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem',
    '-days', '1', '-subj', '/CN=nassaj-refresh-probe-ca']);
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr',
    '-subj', '/CN=platform.claude.com']);
  fs.writeFileSync(path.join(dir, 'leaf.ext'),
    `subjectAltName=${[...MITM_HOSTS].map((host) => `DNS:${host}`).join(',')}\n`
    + 'extendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
  run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'leaf.pem', '-days', '1', '-extfile', 'leaf.ext']);
  return { caPath: path.join(dir, 'ca.pem'), key: fs.readFileSync(path.join(dir, 'leaf.key')), cert: fs.readFileSync(path.join(dir, 'leaf.pem')) };
}

/** Token issuer with single-use refresh tokens. */
class TokenBook {
  constructor() { this.reset(); }

  reset() {
    this.n = 0;
    this.byToken = new Map(); // token -> { id, kind, spent }
    this.log = [];
  }

  issue(kind) {
    this.n += 1;
    const token = `probe-${kind}-${this.n}-${crypto.randomBytes(12).toString('hex')}`;
    this.byToken.set(token, { id: `${kind}${this.n}`, kind, spent: false });
    return token;
  }

  idOf(token) { return this.byToken.get(token)?.id ?? (token ? 'unknown' : 'none'); }

  /** Seeds a fresh pair (what /login would have written). */
  seed() { return { accessToken: this.issue('at'), refreshToken: this.issue('rt') }; }

  /** One exchange, decided atomically at answer time. */
  exchange(refreshToken, client, receivedAt) {
    const entry = this.byToken.get(refreshToken);
    const base = { client, rtIn: this.idOf(refreshToken), receivedAt, answeredAt: Date.now() };
    if (!entry || entry.kind !== 'rt' || entry.spent) {
      this.log.push({ ...base, result: entry?.spent ? 'invalid_grant_reused' : 'invalid_grant_unknown' });
      return null;
    }
    entry.spent = true;
    const tokens = { access_token: this.issue('at'), refresh_token: this.issue('rt') };
    this.log.push({ ...base, result: 'rotated', rtOut: this.idOf(tokens.refresh_token), atOut: this.idOf(tokens.access_token) });
    return { ...tokens, expires_in: TOKEN_LIFETIME_S, token_type: 'Bearer', scope: SCOPE };
  }

  /** The newest refresh token issued and whether it is still unspent. */
  latestRefresh() {
    let latest = null;
    for (const [token, entry] of this.byToken) if (entry.kind === 'rt') latest = { token, ...entry };
    return latest;
  }
}

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', () => resolve(''));
});

const sendJson = (res, status, body) => {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/**
 * Starts the proxy. `delays` = { cli, nassaj }: ms before answering a token
 * request, or 'hang' to never answer. Emits 'token-request' ({ client }).
 */
export async function startStubProxy(certDir) {
  const { caPath, key, cert } = makeCertificates(certDir);
  const book = new TokenBook();
  const events = new EventEmitter();
  const state = { delays: { cli: 0, nassaj: 0 }, apiCalls: [], refused: [] };

  const answerToken = async (req, res, client) => {
    const receivedAt = Date.now();
    let refreshToken = '';
    try { refreshToken = JSON.parse(await readBody(req)).refresh_token ?? ''; } catch { /* not JSON */ }
    events.emit('token-request', { client, rtIn: book.idOf(refreshToken) });
    const delay = state.delays[client];
    if (delay === 'hang') {
      book.log.push({ client, rtIn: book.idOf(refreshToken), receivedAt, result: 'hung_never_answered' });
      return;
    }
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (req.socket.destroyed) {
      book.log.push({ client, rtIn: book.idOf(refreshToken), receivedAt, result: 'client_gone_not_rotated' });
      return;
    }
    const tokens = book.exchange(refreshToken, client, receivedAt);
    if (tokens) sendJson(res, 200, tokens);
    else sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid refresh token' });
  };

  const mitm = https.createServer({ key, cert }, async (req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0];
    const url = new URL(req.url ?? '/', `https://${host}`);
    if (host === 'platform.claude.com' && req.method === 'POST' && url.pathname === '/v1/oauth/token') {
      await answerToken(req, res, 'cli');
      return;
    }
    await readBody(req);
    if (host === 'api.anthropic.com') {
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      state.apiCalls.push({ at: Date.now(), path: url.pathname, bearer: book.idOf(bearer) });
      if (url.pathname === '/v1/messages') {
        sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'refresh probe stub: no inference' } });
        return;
      }
    }
    sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'refresh probe stub' } });
  });
  mitm.on('tlsClientError', () => {});

  const proxy = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/nassaj/token') {
      await answerToken(req, res, 'nassaj');
      return;
    }
    state.refused.push(`http ${req.method} ${String(req.headers.host ?? '')}`);
    sendJson(res, 403, { error: 'refresh probe proxy forwards nothing' });
  });
  proxy.on('connect', (req, socket) => {
    socket.on('error', () => {});
    const host = String(req.url ?? '').split(':')[0];
    if (!MITM_HOSTS.has(host)) {
      state.refused.push(`connect ${host}`);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    mitm.emit('connection', socket);
  });

  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (proxy.address());

  return {
    port,
    caPath,
    book,
    events,
    state,
    proxyUrl: `http://127.0.0.1:${port}`,
    nassajTokenUrl: `http://127.0.0.1:${port}/nassaj/token`,
    /** Clears the book and the recorded calls between scenario runs. */
    resetRun() {
      book.reset();
      state.apiCalls = [];
      state.refused = [];
      state.delays = { cli: 0, nassaj: 0 };
    },
    close: () => new Promise((resolve) => {
      proxy.closeAllConnections?.();
      mitm.closeAllConnections?.();
      proxy.close(() => resolve(undefined));
    }),
  };
}
