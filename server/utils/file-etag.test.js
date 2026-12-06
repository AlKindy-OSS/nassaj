import assert from 'node:assert/strict';
import test from 'node:test';

import { applyFileEtag, buildFileEtag, ifNoneMatchSatisfied } from './file-etag.js';

/** A response double that records headers and status. */
function responseDouble() {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    setHeader(name, value) { headers[name.toLowerCase()] = value; return res; },
    status(code) { res.statusCode = code; return res; },
  };
  return res;
}

/** A guard double whose descriptor reports a fixed stat. */
function guardDouble({ size = 5, mtimeMs = 1700000000123.9, content } = {}) {
  return { content, handle: { stat: async () => ({ size, mtimeMs }) } };
}

test('etag is weak and built from size and whole-millisecond mtime', () => {
  assert.equal(buildFileEtag({ size: 42, mtimeMs: 1700000000123.9 }), 'W/"42-1700000000123"');
  assert.equal(buildFileEtag({ size: 0, mtimeMs: 0 }), 'W/"0-0"');
});

test('a changed size or mtime changes the etag', () => {
  const base = buildFileEtag({ size: 5, mtimeMs: 1000 });
  assert.notEqual(buildFileEtag({ size: 6, mtimeMs: 1000 }), base);
  assert.notEqual(buildFileEtag({ size: 5, mtimeMs: 1001 }), base);
});

test('If-None-Match matches the exact etag and rejects others', () => {
  const etag = 'W/"5-1000"';
  assert.equal(ifNoneMatchSatisfied(etag, etag), true);
  assert.equal(ifNoneMatchSatisfied('W/"5-1001"', etag), false);
  assert.equal(ifNoneMatchSatisfied('', etag), false);
  assert.equal(ifNoneMatchSatisfied(undefined, etag), false);
  assert.equal(ifNoneMatchSatisfied(etag, ''), false);
});

test('If-None-Match uses weak comparison (W/ prefix ignored on either side)', () => {
  assert.equal(ifNoneMatchSatisfied('"5-1000"', 'W/"5-1000"'), true);
  assert.equal(ifNoneMatchSatisfied('W/"5-1000"', '"5-1000"'), true);
});

test('If-None-Match accepts a comma list and *', () => {
  const etag = 'W/"5-1000"';
  assert.equal(ifNoneMatchSatisfied('"a", W/"5-1000" , "b"', etag), true);
  assert.equal(ifNoneMatchSatisfied('"a","b"', etag), false);
  assert.equal(ifNoneMatchSatisfied('*', etag), true);
  assert.equal(ifNoneMatchSatisfied(' * ', etag), true);
});

test('applyFileEtag sets ETag and no-cache and reports freshness', async () => {
  const res = responseDouble();
  const fresh = await applyFileEtag({ headers: {} }, res, guardDouble({ size: 5, mtimeMs: 1000 }));
  assert.equal(fresh, false);
  assert.equal(res.headers.etag, 'W/"5-1000"');
  assert.equal(res.headers['cache-control'], 'no-cache');

  const again = responseDouble();
  const hit = await applyFileEtag({ headers: { 'if-none-match': 'W/"5-1000"' } }, again,
    guardDouble({ size: 5, mtimeMs: 1000 }));
  assert.equal(hit, true);
  assert.equal(again.headers.etag, 'W/"5-1000"');
});

test('applyFileEtag sizes a buffered guard by the served buffer', async () => {
  const res = responseDouble();
  await applyFileEtag({ headers: {} }, res, guardDouble({ size: 99, mtimeMs: 1000, content: Buffer.from('abc') }));
  assert.equal(res.headers.etag, 'W/"3-1000"');
});
