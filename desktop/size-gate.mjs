/**
 * The size limits of the Windows edition (ADR-276 D4, Z5). A higher limit is a reviewed change of the
 * number here, with its reason in the ADR. MB = 1,000,000 bytes.
 */
import fs from 'node:fs';
import path from 'node:path';

const MB = 1_000_000;
/** Everything that is installed, without the Claude component that the launcher downloads. */
export const INSTALLED_LIMIT = 200 * MB;
export const INSTALLER_LIMIT = 42 * MB;
const LISTED_PARTS = 10;

const RUNTIME = 'resources/runtime/';

/** `node_modules` package by package, any other folder up to two levels deep; the runtime of a stage likewise. */
function partOf(file) {
  if (file.startsWith(RUNTIME)) return RUNTIME + partOf(file.slice(RUNTIME.length));
  const parts = file.split('/');
  if (parts[0] !== 'node_modules') return parts.slice(0, 2).join('/');
  return parts.slice(0, parts[1].startsWith('@') ? 3 : 2).join('/');
}

/** `[part, bytes]` of everything below `folder`, the largest first. */
export function measureParts(folder) {
  const parts = new Map();
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const part = partOf(path.relative(folder, file).replaceAll(path.sep, '/'));
    parts.set(part, (parts.get(part) ?? 0) + fs.statSync(file).size);
  }
  return [...parts].sort((one, other) => other[1] - one[1]);
}

const inMegabytes = (bytes) => `${(bytes / MB).toFixed(1)} MB`;

/** Refuse `bytes` above `limit`, and name the largest parts of what was measured. */
export function assertSize(what, bytes, limit, parts) {
  if (bytes <= limit) return bytes;
  const largest = parts.slice(0, LISTED_PARTS).map(([part, size]) => `  ${inMegabytes(size)} ${part}`);
  throw new Error([`${what} is ${inMegabytes(bytes)}, the limit is ${inMegabytes(limit)}. Its largest parts:`, ...largest].join('\n'));
}

/** Refuse a folder that grew above the limit of an installed copy; returns its size in bytes. */
export function assertInstalledSize(folder, limit = INSTALLED_LIMIT) {
  const parts = measureParts(folder);
  return assertSize('The installed folder', parts.reduce((sum, [, size]) => sum + size, 0), limit, parts);
}
