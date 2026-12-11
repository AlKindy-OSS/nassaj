/**
 * B-1932: the steer attachments JSON written into `verdict_json` must always fit
 * the read-side cap, or a stored steer silently loses its bubble refs on reload.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { STEER_FILES_MAX, STEER_IMAGES_MAX } from '../../../../shared/session-steer.contract.js';

import { boundSteerAttachmentsJson, STEER_ATTACHMENTS_JSON_MAX } from './message-coordination.db.js';

const worstImages = Array.from({ length: STEER_IMAGES_MAX }, (_, i) => ({
  bucket: 'f'.repeat(32), name: `image_${String(9999 - i).padStart(4, '9')}.jpeg`,
}));
const worstFiles = Array.from({ length: STEER_FILES_MAX }, (_, i) => ({
  name: `${String(i).padStart(2, '0')}${'n'.repeat(253)}`, size: Number.MAX_SAFE_INTEGER,
}));

test('the worst case (max images + 20 max-length file names) fits the read limit intact', () => {
  const json = boundSteerAttachmentsJson(worstImages, worstFiles);
  assert.ok(json);
  assert.ok(json.length <= STEER_ATTACHMENTS_JSON_MAX, `${json.length} <= ${STEER_ATTACHMENTS_JSON_MAX}`);
  const parsed = JSON.parse(json) as { steerImages: unknown[]; steerFiles: unknown[] };
  assert.equal(parsed.steerFiles.length, STEER_FILES_MAX, 'nothing trimmed at the real limits');
  assert.equal(parsed.steerImages.length, new Set(worstImages.map(i => i.name)).size);
});

test('over a smaller cap, refs are trimmed deterministically from the end: files first, then images', () => {
  const images = worstImages.slice(0, 3);
  const files = worstFiles.slice(0, 3);
  const full = boundSteerAttachmentsJson(images, files)!;
  const cap = full.length - 1;
  const trimmed = JSON.parse(boundSteerAttachmentsJson(images, files, cap)!) as {
    steerImages: unknown[]; steerFiles: unknown[];
  };
  assert.deepEqual([trimmed.steerImages.length, trimmed.steerFiles.length], [3, 2]);
  assert.equal(boundSteerAttachmentsJson(images, files, cap), boundSteerAttachmentsJson(images, files, cap),
    'same input, same output');
  const onlyImages = JSON.parse(boundSteerAttachmentsJson(images, files, 120)!) as { steerImages: unknown[] };
  assert.ok(!('steerFiles' in onlyImages) && onlyImages.steerImages.length >= 1, 'files go before images');
  assert.equal(boundSteerAttachmentsJson(images, files, 10), null, 'nothing fits: no attachments JSON');
  assert.equal(boundSteerAttachmentsJson([], []), null);
});
