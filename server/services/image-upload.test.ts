/** B-2018: v2.3.3.20 posts multipart images, then sends options.images unchecked. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

const MB = 1024 * 1024;
// Scale only the transport and its raw byte ceiling. Keep multipart, base64, JSON and ws real.
const frameBytes = 2 * MB;
const legacyBytes = frameBytes - 256 * 1024;
const count = 15;
const limits = { imageMaxCount: count, imageMaxMb: 5, imageMaxTotalBytes: frameBytes * 3 / 4 };
mock.module('./image-limits.js', {
  namedExports: { BYTES_PER_MB: MB, IMAGE_FRAME_BYTES: frameBytes, readImageLimits: () => limits },
});
const { handleImageUpload } = await import('./image-upload.js');

const staging = await mkdtemp(path.join(tmpdir(), 'image-upload-'));
const app = express();
app.post('/upload-images', (req, res) => handleImageUpload(req, res, staging));
const http = app.listen(0, '127.0.0.1');
await once(http, 'listening');
const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
const ws = new WebSocketServer({ server: http, maxPayload: frameBytes });
ws.on('connection', peer => {
  peer.on('error', error => assert.equal((error as NodeJS.ErrnoException).code, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'));
  peer.on('message', () => peer.close(1000));
});

after(async () => {
  for (const peer of ws.clients) peer.terminate();
  ws.close();
  await new Promise<void>(resolve => http.close(() => resolve()));
  await rm(staging, { recursive: true, force: true });
});

function legacyCommand(images: unknown[]) {
  return JSON.stringify({
    type: 'claude-command', command: 'اشرح الصور المرفقة',
    options: {
      projectPath: '/project', cwd: '/project', sessionId: null, resume: false, toolsSettings: {},
      permissionMode: 'default', model: 'opus', sessionSummary: null, images, clientMsgId: 'id-1',
      receiptPayload: { version: 1, kind: 'text', imageCount: images.length, fileCount: 0 },
    },
  });
}

async function send(images: unknown[]) {
  const client = new WebSocket('ws://' + host + '/ws');
  try {
    await once(client, 'open');
    const closed = once(client, 'close');
    client.send(legacyCommand(images));
    return (await closed)[0];
  } finally {
    client.terminate();
  }
}

async function upload(size: number, check?: string, padding = 0, imageCount = count) {
  const data = new Blob([new Uint8Array(size)], { type: 'image/png' });
  const form = new FormData();
  for (let i = 0; i < imageCount; i++) form.append('images', data, 'x'.repeat(i ? 0 : padding) + 'photo.png');
  const headers = new Headers();
  if (check !== undefined) headers.set('X-Nassaj-Image-Frame-Check', check);
  const response = await fetch('http://' + host + '/upload-images', { method: 'POST', headers, body: form });
  const body = await response.json() as { images: unknown[]; code?: string };
  assert.deepEqual(await readdir(staging), []);
  return { status: response.status, body };
}

// Evaluate the unscaled case without ever allocating the 75 MiB of source images.
function measure(size: number) {
  const images = Array.from({ length: count }, () => ({
    name: 'photo.png', data: 'data:image/png;base64,', size, mimeType: 'image/png',
  }));
  const dataBytes = count * 4 * Math.ceil(size / 3);
  return {
    response: Buffer.byteLength(JSON.stringify({ images })) + dataBytes,
    command: Buffer.byteLength(legacyCommand(images)) + dataBytes,
  };
}

test('the old 15 × 5 MiB picker permits an upload that only overflows inside the chat command', () => {
  const original = new WebSocketServer({ noServer: true });
  const capacity = original.options.maxPayload;
  original.close();
  const { response, command } = measure(5 * MB - 80);
  assert.equal(capacity, 100 * MB);
  assert.ok(response < capacity);
  assert.ok(command > capacity);
});

test('an upload that would disconnect a legacy chat is refused before a send', async () => {
  const size = Math.floor(limits.imageMaxTotalBytes / count) - 80;
  // Replay what the old client would have sent, using the same image response
  // a client with its own final frame check may still receive.
  const checked = await upload(size, '1');
  assert.equal(checked.status, 200);
  assert.equal(Buffer.byteLength(JSON.stringify(checked.body)), measure(size).response);
  assert.equal(await send(checked.body.images), 1009);

  for (const signal of [undefined, '0', 'true', '1, 1']) {
    const { status, body } = await upload(size, signal);
    assert.equal(status, 413, `unexpected acceptance with check=${signal}`);
    assert.equal(body.code, 'image_limit_exceeded');
    assert.ok(!('images' in body));
  }
});

for (const [kind, ceiling, signal] of [
  ['legacy', legacyBytes, undefined],
  ['checked', frameBytes, '1'],
] as const) {
  test(`${kind} upload accepts its exact JSON limit and rejects one extra byte`, async () => {
    const size = Math.floor(ceiling * 3 / 4 / count) - 80;
    // Pad one filename so base64's four-byte alignment cannot skip the boundary.
    const padding = ceiling - measure(size).response;
    const accepted = await upload(size, signal, padding);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.images.length, count);
    assert.equal(Buffer.byteLength(JSON.stringify(accepted.body)), ceiling);
    if (kind === 'legacy') assert.equal(await send(accepted.body.images), 1000);

    const refused = await upload(size, signal, padding + 1);
    assert.equal(refused.status, 413);
    assert.equal(refused.body.code, 'image_limit_exceeded');
    assert.ok(!('images' in refused.body));
  });
}

test('declaring a frame check cannot raise the image count or raw byte limit', async () => {
  const tooMany = await upload(16, '1', 0, count + 1);
  assert.equal(tooMany.status, 413);
  assert.equal(tooMany.body.code, 'image_limit_exceeded');
  const tooLarge = await upload(limits.imageMaxTotalBytes + 1, '1', 0, 1);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, 'image_limit_exceeded');
});

// B-2028 A9: a proxy or tunnel may forward the body chunked, with no Content-Length.
type Reply = { status: number; body: { images?: unknown[]; code?: string } };

function chunkedUpload(chunks: AsyncIterable<Uint8Array>, contentType: string) {
  return new Promise<Reply>((resolve, reject) => {
    const req = request('http://' + host + '/upload-images', {
      method: 'POST', headers: { 'Content-Type': contentType, 'Transfer-Encoding': 'chunked' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    // The server may close the socket after its early refusal; only the response matters.
    (async () => {
      for await (const chunk of chunks) {
        if (req.destroyed) return;
        if (!req.write(chunk)) await once(req, 'drain');
      }
      req.end();
    })().catch(() => {});
  });
}

async function multipart(size: number, imageCount = 1) {
  const form = new FormData();
  const data = new Blob([new Uint8Array(size)], { type: 'image/png' });
  for (let i = 0; i < imageCount; i++) form.append('images', data, 'photo.png');
  const response = new Response(form);
  return { body: new Uint8Array(await response.arrayBuffer()), type: response.headers.get('content-type')! };
}

async function* inChunks(bytes: Uint8Array, size = 64 * 1024) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

async function stagingEmpties() {
  for (let i = 0; i < 50 && (await readdir(staging)).length; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(await readdir(staging), []);
}

test('a chunked upload within the limit is accepted without a Content-Length', async () => {
  const { body, type } = await multipart(256 * 1024, 2);
  const result = await chunkedUpload(inChunks(body), type);
  assert.equal(result.status, 200);
  assert.equal(result.body.images?.length, 2);
  await stagingEmpties();
});

test('a chunked upload over the byte limit is refused with 413', async () => {
  const { body, type } = await multipart(limits.imageMaxTotalBytes + 2 * MB);
  const result = await chunkedUpload(inChunks(body), type);
  assert.equal(result.status, 413);
  assert.equal(result.body.code, 'image_limit_exceeded');
  await stagingEmpties();
});

test('an endless chunked body is cut off at the limit instead of drained', async () => {
  const { type } = await multipart(1);
  const boundary = type.split('boundary=')[1];
  const head = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="images"; `
    + 'filename="a.png"\r\nContent-Type: image/png\r\n\r\n');
  async function* endless() {
    yield head;
    for (;;) yield new Uint8Array(64 * 1024);
  }
  const result = await chunkedUpload(endless(), type);
  assert.equal(result.status, 413);
  assert.equal(result.body.code, 'image_limit_exceeded');
  await stagingEmpties();
});
