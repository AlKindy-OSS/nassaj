/**
 * ADR-280 R4 — nassaj's session relay for Antigravity and Codex SDK: a stdio MCP server that forwards to
 * nassaj's loopback listener. agy starts it from the plugin folder nassaj passes with `--add-dir`
 * (modules/providers/list/antigravity/agy-relay.ts); the file runs alone, from a copy.
 *
 * agy hands its whole environment to every MCP server, so what it carries is a secret that works
 * once: it is exchanged here, at start, for a credential that only this process's memory holds.
 * Without one (started outside nassaj, expired, already used), or in another version's folder than
 * the one nassaj named for the run, this is a server with no tools.
 */
import path from 'node:path';
import { createInterface } from 'node:readline';

// Codex waits for this required server. A failed exchange must fail startup before the model runs.
const required = process.argv[2] === '--codex';
const TIMEOUT_MS = 10_000;
const { NASSAJ_RELAY_PLUGIN: plugin, NASSAJ_RELAY_URL: relayUrl, NASSAJ_RELAY_ENROLMENT: secret } = process.env;

const post = (url, bearer, body) => fetch(url, {
  method: 'POST', redirect: 'error',
  signal: AbortSignal.timeout(TIMEOUT_MS),
  headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body,
});

/** The credential the one-time secret buys, or null. */
async function enrol() {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u.test(relayUrl) || !secret || plugin !== path.basename(import.meta.dirname)) return null;
  try {
    const response = await post(new URL('/enrol', relayUrl), secret, '{}');
    return response.ok ? (await response.json()).token : null;
  } catch {
    return null;
  }
}

/** What this server says when the relay does not answer for it. */
function answerAlone({ method, params }) {
  if (method === 'initialize') {
    return { result: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'nassaj_relay', version: '1.0.0' } } };
  }
  if (method === 'tools/list') return { result: { tools: [] } };
  if (method === 'ping') return { result: {} };
  if (method === 'tools/call') {
    return { result: { isError: true, content: [{ type: 'text', text: 'refused: the session relay is not available in this run' }] } };
  }
  return { error: { code: -32601, message: 'Method not found' } };
}

/** The relay's answer to one request, or null when it gave none. */
async function askRelay(token, line) {
  try {
    const response = token ? await post(relayUrl, token, line) : null;
    return response?.status === 200 ? await response.json() : null;
  } catch {
    return null;
  }
}

const token = await enrol();
if (required && !token) process.exit(1);
createInterface({ input: process.stdin }).on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message?.id === undefined) return; // A notification: the relay keeps no session to tell.
  const reply = await askRelay(token, line);
  if (required && !reply && ['initialize', 'tools/list'].includes(message.method)) process.exit(1);
  const answer = reply ?? { jsonrpc: '2.0', id: message.id, ...answerAlone(message) };
  process.stdout.write(`${JSON.stringify(answer)}\n`);
});
