import assert from 'node:assert/strict';
import test from 'node:test';

import { hasBase64Alphabet, splitImageDataUrl } from './image-data-url.js';

test('image URLs keep MIME subtypes and payload bytes intact', () => {
  for (const mimeType of ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    const base64Data = 'Ab9+/w==';
    assert.deepEqual(splitImageDataUrl(`data:${mimeType};base64,${base64Data}`), { mimeType, base64Data });
  }
});

test('image URL parsing rejects missing fields, extra parameters and broken lines', () => {
  for (const bad of [null, 42, {}, 'data:image/png', 'data:;base64,AA==', 'data:image/png;base64,',
    'data:image/png;charset=utf-8;base64,AA==', 'data:image/png;binary,AA==']) {
    assert.equal(splitImageDataUrl(bad), null);
  }
  for (const breakChar of ['\n', '\r', '\u2028', '\u2029']) {
    assert.equal(splitImageDataUrl(`data:image/png;base64,A${breakChar}A==`), null);
  }
});

test('base64 payloads permit only standard alphabet characters and up to two trailing pads', () => {
  for (const body of ['Ab9+', '/w==', 'AAA=']) assert.equal(hasBase64Alphabet(body), true);
  for (const body of ['', '=', '==', 'A===', 'A=A=', 'AA-_', 'A A=', 'A*==', 'Aب==']) {
    assert.equal(hasBase64Alphabet(body), false);
  }
});
