'use strict';

const { createHash } = require('node:crypto');
const nodeFs = require('node:fs');

/** True when `file` can be read and has this SHA-512 (base64). */
async function hasHash(file, expected, fs = nodeFs) {
  const hash = createHash('sha512');
  try {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  } catch {
    return false;
  }
  return hash.digest('base64') === expected;
}

module.exports = { hasHash };
