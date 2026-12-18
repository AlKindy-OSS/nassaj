import { promises as fs } from 'node:fs';
import path from 'node:path';

import { BYTES_PER_MB, IMAGE_FRAME_BYTES, readImageLimits } from './image-limits.js';
import { sanitizeSvg } from './svg-sanitizer.js';
import { buildTempUploadMulter } from './temp-upload-multer.js';

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']);
// Older clients add the prompt and command metadata without checking the final WebSocket frame.
const LEGACY_COMMAND_RESERVE_BYTES = 256 * 1024;
// Room for multipart part headers and boundaries on top of the image bytes.
const MULTIPART_OVERHEAD_BYTES = BYTES_PER_MB;

/**
 * Feed busboy while counting body bytes, so a chunked body (no Content-Length, as some
 * proxies and tunnels forward it) is bounded too. Past the cap: stop parsing, which makes
 * multer remove what it staged, refuse at once, and drop the connection instead of draining.
 */
function capBodyStream(res, cap, limits) {
  return (req, busboy) => {
    let received = 0;
    const count = (chunk) => {
      received += chunk.length;
      if (received <= cap) return;
      req.off('data', count);
      req.unpipe(busboy);
      busboy.destroy(Object.assign(new Error('Upload body exceeds the image limit'), { code: 'LIMIT_REQUEST_BYTES' }));
      res.once('finish', () => req.destroy());
      res.set('Connection', 'close');
      tooLarge(res, limits);
    };
    req.on('data', count);
    req.pipe(busboy);
  };
}

async function receiveImages(req, res, dir, limits) {
  const upload = await buildTempUploadMulter({
    streamHandler: capBodyStream(res, limits.imageMaxTotalBytes + MULTIPART_OVERHEAD_BYTES, limits),
    destination: (_req, _file, done) => done(null, dir),
    fileFilter: (_req, file, done) => {
      if (IMAGE_MIMES.has(file.mimetype)) done(null, true);
      else done(new Error('Invalid image type'));
    },
    // Busboy raises LIMIT_FILE_SIZE when the limit is reached, including equality.
    maxSizeBytes: limits.imageMaxMb * BYTES_PER_MB + 1,
    maxCount: limits.imageMaxCount,
  });
  return new Promise((resolve) => upload.array('images', limits.imageMaxCount)(req, res, resolve));
}

async function encodeImage(file) {
  const mimeType = file.mimetype;
  let bytes = await fs.readFile(file.path);
  if (mimeType === 'image/svg+xml' || path.extname(file.originalname).toLowerCase() === '.svg') {
    const clean = sanitizeSvg(bytes.toString('utf8'));
    if (!clean) return null;
    bytes = Buffer.from(clean, 'utf8');
  }
  return { name: file.originalname, data: `data:${mimeType};base64,${bytes.toString('base64')}`, size: bytes.length, mimeType };
}

function tooLarge(res, limits, error = 'Image upload exceeds the current limits.') {
  return res.status(413).json({ error, code: 'image_limit_exceeded', ...limits });
}

/** Accept disk-staged images only after the caller has authenticated and checked project visibility. */
export async function handleImageUpload(req, res, dir) {
  const limits = readImageLimits();
  // Fast path: refuse a declared oversize body before reading it. Node's parser never
  // delivers more than Content-Length; without one, capBodyStream bounds the body.
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > limits.imageMaxTotalBytes + MULTIPART_OVERHEAD_BYTES) {
    res.set('Connection', 'close');
    return tooLarge(res, limits);
  }
  const error = await receiveImages(req, res, dir, limits);
  if (res.headersSent) return undefined;
  if (error) {
    if (['LIMIT_FILE_SIZE', 'LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE'].includes(error.code)) return tooLarge(res, limits);
    return res.status(400).json({ error: 'Invalid image upload.' });
  }
  if (!req.files?.length) return res.status(400).json({ error: 'No image files provided' });
  try {
    if (req.files.reduce((n, file) => n + file.size, 0) > limits.imageMaxTotalBytes) return tooLarge(res, limits);
    const images = [];
    let total = 0;
    let encodedSize = Buffer.byteLength('{"images":[]}');
    // Process one input buffer at a time, including any expansion caused by SVG cleaning.
    for (const file of req.files) {
      const image = await encodeImage(file);
      if (!image) return res.status(400).json({ error: 'Invalid SVG file' });
      total += image.size;
      if (image.size > limits.imageMaxMb * BYTES_PER_MB || total > limits.imageMaxTotalBytes) return tooLarge(res, limits);
      encodedSize += image.data.length + Buffer.byteLength(JSON.stringify({ ...image, data: '' })) + (images.length ? 1 : 0);
      if (encodedSize > IMAGE_FRAME_BYTES) return tooLarge(res, limits);
      images.push(image);
    }
    if (req.headers['x-nassaj-image-frame-check'] !== '1' && encodedSize > IMAGE_FRAME_BYTES - LEGACY_COMMAND_RESERVE_BYTES) {
      return tooLarge(res, limits, 'Images are too large for this message. Use fewer or smaller images or reload the page.');
    }
    return res.json({ images });
  } finally {
    await Promise.all(req.files.map((file) => fs.unlink(file.path).catch(() => {})));
  }
}
