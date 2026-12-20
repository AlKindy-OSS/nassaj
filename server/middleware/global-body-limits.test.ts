import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  bodyParserErrorResponse, createGlobalBodyParsers, isPayloadTooLargeError, parseBodyAfterCredential,
} from './global-body-limits.js';

function request(body: string, contentType: string) {
  const req = Readable.from([body]) as Readable & {
    headers: Record<string, string>;
    method: string;
    url: string;
    body?: unknown;
  };
  req.headers = {
    'content-type': contentType,
    'content-length': String(Buffer.byteLength(body)),
  };
  req.method = 'POST';
  req.url = '/unauthenticated';
  return req;
}

async function invoke(parser: Function, req: Readable) {
  return new Promise<unknown>((resolve) => {
    parser(req, {}, (error?: unknown) => resolve(error ?? null));
  });
}

test('oversized unauthenticated JSON is rejected with 413 before the handler', async () => {
  const [jsonParser] = createGlobalBodyParsers();
  const error = await invoke(
    jsonParser,
    request(JSON.stringify({ value: 'x'.repeat(1024 * 1024) }), 'application/json'),
  ) as { status?: number };
  assert.equal(error?.status, 413);
  assert.equal(isPayloadTooLargeError(error), true);
});

test('only body-parser oversize errors map to the public 413 contract', () => {
  assert.equal(isPayloadTooLargeError({ status: 413 }), true);
  assert.equal(isPayloadTooLargeError({ type: 'entity.too.large' }), true);
  assert.equal(isPayloadTooLargeError(new Error('synthetic')), false);
});

test('multipart remains unparsed by the global JSON and urlencoded parsers', async () => {
  const req = request('--synthetic--\r\n', 'multipart/form-data; boundary=synthetic');
  for (const parser of createGlobalBodyParsers()) {
    assert.equal(await invoke(parser, req), null);
  }
  assert.deepEqual(req.body, {}, 'multipart bytes are not parsed into application fields');
  assert.equal(req.readableEnded, false, 'multipart stream remains available to its route parser');
});

test('T-2200: an unsupported charset or encoding keeps its 415, never remapped to 400', async () => {
  const [jsonParser] = createGlobalBodyParsers();
  const charset = await invoke(jsonParser, request('{}', 'application/json; charset=klingon')) as { status?: number };
  assert.equal(charset?.status, 415);
  assert.equal(bodyParserErrorResponse(charset)?.status, 415);
  const encodingReq = request('{}', 'application/json');
  encodingReq.headers['content-encoding'] = 'klingon';
  const encoding = await invoke(jsonParser, encodingReq) as { status?: number };
  assert.equal(encoding?.status, 415);
  assert.equal(bodyParserErrorResponse(encoding)?.status, 415);
  const malformed = await invoke(jsonParser, request('{"broken":', 'application/json'));
  assert.deepEqual([bodyParserErrorResponse(malformed)?.status,
    bodyParserErrorResponse(malformed)?.body.error.code], [400, 'INVALID_REQUEST_BODY']);
  assert.equal(bodyParserErrorResponse(new Error('synthetic')), null);
});

test('T-2200: a credential check that fails with next(err) propagates it and parses nothing', async () => {
  const failure = new Error('credential check failed');
  const guarded = parseBodyAfterCredential((_req: unknown, _res: unknown, next: (error?: unknown) => void) => next(failure));
  const req = request('{"never":"parsed"}', 'application/json');
  const error = await invoke(guarded, req);
  assert.equal(error, failure);
  assert.equal(req.body, undefined, 'the body is never parsed after a failed credential check');
  assert.equal(req.readableEnded, false, 'the request stream is left unread');
});

test('T-2200: a credential check that passes parses the body before the route', async () => {
  const guarded = parseBodyAfterCredential((_req: unknown, _res: unknown, next: (error?: unknown) => void) => next());
  const req = request('{"parsed":true}', 'application/json');
  assert.equal(await invoke(guarded, req), null);
  assert.deepEqual(req.body, { parsed: true });
});
