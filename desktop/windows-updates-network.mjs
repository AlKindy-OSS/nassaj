/** The network of the update tests, all on this computer: the releases, a connection that can be cut, and a patient model. */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { REPOSITORY, startReleases } from './feed.fixture.cjs';
import { INSTALLER_NAME } from './product.cjs';

const HOST = '127.0.0.1';
/** Packed into the test installers (`--feed`), so it cannot be a free port of the moment. */
export const FEED_PORT = 18931;
/** Saved in the data of the test user, so it must be the same in every step. */
export const MODEL_PORT = 18932;
export const FEED_ADDRESS = `http://${HOST}:${FEED_PORT}${REPOSITORY}`;
const BLOCK_EVERY_MS = 1500;
const LONGEST_ANSWER_MS = 10 * 60_000;

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, HOST, () => resolve(server.address().port));
});

/** Join two connections; the end or the loss of one is that of the other. */
function join(one, other) {
  for (const [from, to] of [[one, other], [other, one]]) {
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
    from.pipe(to);
  }
}

/**
 * The releases that both test installers follow. `offer(version, installer)` publishes the file under that
 * version, or nothing for Windows without one; `spoil()` changes one byte of the next downloads until `mend()`.
 */
export async function startFeed({ port = FEED_PORT } = {}) {
  const closers = [];
  const releases = await startReleases({ after: (close) => closers.push(close) });
  const front = net.createServer((socket) => join(socket, net.connect(releases.port, HOST)));
  const actual = await listen(front, port);
  let bytes = null;
  releases.offer(null);
  return {
    address: `http://${HOST}:${actual}${REPOSITORY}`,
    offer(version, installer) {
      bytes = installer ? fs.readFileSync(installer) : null;
      releases.offer(version, bytes ?? undefined);
    },
    spoil() {
      const spoiled = Buffer.from(bytes);
      spoiled[spoiled.length - 1] ^= 1;
      releases.answers[INSTALLER_NAME] = (_, response) => response.end(spoiled);
    },
    mend: () => { delete releases.answers[INSTALLER_NAME]; },
    /** How often the installer was asked for since the last call. */
    downloads: () => releases.asked().filter((line) => line.endsWith(INSTALLER_NAME) && !line.includes('/stored/')).length,
    close() {
      front.close();
      for (const close of closers) close();
    },
  };
}

/** A proxy (CONNECT) that refuses everything until `open()`: the connection of a computer that comes back. */
export async function startConnection() {
  let isOpen = false;
  let refused = 0;
  const server = http.createServer((_, response) => response.writeHead(405).end());
  server.on('connect', (request, socket, head) => {
    socket.on('error', () => socket.destroy()); // Whoever asked may leave without a word.
    if (!isOpen) {
      refused += 1;
      socket.end('HTTP/1.1 503 Offline\r\n\r\n');
      return;
    }
    const { hostname, port } = new URL(`http://${request.url}`);
    const target = net.connect(Number(port) || 443, hostname, () => {
      socket.write('HTTP/1.1 200 Connected\r\n\r\n');
      target.write(head);
    });
    join(socket, target);
  });
  const port = await listen(server, 0);
  return { address: `http://${HOST}:${port}`, open: () => { isOpen = true; }, refused: () => refused, close: () => { server.closeAllConnections(); server.close(); } };
}

const json = (response, body) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
};

/** Send `texts` as the blocks of one answer of Claude; Nassaj shows an answer block by block. */
async function answer(response, model, texts) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  send({ type: 'message_start', message: { id: `patient-${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 1 } } });
  let index = 0;
  for await (const text of texts) {
    if (response.destroyed) return;
    send({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    send({ type: 'content_block_stop', index });
    index += 1;
  }
  send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: index } });
  send({ type: 'message_stop' });
  response.end();
}

/** The name of the turn in the last message that has one; earlier turns come with every request. */
export function turnOf({ messages = [] }) {
  const named = messages.filter(({ role }) => role === 'user').flatMap((message) => JSON.stringify(message).match(/run-[a-z0-9]+/g) ?? []);
  return named.at(-1)?.slice('run-'.length) ?? null;
}

/**
 * A model for Claude Code that answers "run-<name>" with "part-<name>-0", "part-<name>-1" and so on until
 * `release(name)`, then with "end-<name>". So a test decides how long a turn runs.
 */
export async function startPatientModel(id, { port = MODEL_PORT, everyMs = BLOCK_EVERY_MS } = {}) {
  const released = new Set();
  async function* parts(name) {
    const deadline = Date.now() + LONGEST_ANSWER_MS;
    for (let index = 0; index < 2 || (!released.has(name) && Date.now() < deadline); index += 1) {
      yield `part-${name}-${index} `;
      await delay(everyMs);
    }
    yield `end-${name}`;
  }
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request.setEncoding('utf8')) raw += chunk;
    if (request.url.startsWith('/v1/models')) return json(response, { data: [{ id }] });
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return json(response, { input_tokens: 1 });
    const body = JSON.parse(raw);
    // Claude also asks for a title or a summary; those requests have no tools and get a short answer.
    const name = body.tools?.length ? turnOf(body) : null;
    return answer(response, id, name ? parts(name) : ['done']);
  });
  const actual = await listen(server, port);
  return { url: `http://${HOST}:${actual}`, release: (name) => released.add(name), close: () => { server.closeAllConnections(); server.close(); } };
}
